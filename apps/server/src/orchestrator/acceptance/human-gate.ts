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
  AUTO_APPROVE_LOCAL_CHECKPOINT_KINDS,
  isLocalAutoCheckpointEnabled,
  runHasExternalCommitment,
} from '../../config/system-meta.js';
import type { RunRow } from '../checkpointer.js';
import {
  runtimeSafeTitle,
  safeText,
  sha256Hex,
  type BriefJson,
  type CollectedArtifact,
} from './artifacts.js';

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

/**
 * Orthogonal human delivery gate (ADR-0051 / ADR-0069 Phase 3): runs after Layer 0 carrier
 * floor and any machine evaluator passed, never overrides a failed carrier/evaluator result.
 * Human judgment criteria are only ever placed in human checkpoint prompts, never evaluator
 * prompts or packets. External commitment always requires a human delivery confirmation.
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
  const declaredRequired = (params.brief.human_checkpoints ?? []).filter(
    (cp): cp is HumanCheckpointDeclaration =>
      Boolean(
        cp &&
        typeof cp.id === 'string' &&
        cp.id.trim().length > 0 &&
        typeof cp.title === 'string' &&
        cp.title.trim().length > 0 &&
        cp.required !== false,
      ),
  );
  const briefKinds =
    params.brief.artifact_kinds && params.brief.artifact_kinds.length > 0
      ? params.brief.artifact_kinds
      : params.brief.artifact_kind
        ? [params.brief.artifact_kind]
        : [];
  const briefHasHumanOnlyKind = briefKinds.some(
    (kind) => typeof kind === 'string' && isHumanOnlyArtifactKind(kind.trim()),
  );
  const briefHasDeclaredHumanCriteria = (params.brief.human_judgment_criteria ?? []).some(
    (criterion) => String(criterion).trim().length > 0,
  );
  const externalCommitment =
    params.routeDecision.route === 'external_commitment' ||
    params.routeDecision.matched_rule_id === 'R-EVAL-EXT-01' ||
    params.routeDecision.matched_rule_id === 'R-EXT-01' ||
    params.routeDecision.human_checkpoint_reasons.includes('external_commitment') ||
    params.brief.external_commitment === true ||
    params.routeDecision.reason_codes.includes('external_commitment') ||
    runHasExternalCommitment(params.db, params.run.id);
  const humanRequired =
    params.routeDecision.human_checkpoint_required ||
    declaredRequired.length > 0 ||
    briefHasHumanOnlyKind ||
    briefHasDeclaredHumanCriteria ||
    externalCommitment;
  if (!humanRequired) return { kind: 'none' };
  if (params.artifacts.length === 0 && !externalCommitment) return { kind: 'none' };

  const rows = new CheckpointStore(params.db).listRowsByRun(params.run.id);
  const latestByKey = (key: string) => rows.filter((row) => row.checkpoint_key === key).at(-1);
  const evidence = buildDeliveryCheckpointEvidence(
    params.artifacts,
    params.allEvidence,
    params.workspaceSubdir,
  );

  const autoModeEnabled = !externalCommitment && isLocalAutoCheckpointEnabled(params.db);
  const autoApprovedKeys: string[] = [];
  const approvedCheckpointIds: string[] = [];
  const recordApproved = (id: string): void => {
    if (!approvedCheckpointIds.includes(id)) approvedCheckpointIds.push(id);
  };
  let lastApprovedDeclaredId: string | undefined;

  for (const cp of declaredRequired) {
    const latest = latestByKey(cp.id);
    if (latest?.status === 'approved') {
      lastApprovedDeclaredId = latest.id;
      recordApproved(latest.id);
      continue;
    }
    // Auto mode only skips a checkpoint that has no prior human decision (or whose prior
    // card was explicitly cancelled). Pending, changes_requested, and rejected decisions
    // must never be overridden by enabling the preference later.
    const canAutoSkip = autoModeEnabled && (!latest || latest.status === 'cancelled');
    if (canAutoSkip && AUTO_APPROVE_LOCAL_CHECKPOINT_KINDS.has(cp.kind)) {
      autoApprovedKeys.push(cp.id);
      continue;
    }
    const title = safeText(cp.title, 120, '确认');
    const prompt = safeText(
      cp.prompt ?? '请确认这一项是否可以继续。',
      1200,
      '请确认这一项是否可以继续。',
    );
    const request = HumanCheckpointRequestSchema.parse({
      checkpoint_key: cp.id,
      kind: cp.kind,
      title,
      prompt,
      evidence,
      allow_comment: true,
    });
    return { kind: 'suspend', request };
  }

  const requiresDeliveryApproval =
    externalCommitment ||
    params.routeDecision.route === 'human_checkpoint' ||
    params.routeDecision.human_checkpoint_reasons.some((reason) =>
      [
        'declared_human_criteria',
        'human_only_artifact_kind',
        'declared_checkpoint',
        'external_commitment',
      ].includes(reason),
    ) ||
    params.routeDecision.reason_codes.includes('artifact_kind_not_verifiable') ||
    params.routeDecision.reason_codes.includes('human_judgment') ||
    briefHasHumanOnlyKind ||
    briefHasDeclaredHumanCriteria;
  const approvedFields =
    approvedCheckpointIds.length > 0
      ? {
          ...(lastApprovedDeclaredId ? { checkpointId: lastApprovedDeclaredId } : {}),
          approvedCheckpointIds,
        }
      : {};
  if (!requiresDeliveryApproval) {
    if (autoApprovedKeys.length > 0) {
      return { kind: 'auto_approved', autoApprovedKeys, ...approvedFields };
    }
    return {
      kind: 'satisfied',
      ...(lastApprovedDeclaredId ? { checkpointId: lastApprovedDeclaredId } : {}),
      ...(approvedCheckpointIds.length > 0 ? { approvedCheckpointIds } : {}),
    };
  }

  const fingerprint = sha256Hex(
    params.artifacts
      .map(
        (artifact) =>
          `${artifact.libraryItemId ?? artifact.artifactId}:${artifact.sha256 ?? ''}:${artifact.bytes}:${artifact.kind}`,
      )
      .sort()
      .join('|') || `${params.run.id}:external_commitment`,
  ).slice(0, 16);
  const deliveryKey = `delivery:${fingerprint}`;
  const latestDelivery = latestByKey(deliveryKey);
  if (latestDelivery?.status === 'approved') {
    recordApproved(latestDelivery.id);
    return {
      kind: 'satisfied',
      checkpointId: latestDelivery.id,
      ...(approvedCheckpointIds.length > 0 ? { approvedCheckpointIds } : {}),
      ...(autoApprovedKeys.length > 0 ? { autoApprovedKeys } : {}),
    };
  }
  const humanCriteriaText = (params.brief.human_judgment_criteria ?? [])
    .map((criterion) => String(criterion).trim())
    .filter(Boolean);
  const approvedDeclaredDelivery = rows
    .filter(
      (row) =>
        row.status === 'approved' &&
        row.kind === 'delivery' &&
        declaredRequired.some((cp) => cp.id === row.checkpoint_key),
    )
    .at(-1);
  if (approvedDeclaredDelivery && humanCriteriaText.length === 0) {
    recordApproved(approvedDeclaredDelivery.id);
    return {
      kind: 'satisfied',
      checkpointId: approvedDeclaredDelivery.id,
      ...(approvedCheckpointIds.length > 0 ? { approvedCheckpointIds } : {}),
      ...(autoApprovedKeys.length > 0 ? { autoApprovedKeys } : {}),
    };
  }
  const canAutoApproveDelivery =
    autoModeEnabled && (!latestDelivery || latestDelivery.status === 'cancelled');
  if (canAutoApproveDelivery) {
    autoApprovedKeys.push(deliveryKey);
    return {
      kind: 'auto_approved',
      autoApprovedKeys,
      ...(approvedCheckpointIds.length > 0
        ? {
            checkpointId: approvedCheckpointIds[approvedCheckpointIds.length - 1],
            approvedCheckpointIds,
          }
        : {}),
    };
  }

  let prompt = '请确认是否按当前版本交付；如需调整，请写修改意见。';
  if (externalCommitment) {
    prompt += '\n这一项涉及对外承诺或对外发送，需要你亲自确认后再继续。';
  }
  if (humanCriteriaText.length > 0) {
    prompt += `\n需要你亲自判断：\n${humanCriteriaText
      .slice(0, 6)
      .map((criterion) => `- ${criterion.slice(0, 200)}`)
      .join('\n')}`;
  }
  const request = HumanCheckpointRequestSchema.parse({
    checkpoint_key: deliveryKey,
    kind: 'delivery',
    title: `确认交付：${runtimeSafeTitle(params.run)}`.slice(0, 120),
    prompt: prompt.slice(0, 1200),
    evidence,
    allow_comment: true,
  });
  return { kind: 'suspend', request };
}
