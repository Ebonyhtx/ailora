import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
  SubagentHandoffSchema,
  clipUntrustedText,
  type DeliveryMode,
  type SubagentHandoff,
} from '@ailora/protocol';
import { appendEventLog, getRunBriefVersion, withImmediateTxIfNeeded } from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import type { RunRow } from '../checkpointer.js';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeSummary(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function safeText(raw: unknown, maxChars: number, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (s || fallback).slice(0, maxChars);
}

function runtimeSafeTitle(run: Pick<RunRow, 'title'>): string {
  const cleaned = projectModelText(run.title || '').trim();
  return (cleaned || '这件事').slice(0, 240);
}

export function getRootRunId(db: DatabaseSync, runId: string): string {
  let cursor = runId;
  const seen = new Set<string>();
  const stmt = db.prepare('SELECT parent_run_id FROM runs WHERE id = ?');
  while (!seen.has(cursor)) {
    seen.add(cursor);
    const row = stmt.get(cursor) as { parent_run_id: string | null } | undefined;
    if (!row?.parent_run_id) return cursor;
    cursor = row.parent_run_id;
  }
  return cursor;
}

export function parseRunDeliveryMode(
  run: Pick<RunRow, 'verification_brief_json'>,
): DeliveryMode | undefined {
  if (!run.verification_brief_json) return undefined;
  try {
    const parsed = JSON.parse(run.verification_brief_json) as Record<string, unknown>;
    if (
      parsed?.['delivery_mode'] === 'conclusion_only' ||
      parsed?.['delivery_mode'] === 'deliverables'
    ) {
      return parsed['delivery_mode'];
    }
  } catch {
    // ignore malformed historical JSON
  }
  return undefined;
}

export function resolveHandoffId(db: DatabaseSync, runId: string): string {
  const existing = db
    .prepare('SELECT handoff_id FROM subagent_handoffs WHERE run_id = ?')
    .get(runId) as { handoff_id: string } | undefined;
  if (existing) return existing.handoff_id;
  return `hnd_${sha256Hex(runId).slice(0, 24)}`;
}

export interface ExplicitDeliverableArtifact {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: string;
  readonly libraryItemId?: string | undefined;
  readonly boardId?: string | undefined;
  readonly pathRef?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly sha256?: string | undefined;
  readonly bytes?: number | undefined;
}

export function collectPublishedRunArtifacts(
  db: DatabaseSync,
  runId: string,
): readonly ExplicitDeliverableArtifact[] {
  const libRows = db
    .prepare(
      `SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.storage_path,
              li.content_hash, li.bytes, b.id AS board_id
       FROM library_items li
       LEFT JOIN boards b ON b.entry_library_item_id = li.id AND b.deleted_at IS NULL
       WHERE li.source_run_id = ? AND li.deleted_at IS NULL
       ORDER BY li.created_at ASC
       LIMIT 64`,
    )
    .all(runId) as Array<{
    id: string;
    title: string;
    artifact_kind: string;
    mime_type: string;
    storage_path: string;
    content_hash: string;
    bytes: number;
    board_id: string | null;
  }>;
  // Deduplicate reopened copies of the same title, keeping the latest persisted copy (matching
  // loadRunDeliveryLedger order/uniqueness semantics).
  const latestByTitle = new Map<string, (typeof libRows)[number]>();
  for (const row of libRows) {
    const key = row.title.trim().toLowerCase() || row.id;
    latestByTitle.delete(key);
    latestByTitle.set(key, row);
  }
  return [...latestByTitle.values()].map((row) => ({
    artifactId: row.id,
    title: row.title,
    kind: row.artifact_kind,
    libraryItemId: row.id,
    ...(row.board_id ? { boardId: row.board_id } : {}),
    pathRef: row.storage_path,
    mimeType: row.mime_type,
    sha256: row.content_hash,
    bytes: row.bytes,
  }));
}

export function persistStructuredHandoffRow(
  db: DatabaseSync,
  handoff: SubagentHandoff,
  meta: {
    readonly runId: string;
    readonly parentRunId: string | null;
    readonly threadId: string;
    readonly goal: string;
    readonly status: string;
    readonly acceptance: 'passed' | 'failed' | 'unknown';
    readonly summaryMd: string;
    readonly nowIso: string;
    readonly suggestedDelivery?: 'inline' | 'digest' | 'archive' | 'silent' | undefined;
  },
): void {
  const existing = db
    .prepare('SELECT handoff_id FROM subagent_handoffs WHERE run_id = ?')
    .get(meta.runId) as { handoff_id: string } | undefined;
  const canonicalSummaryMd = projectModelText(meta.summaryMd);
  const contentHash = sha256Hex(normalizeSummary(canonicalSummaryMd));
  const freshness = JSON.stringify({
    produced_at: meta.nowIso,
    valid_until: new Date(Date.parse(meta.nowIso) + 24 * 60 * 60 * 1000).toISOString(),
    sources: [meta.runId],
  });
  const suggested =
    meta.suggestedDelivery ??
    (meta.status === 'completed' || meta.status === 'failed' ? 'inline' : 'archive');
  const structuredJson = JSON.stringify(handoff);
  const presentationTitle =
    projectModelText(meta.goal).trim().slice(0, 240) || meta.goal.slice(0, 240);
  withImmediateTxIfNeeded(db, () => {
    if (existing) {
      db.prepare(
        `UPDATE subagent_handoffs
         SET parent_run_id = ?, structured_json = ?, presentation_title = ?, presentation_text = ?,
             content_hash = ?, envelope_status = ?, acceptance = ?, freshness_json = ?,
             suggested_delivery = ?, updated_at = ?
         WHERE handoff_id = ?`,
      ).run(
        meta.parentRunId,
        structuredJson,
        presentationTitle,
        canonicalSummaryMd,
        contentHash,
        meta.status,
        meta.acceptance,
        freshness,
        suggested,
        meta.nowIso,
        existing.handoff_id,
      );
    } else {
      db.prepare(
        `INSERT INTO subagent_handoffs (
           handoff_id, run_id, parent_run_id, thread_id, structured_json,
           presentation_title, presentation_text, content_hash, envelope_status, acceptance,
           freshness_json, suggested_delivery, decision, delivery_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?)`,
      ).run(
        handoff.handoff_id,
        meta.runId,
        meta.parentRunId,
        meta.threadId,
        structuredJson,
        presentationTitle,
        canonicalSummaryMd,
        contentHash,
        meta.status,
        meta.acceptance,
        freshness,
        suggested,
        meta.nowIso,
        meta.nowIso,
      );
      appendEventLog(db, {
        eventType: 'handoff.created',
        entityType: 'handoff',
        entityId: handoff.handoff_id,
        payload: {
          handoff_id: handoff.handoff_id,
          run_id: meta.runId,
          thread_id: meta.threadId,
          structured: true,
        },
        createdAt: meta.nowIso,
      });
    }
  });
}

function buildMinimalHandoff(params: {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly status: SubagentHandoff['status'];
  readonly workspaceSubdir: string;
  readonly artifacts: readonly ExplicitDeliverableArtifact[];
  readonly failure?: SubagentHandoff['failure'] | undefined;
  readonly checkpointRefs?: readonly string[] | undefined;
  readonly internalFindings?: string | undefined;
}): SubagentHandoff {
  const handoffId = resolveHandoffId(params.db, params.run.id);
  const title = runtimeSafeTitle(params.run);
  const deliveryMode = parseRunDeliveryMode(params.run);
  const canonicalFindings =
    typeof params.internalFindings === 'string' && params.internalFindings.trim().length > 0
      ? clipUntrustedText(
          projectModelText(params.internalFindings).trim(),
          SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
        )
      : undefined;
  const acceptanceCriteria: string[] = (() => {
    try {
      const parsed = JSON.parse(params.run.acceptance_criteria_json ?? '[]') as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 400))
        .slice(0, 24);
    } catch {
      return [];
    }
  })();
  const handoff: SubagentHandoff = {
    handoff_id: handoffId,
    run_id: params.run.id,
    ...(params.run.parent_run_id ? { parent_run_id: params.run.parent_run_id } : {}),
    role: 'worker',
    status: params.status,
    brief: {
      goal: title,
      constraints: [],
      expected_deliverables: params.artifacts
        .map((a) => safeText(a.title, 240, ''))
        .filter(Boolean)
        .slice(0, 24),
      acceptance_criteria: acceptanceCriteria,
      workspace_ref: params.workspaceSubdir.slice(0, 500),
      verification_route: 'none',
      trigger_reasons: ['no_deliverable_no_external_commitment'],
      brief_version: getRunBriefVersion(params.db, params.run.id),
    },
    artifacts: params.artifacts.slice(0, 64).map((artifact) => ({
      artifact_id: artifact.artifactId.slice(0, 120),
      title: safeText(artifact.title, 240, '成品'),
      kind: artifact.kind.slice(0, 80),
      ...(artifact.libraryItemId ? { library_item_id: artifact.libraryItemId.slice(0, 120) } : {}),
      ...(artifact.boardId ? { board_id: artifact.boardId.slice(0, 120) } : {}),
      ...(artifact.pathRef ? { path_ref: artifact.pathRef.slice(0, 500) } : {}),
      ...(artifact.mimeType ? { mime_type: artifact.mimeType.slice(0, 160) } : {}),
      ...(artifact.sha256 ? { sha256: artifact.sha256.slice(0, 128) } : {}),
      ...(typeof artifact.bytes === 'number' && artifact.bytes >= 0
        ? { bytes: Math.floor(artifact.bytes) }
        : {}),
    })),
    acceptance_evidence: [],
    ...(params.failure ? { failure: params.failure } : {}),
    unresolved: [],
    retry: {
      attempt: 0,
      max_attempts: 0,
      cost_usd: 0,
      idempotency_keys: [],
    },
    resume_state: {
      completed_steps: [],
      artifacts_so_far: params.artifacts.map((a) => a.artifactId.slice(0, 500)).slice(0, 64),
    },
    ...(params.checkpointRefs && params.checkpointRefs.length > 0
      ? { checkpoint_refs: [...params.checkpointRefs].slice(0, 16) }
      : {}),
    ...(canonicalFindings ? { internal_findings: canonicalFindings } : {}),
    ...(deliveryMode ? { delivery_mode: deliveryMode } : {}),
    presentation_context: {
      title,
      deliverable_titles: params.artifacts
        .map((a) => safeText(a.title, 240, ''))
        .filter(Boolean)
        .slice(0, 64),
      has_deliverables: params.artifacts.length > 0,
      is_interactive_app: params.artifacts.some((a) => Boolean(a.boardId)),
      user_safe_notes: [],
    },
  };
  return SubagentHandoffSchema.parse(handoff);
}

