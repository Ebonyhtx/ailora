import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
  SubagentHandoffSchema,
  clipUntrustedText,
  type AcceptanceEvidence,
  type DeliveryMode,
  type RouteDecision,
  type RouteReasonCode,
  type SubagentHandoff,
  type VerificationDecision,
} from '@ailora/protocol';
import {
  appendEventLog,
  getRunBriefVersion,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import type { RunRow } from '../checkpointer.js';
import {
  normalizeSummary,
  parseBrief,
  parseRunContextJson,
  runtimeSafeTitle,
  safeText,
  sha256Hex,
  type BriefJson,
  type CollectedArtifact,
  type PipelineAgentRole,
} from './artifacts.js';
import {
  failureObject,
  getOrCreateTaskState,
  parseIdempotencyKeys,
  type TaskAcceptanceStateRow,
} from './retry-policy.js';
import { loadRouteDecision } from './route.js';

/** Schema ceiling for retry.max_attempts: cost-bounded instead of a fixed attempt cap. */
export const COST_BOUNDED_RETRY_MAX_ATTEMPTS = 100_000;

export function resolveHandoffId(db: DatabaseSync, runId: string): string {
  const existing = db
    .prepare('SELECT handoff_id FROM subagent_handoffs WHERE run_id = ?')
    .get(runId) as { handoff_id: string } | undefined;
  if (existing) return existing.handoff_id;
  return `hnd_${sha256Hex(runId).slice(0, 24)}`;
}

export function nextVerificationId(): string {
  return `ver_${randomUUID()}`;
}

export function nextAcceptanceDecisionId(): string {
  return `acc_${randomUUID()}`;
}

export function persistVerificationDecision(
  db: DatabaseSync,
  decision: VerificationDecision,
  verifierRunId: string | null,
): void {
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO verification_decisions (
         verification_id, run_id, handoff_id, verdict, reasons_json, evidence_refs_json,
         required_changes_json, checked_at, verifier_profile, verifier_run_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      decision.verification_id,
      decision.run_id,
      decision.handoff_id,
      decision.verdict,
      JSON.stringify(decision.reasons),
      JSON.stringify(decision.evidence_refs),
      JSON.stringify(decision.required_changes),
      decision.checked_at,
      decision.verifier_profile,
      verifierRunId,
      nowIso,
    );
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: decision.run_id,
      payload: {
        run_id: decision.run_id,
        verification_id: decision.verification_id,
        handoff_id: decision.handoff_id,
        verdict: decision.verdict,
        verifier_run_id: verifierRunId,
      },
      createdAt: nowIso,
    });
  });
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
    (meta.status === 'completed'
      ? meta.acceptance === 'failed'
        ? 'digest'
        : 'inline'
      : meta.status === 'failed'
        ? 'inline'
        : 'archive');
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

function buildResumeSteps(
  db: DatabaseSync,
  runId: string,
): Array<{ step_id: string; summary: string }> {
  const planRows = db
    .prepare(
      `SELECT id, title, summary, status FROM run_plan_steps
       WHERE run_id = ? ORDER BY seq ASC LIMIT 100`,
    )
    .all(runId) as Array<{
    id: string;
    title: string;
    summary: string | null;
    status: string;
  }>;
  if (planRows.length > 0) {
    return planRows
      .filter((row) => row.status === 'done')
      .slice(0, 100)
      .map((row) => ({
        step_id: row.id,
        summary: safeText(row.summary ?? row.title, 500, row.title.slice(0, 100)),
      }));
  }
  const stepRows = db
    .prepare(
      `SELECT id, name, status FROM run_steps
       WHERE run_id = ? AND status = 'succeeded' ORDER BY step_index ASC LIMIT 100`,
    )
    .all(runId) as Array<{ id: string; name: string; status: string }>;
  return stepRows.map((row) => ({
    step_id: row.id,
    summary: safeText(row.name, 200, '步骤'),
  }));
}

function buildHandoffArtifacts(
  artifacts: readonly CollectedArtifact[],
): SubagentHandoff['artifacts'] {
  return artifacts.slice(0, 64).map((artifact) => ({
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
  }));
}

function buildAcceptanceEvidenceList(checks: readonly AcceptanceEvidence[]): AcceptanceEvidence[] {
  return checks.slice(0, 64);
}

