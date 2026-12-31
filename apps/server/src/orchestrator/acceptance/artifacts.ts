import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  WARN_BROWSER_SMOKE_UNAVAILABLE,
  inferArtifactKindFromMetadata,
  isKnownArtifactKind,
  type AcceptanceEvidence,
  type DeliveryMode,
  type HumanCheckpointDeclaration,
  stripInlineMarkdownForPlainTitle,
  type RouteDecision,
  type WorkerAdapterKind,
} from '@ailora/protocol';
import { bundleSnapshotDigest, verifyStoredBundle } from '../../config/bundle-static.js';
import { withImmediateTx } from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import { isInternalDeliverablePath, type WorkerDeliverable } from '../../worker/index.js';
import type { RunRow } from '../checkpointer.js';
import { normalizeRunAgentRole } from '../agent-roles.js';

export type PipelineAgentRole = 'worker';

export interface CollectedArtifact {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: string;
  readonly artifactKind: string;
  readonly libraryItemId?: string | undefined;
  readonly boardId?: string | undefined;
  readonly pathRef?: string | undefined;
  readonly sourcePath?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly bytes: number;
  readonly sha256?: string | undefined;
  readonly storagePath?: string | undefined;
  readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export interface BriefJson {
  readonly delivery_mode?: DeliveryMode | undefined;
  readonly deliverable_count?: number | undefined;
  readonly artifact_kind?: string | undefined;
  readonly artifact_kinds?: readonly string[] | undefined;
  readonly check_criteria?: readonly unknown[] | undefined;
  readonly external_commitment?: boolean | undefined;
  readonly verify_depth?: 'auto' | 'deep' | undefined;
  readonly flags?:
    | {
        readonly cross_artifact_consistency?: boolean | undefined;
        readonly external_fact_check?: boolean | undefined;
        readonly dynamic_content?: boolean | undefined;
        readonly interactive_semantics?: boolean | undefined;
        readonly user_intent_alignment?: boolean | undefined;
      }
    | undefined;
  readonly style_notes?: readonly string[] | undefined;
  readonly human_judgment_criteria?: readonly string[] | undefined;
  readonly human_checkpoints?: readonly HumanCheckpointDeclaration[] | undefined;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeSummary(summary: string): string {
  return summary.replace(/\s+/g, ' ').trim();
}

export function parseBrief(run: RunRow): BriefJson {
  try {
    const parsed = JSON.parse(run.verification_brief_json ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as BriefJson;
    }
  } catch {
    // ignore malformed persisted brief
  }
  return {};
}

export function safeText(raw: unknown, max: number, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripInlineMarkdownForPlainTitle(projectModelText(raw)).slice(0, max);
  return cleaned || fallback;
}

export function inferCanonicalKind(input: {
  readonly artifactKind?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly title?: string | undefined;
  readonly path?: string | undefined;
}): string {
  return inferArtifactKindFromMetadata(input);
}

/**
 * Resolves the canonical artifact kind for a collected deliverable using all available
 * metadata (including `sourcePath` and `storagePath` for published library items) so
 * `source_code`, `static_html`, documents, and human-only media are classified accurately.
 */
export function canonicalKindForArtifact(artifact: CollectedArtifact): string {
  const inferred = inferCanonicalKind({
    artifactKind: artifact.artifactKind,
    mimeType: artifact.mimeType,
    title: artifact.title,
    path: artifact.pathRef ?? artifact.sourcePath ?? artifact.storagePath,
  });
  if (inferred !== 'unknown') return inferred;
  return isKnownArtifactKind(artifact.kind) ? artifact.kind : 'unknown';
}

export function collectArtifacts(params: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly runId: string;
  readonly workspaceSubdir: string;
  readonly resArtifacts: readonly WorkerDeliverable[];
  readonly routeKind?: string | undefined;
  readonly includeTree: boolean;
  /** Builtin artifacts are data-relative (`tasks/<runId>/...`); external adapters are workspace-relative. */
  readonly adapterKind?: WorkerAdapterKind | undefined;
}): CollectedArtifact[] {
  const { db, dataDir, runId, workspaceSubdir } = params;
  type LibraryRow = {
    id: string;
    title: string;
    artifact_kind: string;
    mime_type: string;
    storage_path: string;
    bytes: number;
    source_run_id: string | null;
    tags_json: string;
    presentation_surface?: string;
    bundle_manifest_json?: string;
  };
  const libRows = params.includeTree
    ? (db
        .prepare(
          `WITH RECURSIVE run_tree(id) AS (
             SELECT ?
             UNION ALL
             SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
           )
           SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.storage_path, li.bytes, li.source_run_id, li.tags_json, li.presentation_surface, li.bundle_manifest_json
           FROM library_items li
           WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
           ORDER BY li.created_at ASC, li.id ASC`,
        )
        .all(runId) as LibraryRow[])
    : (db
        .prepare(
          `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, source_run_id, tags_json, presentation_surface, bundle_manifest_json
           FROM library_items WHERE source_run_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`,
        )
        .all(runId) as LibraryRow[]);
  const publishedSourcePaths = new Set<string>();
  for (const row of libRows) {
    try {
      const tags = JSON.parse(row.tags_json) as unknown;
      if (!Array.isArray(tags)) continue;
      for (const tag of tags) {
        if (typeof tag === 'string' && tag.startsWith('worker_source_path:')) {
          publishedSourcePaths.add(
            tag.slice('worker_source_path:'.length).replace(/\\/g, '/').replace(/^\/+/, ''),
          );
        }
      }
    } catch {
      // malformed legacy tags never affect artifact collection
    }
  }

  const out: CollectedArtifact[] = [];
  const seen = new Set<string>();
  const push = (artifact: CollectedArtifact): void => {
    const title = safeText(artifact.title, 240, '成品');
    const identityPath = artifact.pathRef ?? artifact.storagePath ?? title;
    if (isInternalDeliverablePath(identityPath)) return;
    const key = artifact.libraryItemId
      ? `lib:${artifact.libraryItemId}`
      : artifact.pathRef
        ? `path:${artifact.pathRef}`
        : `title:${title}:${artifact.artifactId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...artifact, title });
  };

  const isInternalForPath = (rawPath: string, workspace?: string | undefined): boolean =>
    isInternalDeliverablePath(rawPath) ||
    (workspace !== undefined && isInternalDeliverablePath(rawPath, { workspaceSubdir: workspace }));

  for (const row of libRows) {
    const rowWorkspace = row.source_run_id ? `tasks/${row.source_run_id}` : undefined;
    let sourcePathFromTag: string | undefined;
    let isInternalSource = false;
    try {
      const tags = JSON.parse(row.tags_json) as unknown;
      if (Array.isArray(tags)) {
        for (const tag of tags) {
          if (typeof tag !== 'string' || !tag.startsWith('worker_source_path:')) continue;
          const rawSource = tag.slice('worker_source_path:'.length);
          if (isInternalForPath(rawSource, rowWorkspace)) {
            isInternalSource = true;
            break;
          }
          const normalized = rawSource.replace(/\\/g, '/').replace(/^\/+/, '');
          if (!sourcePathFromTag && normalized) sourcePathFromTag = normalized;
        }
      }
    } catch {
      // malformed legacy tags never affect artifact collection
    }
    if (isInternalSource) continue;
    if (isInternalForPath(row.storage_path, rowWorkspace)) continue;
    const kind =
      params.routeKind ??
      inferCanonicalKind({
        artifactKind: row.artifact_kind,
        mimeType: row.mime_type,
        title: row.title,
        path: sourcePathFromTag ?? row.storage_path,
      });
    let sha: string | undefined;
    if (row.presentation_surface === 'app_bundle') {
      try {
        const verification = verifyStoredBundle(
          dataDir,
          row.storage_path,
          row.bundle_manifest_json ?? '{}',
          { checkSyntax: false },
        );
        sha = verification.ok ? bundleSnapshotDigest(verification) : undefined;
      } catch {
        sha = undefined;
      }
    } else {
      try {
        const abs = `${dataDir}/${row.storage_path}`;
        if (existsSync(abs)) {
          sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
        }
      } catch {
        sha = undefined;
      }
    }
    push({
      artifactId: row.id,
      title: row.title,
      kind,
      artifactKind: row.artifact_kind,
      libraryItemId: row.id,
      pathRef: undefined,
      ...(sourcePathFromTag ? { sourcePath: sourcePathFromTag } : {}),
      mimeType: row.mime_type,
      bytes: row.bytes,
      ...(sha ? { sha256: sha } : {}),
      storagePath: row.storage_path,
      presentationSurface: row.presentation_surface === 'app_bundle' ? 'app_bundle' : 'micro_card',
      bundleManifestJson: row.bundle_manifest_json ?? '{}',
    });
  }
  const artifactPathsAreWorkspaceRelative =
    params.adapterKind !== undefined && params.adapterKind !== 'builtin';
  for (const artifact of params.resArtifacts) {
    if (artifact.libraryItemId && seen.has(`lib:${artifact.libraryItemId}`)) continue;
    const normPath = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
    // Workspace-relative external adapter paths only treat a root RESULT.md as internal;
    // builtin artifacts are data-relative and can match the current task workspace root too.
    if (
      artifactPathsAreWorkspaceRelative
        ? isInternalDeliverablePath(normPath)
        : isInternalForPath(normPath, workspaceSubdir)
    ) {
      continue;
    }
    // External adapters publish their artifacts before the acceptance pipeline; skip the
    // res.artifacts mirror when the ledger already has that same source path.
    if (!artifact.libraryItemId && normPath && publishedSourcePaths.has(normPath)) continue;
    const inferredKind =
      params.routeKind ??
      inferCanonicalKind({
        artifactKind: artifact.artifactKind,
        mimeType: artifact.mimeType,
        title: artifact.title,
        path: normPath,
      });
    const storagePath = artifactPathsAreWorkspaceRelative
      ? normPath
        ? `${workspaceSubdir}/${normPath}`
        : undefined
      : normPath.startsWith('tasks/') || normPath.startsWith('library/')
        ? normPath
        : normPath
          ? `${workspaceSubdir}/${normPath}`
          : undefined;
    let sha: string | undefined;
    if (storagePath) {
      try {
        const abs = `${dataDir}/${storagePath}`;
        if (existsSync(abs)) {
          sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
        }
      } catch {
        sha = undefined;
      }
    }
    push({
      artifactId:
        artifact.libraryItemId ?? `art_${sha256Hex(normPath || artifact.title).slice(0, 12)}`,
      title: artifact.title,
      kind: inferredKind,
      artifactKind: artifact.artifactKind,
      ...(artifact.libraryItemId ? { libraryItemId: artifact.libraryItemId } : {}),
      ...(artifact.boardId ? { boardId: artifact.boardId } : {}),
      ...(normPath ? { pathRef: normPath } : {}),
      mimeType: artifact.mimeType,
      bytes: artifact.bytes,
      ...(sha ? { sha256: sha } : {}),
      ...(storagePath ? { storagePath } : {}),
    });
  }
  return out;
}

export function checkTargetKind(artifact: CollectedArtifact, routeDecision: RouteDecision): string {
  if (artifact.kind !== 'unknown') return artifact.kind;
  if (routeDecision.artifact_kind && isKnownArtifactKind(routeDecision.artifact_kind)) {
    return routeDecision.artifact_kind;
  }
  return 'unknown';
}

export interface ExpectedManifestResult {
  readonly valid: boolean;
  readonly expectedCount: number;
  readonly expectedKinds: readonly string[];
  readonly detail?: string | undefined;
}

export function expectedManifestSpec(
  brief: BriefJson,
  routeDecision: RouteDecision,
): { readonly count: number; readonly kinds: readonly string[] } {
  const kinds = (brief.artifact_kinds ?? [])
    .map((kind) => (typeof kind === 'string' ? kind.trim() : ''))
    .filter(Boolean);
  if (kinds.length === 0) {
    const single = brief.artifact_kind?.trim() || routeDecision.artifact_kind?.trim();
    if (single) kinds.push(single);
  }
  const declared = brief.deliverable_count;
  const count =
    typeof declared === 'number'
      ? declared
      : kinds.length > 0
        ? kinds.length
        : routeDecision.route === 'surface_only' || routeDecision.route === 'check_only'
          ? 1
          : 0;
  return { count, kinds };
}

/**
 * Validates the expected deliverable manifest (count + multiset of declared kinds) for every
 * routed delivery, not only single-artifact check_only runs. Any missing/wrong artifact is a
 * deterministic `missing_artifact` failure before any verifier can run.
 */
export function validateExpectedManifest(
  brief: BriefJson,
  routeDecision: RouteDecision,
  artifacts: readonly CollectedArtifact[],
): ExpectedManifestResult {
  const { count, kinds } = expectedManifestSpec(brief, routeDecision);
  if (count > 0 && artifacts.length < count) {
    return {
      valid: false,
      expectedCount: count,
      expectedKinds: kinds,
      detail: `expected_${count}_got_${artifacts.length}`,
    };
  }
  if (kinds.length > 0) {
    const remaining = artifacts.map((artifact) => canonicalKindForArtifact(artifact));
    const knownKinds = kinds.filter((kind) => isKnownArtifactKind(kind));
    const unknownKinds = kinds.filter((kind) => !isKnownArtifactKind(kind));
    for (const expectedKind of knownKinds) {
      const index = remaining.indexOf(expectedKind);
      if (index === -1) {
        return {
          valid: false,
          expectedCount: count,
          expectedKinds: kinds,
          detail: `missing_kind:${expectedKind}:got_${remaining.join('+') || 'none'}`,
        };
      }
      remaining.splice(index, 1);
    }
    if (unknownKinds.length > 0) {
      // Unlisted artifact kinds cannot be returned by `inferCanonicalKind`; either route
      // derivation kept them on `independent_eval` (R-EVAL-FC-01) or host reconciliation
      // promoted host-verified known-kind deliverables to Layer-1 `surface_only` (R-SURFACE-01).
      const promotedSurfaceOnly =
        routeDecision.route === 'surface_only' &&
        routeDecision.matched_rule_id === 'R-SURFACE-01' &&
        remaining.every((kind) => isKnownArtifactKind(kind));
      if (routeDecision.route !== 'independent_eval' && !promotedSurfaceOnly) {
        return {
          valid: false,
          expectedCount: count,
          expectedKinds: kinds,
          detail: `missing_kind:${unknownKinds[0]}:got_${remaining.join('+') || 'none'}`,
        };
      }
      if (remaining.length < unknownKinds.length) {
        return {
          valid: false,
          expectedCount: count,
          expectedKinds: kinds,
          detail: `missing_kind:${unknownKinds[remaining.length]}:got_${remaining.join('+') || 'none'}`,
        };
      }
    }
  }
  if (count > 0 && artifacts.length === 0) {
    return {
      valid: false,
      expectedCount: count,
      expectedKinds: kinds,
      detail: `expected_${count}_got_0`,
    };
  }
  return { valid: true, expectedCount: count, expectedKinds: kinds };
}

export interface MissingManifestInspection {
  readonly passed: false;
  readonly status: 'failed';
  readonly note: string;
  readonly acceptance_evidence: AcceptanceEvidence[];
  readonly checks: Array<{
    readonly check_id: 'carrier.file_readable';
    readonly kind: 'deterministic';
    readonly status: 'failed';
    readonly summary_ref: string;
    readonly failure_class: 'missing_artifact';
  }>;
  readonly failure_class: 'missing_artifact';
  readonly carrier_floor_used: true;
}

export function missingManifestInspection(
  _brief: BriefJson,
  _routeDecision: RouteDecision,
  manifest: ExpectedManifestResult,
): MissingManifestInspection {
  const detail = manifest.detail ?? 'manifest_incomplete';
  const summaryRef = `artifact_missing:${detail}`.slice(0, 400);
  return {
    passed: false,
    status: 'failed',
    note: summaryRef,
    acceptance_evidence: [
      {
        check_id: 'carrier.file_readable',
        kind: 'deterministic',
        status: 'failed',
        summary_ref: summaryRef,
      },
    ],
    checks: [
      {
        check_id: 'carrier.file_readable',
        kind: 'deterministic',
        status: 'failed',
        summary_ref: summaryRef,
        failure_class: 'missing_artifact',
      },
    ],
    failure_class: 'missing_artifact',
    carrier_floor_used: true,
  };
}

/**
 * Worker finish deliverables captured when acceptance suspends on a pipeline human gate
 * (declared aesthetic/direction/delivery checkpoint). A clean approval resumes acceptance
 * without re-invoking the worker model, so the exact same deliverables must be replayed into
 * the snapshot digest and delivery gate.
 */
export const ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY = 'acceptance_pending_gate_deliverables_v1';

/**
 * Worker finish deliverables captured when the Clean-Room Evaluator pauses on an elastic budget
 * checkpoint. Resuming with an explicit additional budget replays these exact deliverables into
 * acceptance instead of re-invoking the worker model, then re-runs evaluation under the raised
 * budget. The key is only honored when no steer/brief revision/human gate input is pending.
 */
export const ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY = 'acceptance_budget_resume_deliverables_v1';

export function parseRunContextJson<T>(db: DatabaseSync, runId: string, key: string): T | null {
  const row = db
    .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
    .get(runId, key) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

export function writeRunContextJsonValue(
  db: DatabaseSync,
  runId: string,
  key: string,
  value: unknown,
): void {
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(runId, key, JSON.stringify(value), nowIso);
  });
}

export function clearRunContextValue(db: DatabaseSync, runId: string, key: string): void {
  withImmediateTx(db, () => {
    db.prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?').run(runId, key);
  });
}

export function getRootRunId(db: DatabaseSync, runId: string): string {
  let cursor = runId;
  const seen = new Set<string>();
  while (!seen.has(cursor)) {
    seen.add(cursor);
    const row = db.prepare('SELECT parent_run_id FROM runs WHERE id = ?').get(cursor) as
      { parent_run_id: string | null } | undefined;
    if (!row?.parent_run_id) return cursor;
    cursor = row.parent_run_id;
  }
  return cursor;
}

export function runtimeSafeTitle(run: RunRow): string {
  const raw = safeText(run.title, 120, '这件事');
  if (
    /(?:ERR_[A-Z_]+|\b(?:run|brd|lib|gol|rtn|msg|thread|card|dg|tr)_[A-Za-z0-9-]{4,}\b|\b(?:tasks|library|memory|notes|vault|workspace|logs)\/[^\s]+)/i.test(
      raw,
    )
  ) {
    return '这件事';
  }
  return raw;
}

export function isInteractiveAppRun(
  db: DatabaseSync,
  runId: string,
  artifacts: readonly CollectedArtifact[],
): boolean {
  const meta = parseRunContextJson<Record<string, unknown>>(db, runId, 'task_meta');
  if (meta?.['task_kind'] === 'interactive_app') return true;
  return artifacts.some((artifact) => Boolean(artifact.boardId));
}

export function isRootWorker(run: RunRow): boolean {
  return !run.parent_run_id && normalizeRunAgentRole(run.agent_role) === 'worker';
}

export function runTreeHasBoardDeliverables(db: DatabaseSync, runId: string): boolean {
  const row = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT 1 AS present FROM boards b
       WHERE b.deleted_at IS NULL
         AND b.source_run_id IN (SELECT id FROM run_tree)
       LIMIT 1`,
    )
    .get(runId) as { present: number } | undefined;
  return Boolean(row);
}

export function safeUserNotes(params: {
  readonly evidence: readonly AcceptanceEvidence[];
  readonly isReminder?: boolean | undefined;
}): string[] {
  const notes: string[] = [];
  if (hasStaticFallbackEvidence(params.evidence)) {
    notes.push('这一版按离线方式核对过，没有做实时预览。');
  }
  return notes;
}

export function hasStaticFallbackEvidence(evidence: readonly AcceptanceEvidence[]): boolean {
  return evidence.some(
    (entry) =>
      entry.status === 'unavailable' && entry.warning_code === WARN_BROWSER_SMOKE_UNAVAILABLE,
  );
}