export function persistCompletedRunHandoff(params: {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly workspaceSubdir: string;
  readonly summaryMd: string;
  readonly status: 'completed' | 'failed';
  readonly nowIso?: string | undefined;
}): SubagentHandoff {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const artifacts = collectPublishedRunArtifacts(params.db, params.run.id);
  const handoff = buildMinimalHandoff({
    db: params.db,
    run: params.run,
    status: params.status,
    workspaceSubdir: params.workspaceSubdir,
    artifacts,
    ...(params.status === 'failed'
      ? {
          failure: {
            failure_class: 'worker_failed' as const,
            user_safe_summary_key: 'delivery_failed' as const,
            retryable: true,
          },
        }
      : {}),
    internalFindings: params.summaryMd,
  });
  persistStructuredHandoffRow(params.db, handoff, {
    runId: params.run.id,
    parentRunId: params.run.parent_run_id,
    threadId: params.run.thread_id,
    goal: runtimeSafeTitle(params.run),
    status: params.status,
    acceptance: params.status === 'completed' ? 'passed' : 'failed',
    summaryMd: params.summaryMd,
    nowIso,
  });
  return handoff;
}

export function persistApprovalBlockedHandoff(db: DatabaseSync, run: RunRow): SubagentHandoff {
  const handoff = buildMinimalHandoff({
    db,
    run,
    status: 'blocked_needs_user',
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    failure: {
      failure_class: 'approval_required',
      user_safe_summary_key: 'approval_required',
      retryable: false,
      next_action_hint: 'ask_user',
    },
  });
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待确认后继续。',
    nowIso: new Date().toISOString(),
  });
  return handoff;
}

