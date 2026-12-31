import type { DatabaseSync } from 'node:sqlite';
import {
  CheckpointEvidenceRefSchema,
  HumanCheckpointRequestSchema,
  isHumanOnlyArtifactKind,
  type AcceptanceEvidence,
  type CheckpointEvidenceRef,
  type HumanCheckpointDeclaration,
  type HumanCheckpointRequest,
  type RouteDecision,
} from '@ailora/protocol';
import { CheckpointStore } from '../../approval/index.js';
import {
  isRunExternalCommitmentPreapproved,
  resolveLocalHumanGatePolicy,
  runHasExternalCommitment,
} from '../../config/system-meta.js';
import type { RunRow } from '../checkpointer.js';
import {
  canonicalKindForArtifact,
  runtimeSafeTitle,
  safeText,
  sha256Hex,
  type BriefJson,
  type CollectedArtifact,
} from './artifacts.js';

export const LOCAL_NO_HUMAN_JUDGMENT_KEY = 'local_no_human_judgment';

export interface HumanDeliveryGateResult {
  readonly kind: 'none' | 'satisfied' | 'auto_approved' | 'suspend';
  readonly checkpointId?: string | undefined;
  readonly approvedCheckpointIds?: readonly string[] | undefined;
  readonly request?: HumanCheckpointRequest | undefined;
  readonly autoApprovedKeys?: readonly string[] | undefined;
}

function evidenceKindForArtifact(kind: string): CheckpointEvidenceRef['kind'] {
  if (kind.startsWith('image_')) return 'image';
  if (kind === 'pdf_document') return 'pdf';
  if (kind === 'audio_file') return 'audio';
  if (kind === 'video_file') return 'video';
  if (
    kind === 'plain_text_document' ||
    kind === 'markdown_document' ||
    kind === 'static_html' ||
    kind === 'json_data' ||
    kind === 'csv_data'
  ) {
    return 'document';
  }
  return 'file';
}

export function buildDeliveryCheckpointEvidence(
  artifacts: readonly CollectedArtifact[],
  allEvidence: readonly AcceptanceEvidence[],
  workspaceSubdir: string,
): CheckpointEvidenceRef[] {
  const refs: CheckpointEvidenceRef[] = [];
  for (const artifact of artifacts) {
    if (refs.length >= 12) break;
    let width: number | undefined;
    let height: number | undefined;
    let durationMs: number | undefined;
    for (const entry of allEvidence) {
      if (!entry.evidence_ref) continue;
      if (
        entry.evidence_ref !== artifact.artifactId &&
        entry.evidence_ref !== artifact.libraryItemId &&
        entry.evidence_ref !== artifact.pathRef
      ) {
        continue;
      }
      const dim = /dimensions:(\d+)x(\d+)/.exec(entry.summary_ref);
      if (dim && dim[1] && dim[2]) {
        width = Number(dim[1]);
        height = Number(dim[2]);
      }
      const duration = /duration_ms:(\d+)/.exec(entry.summary_ref);
      if (duration && duration[1]) durationMs = Number(duration[1]);
    }
    const candidatePath =
      artifact.storagePath && artifact.storagePath.startsWith(`${workspaceSubdir}/`)
        ? artifact.storagePath
        : artifact.pathRef && artifact.pathRef.startsWith(`${workspaceSubdir}/`)
          ? artifact.pathRef
          : undefined;
    if (!artifact.libraryItemId && !candidatePath) continue;
    const raw: Record<string, unknown> = {
      kind: evidenceKindForArtifact(artifact.kind),
      title: safeText(artifact.title, 240, '成品'),
      ...(artifact.libraryItemId ? { library_item_id: artifact.libraryItemId } : {}),
      ...(!artifact.libraryItemId && candidatePath ? { path_ref: candidatePath } : {}),
      ...(artifact.mimeType ? { mime_type: artifact.mimeType.slice(0, 160) } : {}),
      ...(Number.isFinite(artifact.bytes) && artifact.bytes >= 0
        ? { bytes: Math.floor(artifact.bytes) }
        : {}),
      ...(width && width > 0 && height && height > 0
        ? { width: Math.floor(width), height: Math.floor(height) }
        : {}),
      ...(durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0
        ? { duration_ms: Math.floor(durationMs) }
        : {}),
    };
    const parsed = CheckpointEvidenceRefSchema.safeParse(raw);
    if (parsed.success) refs.push(parsed.data);
  }
  if (refs.length === 0 && artifacts.length > 0) {
    const titles = artifacts
      .map((artifact) => safeText(artifact.title, 120, '成品'))
      .filter(Boolean)
      .slice(0, 12)
      .join('\n')
      .slice(0, 2000);
    if (titles) {
      const parsed = CheckpointEvidenceRefSchema.safeParse({
        kind: 'text',
        title: '交付物',
        text: titles,
      });
      if (parsed.success) refs.push(parsed.data);
    }
  }
  return refs.slice(0, 12);
}