export function buildStructuredHandoff(params: {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly handoffId: string;
  readonly agentRole: PipelineAgentRole;
  readonly status: SubagentHandoff['status'];
  readonly routeDecision: RouteDecision;
  readonly brief: BriefJson;
  readonly criteria: readonly string[];
  readonly workspaceSubdir: string;
  readonly artifacts: readonly CollectedArtifact[];
  readonly acceptanceEvidence: readonly AcceptanceEvidence[];
  readonly failure?: SubagentHandoff['failure'] | undefined;
  readonly unresolved?: readonly string[] | undefined;
  readonly taskState: TaskAcceptanceStateRow;
  readonly verificationRefs?: readonly string[] | undefined;
  readonly checkpointRefs?: readonly string[] | undefined;
  /** ADR-0122: thorough evidence-backed private findings handed canonically to main. */
  readonly internalFindings?: string | undefined;
  readonly deliveryMode?: DeliveryMode | undefined;
  readonly presentationContext: {
    readonly title: string;
    readonly deliverableTitles: readonly string[];
    readonly hasDeliverables: boolean;
    readonly isInteractiveApp: boolean;
    readonly userSafeNotes: readonly string[];
  };
}): SubagentHandoff {
  const delegate = (() => {
    const taskMeta = parseRunContextJson<Record<string, unknown>>(
      params.db,
      params.run.id,
      'task_meta',
    );
    const del = taskMeta?.['delegate'];
    if (del && typeof del === 'object' && !Array.isArray(del)) {
      return del as Record<string, unknown>;
    }
    return null;
  })();
  const goal =
    (typeof delegate?.['goal'] === 'string' && delegate['goal'].trim()) ||
    safeText(params.run.title, 4000, '完成这件事');
  const constraints = Array.isArray(delegate?.['constraints'])
    ? (delegate['constraints'] as unknown[])
        .map((item) => safeText(item, 400, ''))
        .filter(Boolean)
        .slice(0, 24)
    : [];
  const expectedDeliverables = (() => {
    if (Array.isArray(delegate?.['deliverables'])) {
      const fromBrief = (delegate['deliverables'] as unknown[])
        .map((item) => {
          if (typeof item === 'string') return safeText(item, 240, '');
          if (item && typeof item === 'object') {
            const obj = item as Record<string, unknown>;
            return safeText(obj['description'] ?? obj['title'] ?? obj['kind'], 240, '');
          }
          return '';
        })
        .filter(Boolean);
      if (fromBrief.length > 0) return fromBrief.slice(0, 24);
    }
    return params.artifacts
      .map((artifact) => safeText(artifact.title, 240, ''))
      .filter(Boolean)
      .slice(0, 24);
  })();
  const completedSteps = buildResumeSteps(params.db, params.run.id);
  const attempt = Math.max(0, params.taskState.defect_repair_attempts);
  const canonicalFindings =
    typeof params.internalFindings === 'string' && params.internalFindings.trim().length > 0
      ? clipUntrustedText(
          projectModelText(params.internalFindings).trim(),
          SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
        )
      : undefined;
  const effectiveDeliveryMode = params.deliveryMode ?? params.brief.delivery_mode;
  const handoff: SubagentHandoff = {
    handoff_id: params.handoffId,
    run_id: params.run.id,
    ...(params.run.parent_run_id ? { parent_run_id: params.run.parent_run_id } : {}),
    role: params.agentRole,
    status: params.status,
    brief: {
      goal: goal.slice(0, 4000),
      constraints,
      expected_deliverables: expectedDeliverables,
      acceptance_criteria: params.criteria.map((criterion) => criterion.slice(0, 500)).slice(0, 24),
      workspace_ref: params.workspaceSubdir.slice(0, 500),
      verification_route: params.routeDecision.route,
      trigger_reasons: (params.routeDecision.reason_codes as RouteReasonCode[]).slice(0, 16),
      brief_version: getRunBriefVersion(params.db, params.run.id),
    },
    artifacts: buildHandoffArtifacts(params.artifacts),
    acceptance_evidence: buildAcceptanceEvidenceList(params.acceptanceEvidence),
    ...(params.failure ? { failure: params.failure } : {}),
    unresolved: (params.unresolved ?? []).map((item) => item.slice(0, 500)).slice(0, 32),
    retry: {
      attempt,
      max_attempts: COST_BOUNDED_RETRY_MAX_ATTEMPTS,
      cost_usd: Math.max(0, params.taskState.repair_cost_usd),
      idempotency_keys: parseIdempotencyKeys(params.taskState.idempotency_keys_json)
        .map((key) => key.slice(0, 160))
        .slice(0, 64),
    },
    resume_state: {
      completed_steps: completedSteps,
      artifacts_so_far: params.artifacts
        .map((artifact) => artifact.artifactId.slice(0, 500))
        .slice(0, 64),
    },
    ...(params.verificationRefs && params.verificationRefs.length > 0
      ? { verification_refs: [...params.verificationRefs].slice(0, 64) }
      : {}),
    ...(params.checkpointRefs && params.checkpointRefs.length > 0
      ? { checkpoint_refs: [...params.checkpointRefs].slice(0, 16) }
      : {}),
    ...(canonicalFindings ? { internal_findings: canonicalFindings } : {}),
    ...(effectiveDeliveryMode ? { delivery_mode: effectiveDeliveryMode } : {}),
    presentation_context: {
      title: safeText(params.presentationContext.title, 240, '这件事'),
      deliverable_titles: params.presentationContext.deliverableTitles
        .map((title) => safeText(title, 240, ''))
        .filter(Boolean)
        .slice(0, 64),
      has_deliverables: params.presentationContext.hasDeliverables,
      is_interactive_app: params.presentationContext.isInteractiveApp,
      user_safe_notes: params.presentationContext.userSafeNotes
        .map((note) => safeText(note, 400, ''))
        .filter(Boolean)
        .slice(0, 32),
    },
  };
  return SubagentHandoffSchema.parse(handoff);
}