export function persistCheckpointBlockedHandoff(
  db: DatabaseSync,
  run: RunRow,
  checkpointId?: string | null,
): SubagentHandoff {
  const handoff = buildMinimalHandoff({
    db,
    run,
    status: 'blocked_needs_user',
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    failure: {
      failure_class: 'needs_user_decision',
      user_safe_summary_key: 'needs_user_decision',
      retryable: false,
      next_action_hint: 'ask_user',
    },
    ...(checkpointId ? { checkpointRefs: [checkpointId] } : {}),
  });
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待用户确认后继续。',
    nowIso: new Date().toISOString(),
  });
  return handoff;
}

export function persistBrowserTakeoverBlockedHandoff(
  db: DatabaseSync,
  run: RunRow,
  sessionId: string,
): SubagentHandoff {
  const handoff = buildMinimalHandoff({
    db,
    run,
    status: 'blocked_needs_user',
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    failure: {
      failure_class: 'needs_user_decision',
      user_safe_summary_key: 'needs_user_decision',
      retryable: false,
      next_action_hint: 'ask_user',
    },
    checkpointRefs: [sessionId],
  });
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待用户在实时画面中接管浏览器并交回后继续。',
    nowIso: new Date().toISOString(),
  });
  return handoff;
}

/**
 * Retires still-pending `subagent_handoffs` rows for a run that was cancelled, terminally
 * failed/aborted without delivery, or expired, and resolves matching open attention reminders.
 */