function declaredCheckpoints(brief: BriefJson): HumanCheckpointDeclaration[] {
  return (brief.human_checkpoints ?? []).filter((cp): cp is HumanCheckpointDeclaration =>
    Boolean(
      cp &&
      typeof cp.id === 'string' &&
      cp.id.trim().length > 0 &&
      typeof cp.title === 'string' &&
      cp.title.trim().length > 0 &&
      cp.required !== false,
    ),
  );
}

function routeNeedsHumanJudgment(
  routeDecision: RouteDecision,
  options: { readonly preapprovedExternal: boolean },
): boolean {
  if (routeDecision.route === 'human_checkpoint') return true;
  if (!options.preapprovedExternal && routeDecision.route === 'external_commitment') {
    return true;
  }
  const blockingReasons = routeDecision.human_checkpoint_reasons.filter(
    (reason) =>
      reason === 'declared_checkpoint' ||
      reason === 'human_only_artifact_kind' ||
      (!options.preapprovedExternal && reason === 'external_commitment'),
  );
  if (blockingReasons.length > 0) return true;
  if (
    routeDecision.human_checkpoint_required &&
    routeDecision.human_checkpoint_reasons.length === 0
  ) {
    return true;
  }
  return routeDecision.reason_codes.some(
    (code) =>
      code === 'artifact_kind_not_verifiable' ||
      code === 'declared_human_checkpoint' ||
      (!options.preapprovedExternal && code === 'external_commitment'),
  );
}

function promptWithDeclared(
  base: string,
  declared: readonly HumanCheckpointDeclaration[],
  criteria: readonly string[],
  options: {
    readonly externalCommitment: boolean;
    readonly humanOnlyKind: boolean;
  },
): string {
  const parts: string[] = [base];
  if (options.humanOnlyKind) {
    parts.push('这件成品需要你亲自看过再决定。');
  }
  if (options.externalCommitment) {
    parts.push('这一项涉及对外承诺或对外发送，需要你亲自确认后再继续。');
  }
  if (criteria.length > 0) {
    parts.push(
      `需要你亲自判断：\n${criteria
        .slice(0, 6)
        .map((criterion) => `- ${criterion.slice(0, 200)}`)
        .join('\n')}`,
    );
  }
  if (declared.length > 0) {
    const sections = declared
      .slice(0, 6)
      .map((cp) => `- ${safeText(cp.title, 80, '确认')}：${safeText(cp.prompt ?? '', 180, '')}`);
    parts.push(`需要你一起确认：\n${sections.join('\n')}`);
  }
  return parts.join('\n').slice(0, 1200);
}