export function persistApprovalBlockedHandoff(db: DatabaseSync, run: RunRow): SubagentHandoff {
  const handoffId = resolveHandoffId(db, run.id);
  const routeDecision = loadRouteDecision(run, []);
  const brief = parseBrief(run);
  const rootRunId = getRootRunIdSafe(db, run.id);
  const taskState = getOrCreateTaskState(db, rootRunId);
  const handoff = buildStructuredHandoff({
    db,
    run,
    handoffId,
    agentRole: 'worker',
    status: 'blocked_needs_user',
    routeDecision,
    brief,
    criteria: [],
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    acceptanceEvidence: [],
    failure: failureObject({
      failureClass: 'approval_required',
      safeKey: 'approval_required',
      hint: 'ask_user',
    }),
    taskState,
    presentationContext: {
      title: runtimeSafeTitle(run),
      deliverableTitles: [],
      hasDeliverables: false,
      isInteractiveApp: false,
      userSafeNotes: [],
    },
  });
  const nowIso = new Date().toISOString();
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待确认后继续。',
    nowIso,
  });
  return handoff;
}

export function persistCheckpointBlockedHandoff(
  db: DatabaseSync,
  run: RunRow,
  checkpointId?: string | null,
): SubagentHandoff {
  const handoffId = resolveHandoffId(db, run.id);
  const routeDecision = loadRouteDecision(run, []);
  const brief = parseBrief(run);
  const rootRunId = getRootRunIdSafe(db, run.id);
  const taskState = getOrCreateTaskState(db, rootRunId);
  const handoff = buildStructuredHandoff({
    db,
    run,
    handoffId,
    agentRole: 'worker',
    status: 'blocked_needs_user',
    routeDecision,
    brief,
    criteria: [],
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    acceptanceEvidence: [],
    failure: failureObject({
      failureClass: 'needs_user_decision',
      safeKey: 'needs_user_decision',
      hint: 'ask_user',
    }),
    ...(checkpointId ? { checkpointRefs: [checkpointId] } : {}),
    taskState,
    presentationContext: {
      title: runtimeSafeTitle(run),
      deliverableTitles: [],
      hasDeliverables: false,
      isInteractiveApp: false,
      userSafeNotes: [],
    },
  });
  const nowIso = new Date().toISOString();
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待用户确认后继续。',
    nowIso,
  });
  return handoff;
}

export function persistBrowserTakeoverBlockedHandoff(
  db: DatabaseSync,
  run: RunRow,
  sessionId: string,
): SubagentHandoff {
  const handoffId = resolveHandoffId(db, run.id);
  const routeDecision = loadRouteDecision(run, []);
  const brief = parseBrief(run);
  const rootRunId = getRootRunIdSafe(db, run.id);
  const taskState = getOrCreateTaskState(db, rootRunId);
  const handoff = buildStructuredHandoff({
    db,
    run,
    handoffId,
    agentRole: 'worker',
    status: 'blocked_needs_user',
    routeDecision,
    brief,
    criteria: [],
    workspaceSubdir: `tasks/${run.id}`,
    artifacts: [],
    acceptanceEvidence: [],
    failure: failureObject({
      failureClass: 'needs_user_decision',
      safeKey: 'needs_user_decision',
      hint: 'ask_user',
    }),
    checkpointRefs: [sessionId],
    taskState,
    presentationContext: {
      title: runtimeSafeTitle(run),
      deliverableTitles: [],
      hasDeliverables: false,
      isInteractiveApp: false,
      userSafeNotes: [],
    },
  });
  const nowIso = new Date().toISOString();
  persistStructuredHandoffRow(db, handoff, {
    runId: run.id,
    parentRunId: run.parent_run_id,
    threadId: run.thread_id,
    goal: runtimeSafeTitle(run),
    status: 'blocked_needs_user',
    acceptance: 'failed',
    summaryMd: '等待用户在实时画面中接管浏览器并交回后继续。',
    nowIso,
  });
  return handoff;
}

/**
 * Retires still-pending `subagent_handoffs` rows for a run that was cancelled, terminally
 * failed/aborted without delivery, or expired, and resolves any matching open
 * `heartbeat:handoff:<handoff_id>` attention reminders inside the same immediate transaction.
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

function getRootRunIdSafe(db: DatabaseSync, runId: string): string {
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