export function retirePendingHandoffsForRun(
  db: DatabaseSync,
  runId: string,
  nowIso = new Date().toISOString(),
  deliveryStatus: 'archive' | 'expired' = 'archive',
): number {
  return withImmediateTxIfNeeded(db, () => {
    const handoffRows = db
      .prepare('SELECT handoff_id FROM subagent_handoffs WHERE run_id = ?')
      .all(runId) as Array<{ handoff_id: string }>;
    const res = db
      .prepare(
        `UPDATE subagent_handoffs
         SET decision = 'skip', delivery_status = ?,
             decided_at = COALESCE(decided_at, ?), updated_at = ?
         WHERE run_id = ? AND decision = 'pending' AND delivery_status = 'pending'`,
      )
      .run(deliveryStatus, nowIso, nowIso, runId);
    const retired = Number(res.changes);
    if (handoffRows.length > 0) {
      const reason = deliveryStatus === 'expired' ? 'expired' : 'run_retired';
      const resolveAttention = db.prepare(
        `UPDATE attention_queue
         SET resolved_at = ?,
             suppressed_reason = CASE
               WHEN suppressed_reason IN ('user_read', 'user_dismissed') THEN suppressed_reason
               ELSE ?
             END
         WHERE resolved_at IS NULL AND dedupe_key = ?`,
      );
      let resolvedAttentionCount = 0;
      for (const row of handoffRows) {
        const attRes = resolveAttention.run(nowIso, reason, `heartbeat:handoff:${row.handoff_id}`);
        resolvedAttentionCount += Number(attRes.changes);
      }
      if (resolvedAttentionCount > 0) {
        appendEventLog(db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: `heartbeat:handoff:${handoffRows[0]!.handoff_id}`,
          payload: { resolved: resolvedAttentionCount, reason, run_id: runId },
          createdAt: nowIso,
        });
      }
    }
    return retired;
  });
}