/**
 * Orthogonal human delivery gate (ADR-0051 / ADR-0069, amended by ADR-0083 / ADR-0116):
 * runs after the carrier floor and machine evaluator passed. Pure local reversible deliveries
 * without a genuine blocking human gate (declared checkpoint, human-only media artifact,
 * spend, or unapproved external commitment) auto-deliver as `local_no_human_judgment` —
 * standalone aesthetic/style guidance (`style_notes` / `human_judgment_criteria`) never blocks
 * local delivery, while still rendering on the merged card whenever a blocking gate is active.
 */
export function resolveHumanDeliveryGate(params: {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly brief: BriefJson;
  readonly routeDecision: RouteDecision;
  readonly artifacts: readonly CollectedArtifact[];
  readonly allEvidence: readonly AcceptanceEvidence[];
  readonly workspaceSubdir: string;
}): HumanDeliveryGateResult {
  const declaredRequired = declaredCheckpoints(params.brief);
  const conclusionOnlyNoArtifacts =
    params.brief.delivery_mode === 'conclusion_only' && params.artifacts.length === 0;
  const briefKinds = conclusionOnlyNoArtifacts
    ? []
    : params.brief.artifact_kinds && params.brief.artifact_kinds.length > 0
      ? params.brief.artifact_kinds
      : params.brief.artifact_kind
        ? [params.brief.artifact_kind]
        : [];
  const briefHasHumanOnlyKind = briefKinds.some(
    (kind) => typeof kind === 'string' && isHumanOnlyArtifactKind(kind.trim()),
  );
  const actualHasHumanOnlyKind = params.artifacts.some((artifact) =>
    isHumanOnlyArtifactKind(canonicalKindForArtifact(artifact)),
  );
  const hasHumanOnlyArtifactKind = briefHasHumanOnlyKind || actualHasHumanOnlyKind;
  const humanCriteriaText = (params.brief.human_judgment_criteria ?? [])
    .map((criterion) => String(criterion).trim())
    .filter(Boolean);
  const preapprovedExternal = isRunExternalCommitmentPreapproved(params.db, params.run.id);
  const externalCommitment =
    !preapprovedExternal &&
    (params.routeDecision.route === 'external_commitment' ||
      params.routeDecision.matched_rule_id === 'R-EVAL-EXT-01' ||
      params.routeDecision.matched_rule_id === 'R-EXT-01' ||
      params.routeDecision.human_checkpoint_reasons.includes('external_commitment') ||
      params.brief.external_commitment === true ||
      params.routeDecision.reason_codes.includes('external_commitment') ||
      runHasExternalCommitment(params.db, params.run.id));
  const hasSpend = declaredRequired.some((cp) => cp.kind === 'spend');
  const routeNeedsHuman = routeNeedsHumanJudgment(params.routeDecision, { preapprovedExternal });
  const policy = resolveLocalHumanGatePolicy({
    hasExternalCommitment: externalCommitment,
    hasSpend,
    declaredCheckpointCount: declaredRequired.length,
    humanJudgmentCriteriaCount: humanCriteriaText.length,
    hasHumanOnlyArtifactKind,
    routeNeedsHuman,
  });
  if (!policy.human_required) {
    if (params.artifacts.length === 0) return { kind: 'none' };
    return {
      kind: 'auto_approved',
      autoApprovedKeys: [LOCAL_NO_HUMAN_JUDGMENT_KEY],
    };
  }

  const rows = new CheckpointStore(params.db).listRowsByRun(params.run.id);
  const latestByKey = (key: string) => rows.filter((row) => row.checkpoint_key === key).at(-1);
  const evidence = buildDeliveryCheckpointEvidence(
    params.artifacts,
    params.allEvidence,
    params.workspaceSubdir,
  );

  const approvedCheckpointIds: string[] = [];
  const recordApproved = (id: string): void => {
    if (!approvedCheckpointIds.includes(id)) approvedCheckpointIds.push(id);
  };
  const approvedDeclared: string[] = [];
  const unapprovedDeclared: HumanCheckpointDeclaration[] = [];
  for (const cp of declaredRequired) {
    const latest = latestByKey(cp.id);
    if (latest?.status === 'approved') {
      approvedDeclared.push(latest.id);
      recordApproved(latest.id);
    } else {
      unapprovedDeclared.push(cp);
    }
  }
  const approvedFields =
    approvedCheckpointIds.length > 0
      ? {
          ...(approvedCheckpointIds[approvedCheckpointIds.length - 1]
            ? { checkpointId: approvedCheckpointIds[approvedCheckpointIds.length - 1] }
            : {}),
          approvedCheckpointIds,
        }
      : {};

  // Single declared checkpoint without combined standards keeps its original key.
  const singleDeclaredOnly =
    declaredRequired.length === 1 &&
    unapprovedDeclared.length === 1 &&
    humanCriteriaText.length === 0 &&
    !hasHumanOnlyArtifactKind &&
    !externalCommitment;
  if (singleDeclaredOnly) {
    const cp = declaredRequired[0]!;
    const request = HumanCheckpointRequestSchema.parse({
      checkpoint_key: cp.id,
      kind: cp.kind,
      title: safeText(cp.title, 120, '确认'),
      prompt: safeText(
        cp.prompt ?? '请确认这一项是否可以继续。',
        1200,
        '请确认这一项是否可以继续。',
      ),
      evidence,
      allow_comment: true,
    });
    return { kind: 'suspend', request, ...approvedFields };
  }

  // Every declared human checkpoint is already approved and nothing else requires judgment.
  if (
    declaredRequired.length > 0 &&
    unapprovedDeclared.length === 0 &&
    humanCriteriaText.length === 0 &&
    !hasHumanOnlyArtifactKind &&
    !externalCommitment
  ) {
    return { kind: 'satisfied', ...approvedFields };
  }

  const fingerprint = sha256Hex(
    [
      params.artifacts
        .map(
          (artifact) =>
            `${artifact.libraryItemId ?? artifact.artifactId}:${artifact.sha256 ?? ''}:${artifact.bytes}:${artifact.kind}`,
        )
        .sort()
        .join('|'),
      declaredRequired.map((cp) => `${cp.id}:${cp.kind}:${cp.title}`).join('|'),
      humanCriteriaText.join('|'),
      externalCommitment ? 'external' : '',
    ].join('||') || `${params.run.id}:human`,
  ).slice(0, 16);
  const combinedKey = `delivery:${fingerprint}`;
  const latestCombined = latestByKey(combinedKey);
  if (latestCombined?.status === 'approved') {
    recordApproved(latestCombined.id);
    return {
      kind: 'satisfied',
      checkpointId: latestCombined.id,
      ...(approvedCheckpointIds.length > 0 ? { approvedCheckpointIds } : {}),
    };
  }

  const distinctKinds = [...new Set(declaredRequired.map((cp) => cp.kind))];
  const kind =
    distinctKinds.length === 1 && declaredRequired.length > 0
      ? distinctKinds[0]!
      : declaredRequired.some((cp) => cp.kind === 'aesthetic')
        ? 'aesthetic'
        : 'delivery';
  const title =
    declaredRequired.length === 1
      ? safeText(declaredRequired[0]!.title, 120, '确认')
      : declaredRequired.length > 1
        ? `需要你确认：${runtimeSafeTitle(params.run)}`.slice(0, 120)
        : `确认交付：${runtimeSafeTitle(params.run)}`.slice(0, 120);
  const prompt = promptWithDeclared(
    '请确认是否按当前版本交付；如需调整，请写修改意见。',
    declaredRequired.filter((cp) => unapprovedDeclared.includes(cp)),
    humanCriteriaText,
    { externalCommitment, humanOnlyKind: hasHumanOnlyArtifactKind },
  );
  const request = HumanCheckpointRequestSchema.parse({
    checkpoint_key: combinedKey,
    kind,
    title,
    prompt,
    evidence,
    allow_comment: true,
  });
  return { kind: 'suspend', request, ...approvedFields };
}
