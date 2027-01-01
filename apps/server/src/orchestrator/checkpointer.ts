import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  RunRecoveryStateSchema,
  SUBAGENT_MAX_RESUME_SEGMENTS,
  SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT,
  SpawnRunCommandSchema,
  StepExecutionResultSchema,
  SubagentInspectSummarySchema,
  deriveRouteDecision,
  isValidRunTransition,
  safeJsonParse,
  shouldEscalateIncident,
  type RunLane,
  type RunRecoveryState,
  type RunStatus,
  type SpawnRunCommand,
  type StepExecutionResult,
  type SubagentContextMode,
  type SubagentInspectSummary,
  type SubagentIsolation,
} from '@ailora/protocol';
import {
  CheckpointStore,
  cancelPendingCheckpointsForRun,
  updateApprovalCardMessageInTx,
} from '../approval/index.js';
import { resolveRunDispatch } from './agent-roles.js';
import { projectModelText } from '../llm/index.js';
import {
  appendAuditLog,
  appendEventLog,
  finalizeRunPlanInTx,
  insertBriefRevisionRow,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';

function parseRecoveryStateLocal(raw: string | null | undefined): RunRecoveryState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const validated = RunRecoveryStateSchema.safeParse(parsed);
    return validated.success ? validated.data : {};
  } catch {
    return {};
  }
}

export interface PendingHumanGateBlocker {
  readonly kind: 'human_checkpoint' | 'approval' | 'browser_takeover';
  readonly refId: string;
  readonly detail: string;
  readonly message: string;
}

/**
 * Fail-closed check for any active out-of-band human gate bound to `runId`:
 * - Pending `human_checkpoints` row (`spend` / `plan` / `direction` / `aesthetic` / `delivery` / `custom`)
 * - Pending `approvals` row
 * - Active `browser_sessions` row in `user_takeover`
 */
export function findPendingHumanGateForRun(
  db: DatabaseSync,
  runId: string,
): PendingHumanGateBlocker | null {
  const pendingCheckpoint = new CheckpointStore(db).latestPendingForRun(runId);
  if (pendingCheckpoint) {
    return {
      kind: 'human_checkpoint',
      refId: pendingCheckpoint.id,
      detail: pendingCheckpoint.kind,
      message: `Subagent run "${runId}" is waiting for a user decision on pending human checkpoint "${pendingCheckpoint.id}" (${pendingCheckpoint.kind}); user must decide it via POST /api/checkpoints/:id/decide before resuming.`,
    };
  }

  const pendingApproval = db
    .prepare(
      `SELECT id, connector, use_case
       FROM approvals
       WHERE run_id = ? AND status = 'pending'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId) as { id: string; connector: string; use_case: string } | undefined;
  if (pendingApproval) {
    return {
      kind: 'approval',
      refId: pendingApproval.id,
      detail: `${pendingApproval.connector}:${pendingApproval.use_case}`,
      message: `Subagent run "${runId}" is waiting for user approval "${pendingApproval.id}" (${pendingApproval.connector}/${pendingApproval.use_case}); user must decide it via POST /api/approvals/:id/decide before resuming.`,
    };
  }

  const pendingTakeover = db
    .prepare(
      `SELECT id, site, pause_reason
       FROM browser_sessions
       WHERE run_id = ? AND state = 'user_takeover'
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId) as { id: string; site: string; pause_reason: string | null } | undefined;
  if (pendingTakeover) {
    return {
      kind: 'browser_takeover',
      refId: pendingTakeover.id,
      detail: pendingTakeover.site || pendingTakeover.pause_reason || 'user_takeover',
      message: `Subagent run "${runId}" is waiting for user browser takeover handback on session "${pendingTakeover.id}"; user must hand back control via POST /api/browser/sessions/:id/handback before resuming.`,
    };
  }

  return null;
}

/**
 * Atomically expires all `pending` approvals for a stopped/cancelled run, updates their
 * approval card messages & `interaction_cards` rows, resolves linked `attention_queue` items,
 * and appends audit + event log records so stale approvals can never revive a stopped run.
 */
export function expirePendingApprovalsForRunInTx(
  db: DatabaseSync,
  runId: string,
  options?: { readonly reason?: string | undefined; readonly nowIso?: string | undefined },
): number {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const reason = options?.reason ?? 'run_stopped';
  return withImmediateTxIfNeeded(db, () => {
    const pendingRows = db
      .prepare(
        `SELECT id, card_message_id, checkpoint_id
         FROM approvals
         WHERE run_id = ? AND status = 'pending'
         ORDER BY created_at ASC`,
      )
      .all(runId) as Array<{
      id: string;
      card_message_id: string;
      checkpoint_id: string | null;
    }>;

    let expiredCount = 0;
    for (const row of pendingRows) {
      const updated = db
        .prepare(
          `UPDATE approvals
           SET status = 'expired', decided_at = COALESCE(decided_at, ?)
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, row.id);
      if (Number(updated.changes) !== 1) continue;
      expiredCount += 1;

      updateApprovalCardMessageInTx(
        db,
        row.card_message_id,
        {
          status: 'expired',
          approval_status: 'expired',
          decided_at: nowIso,
        },
        nowIso,
      );

      db.prepare(
        `UPDATE interaction_cards
         SET status = 'expired',
             resolved_at = COALESCE(resolved_at, ?),
             updated_at = ?
         WHERE (approval_id = ? OR message_id = ?)
           AND card_kind = 'approval'
           AND status = 'pending'`,
      ).run(nowIso, nowIso, row.id, row.card_message_id);

      const attentionClauses: string[] = ['ref_id = ?', 'dedupe_key = ?'];
      const attentionParams: string[] = [row.id, `heartbeat:approval:${row.id}`];
      if (row.card_message_id) {
        attentionClauses.push('ref_id = ?');
        attentionParams.push(row.card_message_id);
        const cardMsg = db
          .prepare('SELECT content_json FROM messages WHERE id = ?')
          .get(row.card_message_id) as { content_json: string } | undefined;
        if (cardMsg?.content_json) {
          try {
            const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
            if (typeof parsed['attention_id'] === 'string' && parsed['attention_id'].length > 0) {
              attentionClauses.push('id = ?');
              attentionParams.push(parsed['attention_id']);
            }
          } catch {
            // Ignore malformed card JSON.
          }
        }
      }
      if (row.checkpoint_id) {
        attentionClauses.push("(kind = 'approval' AND ref_id = ?)");
        attentionParams.push(row.checkpoint_id);
      }

      const resolvedAttention = db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND (${attentionClauses.join(' OR ')})`,
        )
        .run(nowIso, reason, ...attentionParams);
      if (Number(resolvedAttention.changes) > 0) {
        appendEventLog(db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: row.id,
          payload: {
            resolved: Number(resolvedAttention.changes),
            reason,
            approval_id: row.id,
          },
          createdAt: nowIso,
        });
      }

      appendAuditLog(db, {
        actor: 'system:orchestrator',
        plane: 'approval',
        action: 'approval.expired',
        targetRef: row.id,
        metadata: { run_id: runId, reason },
        timestamp: nowIso,
      });

      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'message',
        entityId: row.card_message_id,
        payload: { state: 'resolved', approval_status: 'expired', approval_id: row.id },
        createdAt: nowIso,
      });

      appendEventLog(db, {
        eventType: 'capsule.updated',
        entityType: 'approval',
        entityId: row.id,
        payload: { approval_id: row.id, status: 'expired' },
        createdAt: nowIso,
      });
    }

    // Resolve any remaining open approval-kind attention rows bound directly to this runId
    // once no pending approvals or checkpoints remain for the run.
    const remaining = db
      .prepare(
        `SELECT 1 AS hit FROM approvals WHERE run_id = ? AND status = 'pending'
         UNION ALL
         SELECT 1 AS hit FROM human_checkpoints WHERE run_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(runId, runId) as { hit: number } | undefined;
    if (!remaining) {
      const runAttentionRes = db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND kind = 'approval' AND ref_id = ?`,
        )
        .run(nowIso, reason, runId);
      if (Number(runAttentionRes.changes) > 0) {
        appendEventLog(db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: runId,
          payload: {
            resolved: Number(runAttentionRes.changes),
            reason,
            run_id: runId,
          },
          createdAt: nowIso,
        });
      }
    }

    return expiredCount;
  });
}

export interface RunRow {
  readonly id: string;
  readonly thread_id: string;
  readonly idempotency_key: string;
  readonly trace_id: string;
  readonly title: string;
  readonly mode: 'sop' | 'react';
  readonly sop_id: string | null;
  readonly status: RunStatus;
  readonly recovery_state_json?: string | null | undefined;
  readonly current_round: number;
  readonly max_rounds: number;
  readonly max_cost_usd: number;
  readonly timeout_ms: number;
  readonly durability: 'async' | 'exit' | 'sync';
  readonly credential_scope_json: string;
  readonly parent_run_id: string | null;
  readonly forked_from_checkpoint_id: string | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly worker_adapter?: string | undefined;
  readonly acceptance_criteria_json?: string | undefined;
  readonly dispatch_mode?: string | undefined;
  readonly summary_md?: string | null | undefined;
  readonly worker_id?: string | null | undefined;
  readonly worker_label?: string | null | undefined;
  readonly worker_role?: string | null | undefined;
  readonly agent_role?: string | null | undefined;
  readonly verification_route?: string | undefined;
  readonly route_rule_id?: string | null | undefined;
  readonly route_artifact_kind?: string | null | undefined;
  readonly route_criterion_check_ids_json?: string | undefined;
  readonly route_reason_codes_json?: string | undefined;
  readonly route_mapping_version?: string | null | undefined;
  readonly verification_brief_json?: string | undefined;
  readonly route_human_checkpoint_required?: number | null | undefined;
  readonly route_human_checkpoint_reasons_json?: string | null | undefined;
  readonly plan_version?: number | undefined;
  readonly acceptance_status?: string | undefined;
  readonly brief_version?: number | undefined;
  readonly template?: string | null | undefined;
  readonly lane?: RunLane | undefined;
  readonly context_mode?: SubagentContextMode | null | undefined;
  readonly workspace_cwd?: string | null | undefined;
  readonly isolation?: SubagentIsolation | null | undefined;
  readonly subagent_name?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

export interface RunStepRow {
  readonly id: string;
  readonly run_id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  readonly idempotency_key: string;
  readonly error_code: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly detail_md?: string | null | undefined;
  readonly meta_json?: string | null | undefined;
  readonly plan_step_id?: string | null | undefined;
  readonly worker_id?: string | null | undefined;
  readonly tool_name?: string | null | undefined;
  readonly approval_state?: string | null | undefined;
  readonly output_ref?: string | null | undefined;
}

export interface IncidentRecord {
  readonly id: string;
  readonly run_id: string;
  readonly category: string;
  readonly fingerprint: string;
  readonly reopen_count: number;
  readonly status: 'open' | 'resolved' | 'circuit_broken';
  readonly escalated: boolean;
}

const TERMINAL_STATUSES = new Set<RunStatus>(['completed', 'cancelled', 'escalated']);

/**
 * Persists Durable Run lifecycle state, step idempotency reservations, checkpoints,
 * and incident circuit breakers atomically inside `BEGIN IMMEDIATE` (`docs/03` & `docs/10`).
 */
export class RunStore {
  constructor(private readonly db: DatabaseSync) {}

  getDatabase(): DatabaseSync {
    return this.db;
  }

  getRunById(runId: string): RunRow | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined;
    return row ?? null;
  }

  requireRun(runId: string): RunRow {
    const row = this.getRunById(runId);
    if (!row) {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${runId}" not found`);
    }
    return row;
  }

  /**
   * Idempotently spawns a Durable Run in `queued` state with initial checkpoint and event delta.
   */
  spawnRun(
    rawCommand: SpawnRunCommand,
    nowIso = new Date().toISOString(),
  ): {
    readonly run: RunRow;
    readonly created: boolean;
  } {
    const parsed = SpawnRunCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid SpawnRunCommand payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const cmd = parsed.data;
    // Model-derived run metadata is untrusted text: project it once at the durable write
    // boundary so DSML/XML wrappers can never reach runs, checkpoints, events, or Footprint.
    const cleanRunText = (value: string): string =>
      projectModelText(value, { stripXmlTags: true }).replace(/\r\n/g, '\n').trim();
    const safeTitle =
      cleanRunText(cmd.title).replace(/\s+/g, ' ').slice(0, 120).trim() || '未命名任务';
    // ADR-0067: never silently truncate the task/reminder intent at persistence.
    // Request-level length limits are enforced at the API/tool boundary instead.
    const safeIntent = cleanRunText(cmd.intent).trim() || safeTitle;
    const safeWorkerLabel = cmd.worker_label
      ? cleanRunText(cmd.worker_label).slice(0, 120).trim() || null
      : null;
    const safeAcceptanceCriteria = cmd.acceptance_criteria
      .map((criterion) => cleanRunText(criterion).slice(0, 500))
      .filter((criterion) => criterion.length > 0);

    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.db
        .prepare('SELECT * FROM runs WHERE idempotency_key = ?')
        .get(cmd.idempotency_key) as RunRow | undefined;
      if (existing) {
        return { run: existing, created: false };
      }

      const childRole = cmd.agent_role ?? 'worker';
      // ADR-0040: enforce the closed dispatch-edge matrix and MAX_SUBAGENT_DEPTH = 2 at
      // run creation, in addition to protocol validation and tool authorization.
      const dispatch = resolveRunDispatch(this.db, {
        parentRunId: cmd.parent_run_id ?? null,
        childRole,
        threadId: cmd.thread_id,
      });

      const id = `run_${randomUUID()}`;
      const brief = cmd.verification_brief ?? {};
      // ADR-0041 §3: the server derives and persists RouteDecision from the structured brief;
      // free-text intent/acceptance can never downgrade the route.
      const routeDecision = deriveRouteDecision({
        ...(brief.deliverable_count !== undefined
          ? { deliverable_count: brief.deliverable_count }
          : cmd.agent_role === 'verifier'
            ? { deliverable_count: 0 }
            : {}),
        ...(brief.artifact_kind !== undefined ? { artifact_kind: brief.artifact_kind } : {}),
        ...(brief.artifact_kinds !== undefined ? { artifact_kinds: brief.artifact_kinds } : {}),
        acceptance_criteria: safeAcceptanceCriteria,
        ...(brief.check_criteria !== undefined ? { check_criteria: brief.check_criteria } : {}),
        ...(brief.external_commitment !== undefined
          ? { external_commitment: brief.external_commitment }
          : {}),
        ...(brief.verify_depth !== undefined ? { verify_depth: brief.verify_depth } : {}),
        ...(brief.flags !== undefined ? { flags: brief.flags } : {}),
        ...(brief.human_judgment_criteria !== undefined
          ? { human_judgment_criteria: brief.human_judgment_criteria }
          : {}),
        ...(brief.human_checkpoints !== undefined
          ? { human_checkpoints: brief.human_checkpoints }
          : {}),
      });
      this.db
        .prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title, mode, sop_id,
             status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             credential_scope_json, acceptance_criteria_json, worker_id, worker_label, worker_role,
             parent_run_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
             route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
             verification_brief_json, route_human_checkpoint_required,
             route_human_checkpoint_reasons_json,
             template, lane, context_mode, workspace_cwd, isolation, subagent_name,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          cmd.thread_id,
          cmd.idempotency_key,
          cmd.trace_id,
          safeTitle,
          cmd.mode,
          cmd.sop_id ?? null,
          cmd.constraints.max_rounds,
          cmd.constraints.max_cost_usd,
          cmd.constraints.timeout_ms,
          cmd.constraints.durability,
          JSON.stringify(cmd.credential_scope),
          JSON.stringify(safeAcceptanceCriteria),
          cmd.worker_id ?? id,
          safeWorkerLabel,
          cmd.worker_role ?? (cmd.parent_run_id ? 'subagent' : 'lead'),
          cmd.parent_run_id ?? null,
          dispatch.childRole,
          routeDecision.route,
          routeDecision.matched_rule_id,
          routeDecision.artifact_kind ?? null,
          JSON.stringify(routeDecision.criterion_check_ids),
          JSON.stringify(routeDecision.reason_codes),
          routeDecision.mapping_version,
          JSON.stringify(brief),
          routeDecision.human_checkpoint_required ? 1 : 0,
          JSON.stringify(routeDecision.human_checkpoint_reasons),
          cmd.template ?? null,
          cmd.lane ?? 'interactive',
          cmd.context_mode ?? null,
          cmd.workspace_cwd ?? null,
          cmd.isolation ?? null,
          cmd.subagent_name ?? null,
          nowIso,
          nowIso,
        );

      const initialState = {
        intent: safeIntent,
        acceptance_criteria: safeAcceptanceCriteria,
        input_refs: cmd.input_refs,
        session_key: cmd.session_key,
        verification_route: routeDecision.route,
        route_decision: routeDecision,
      };

      insertBriefRevisionRow({
        db: this.db,
        runId: id,
        version: 1,
        briefJson: JSON.stringify(brief),
        acceptanceCriteria: safeAcceptanceCriteria,
        routeDecision,
        cause: 'initial',
        createdBy: 'system:orchestrator',
        createdAt: nowIso,
      });

      this.db
        .prepare(
          `INSERT INTO run_checkpoints (
             checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
           ) VALUES (?, ?, NULL, 0, ?, ?, NULL, ?)`,
        )
        .run(
          `chk_${randomUUID()}`,
          id,
          cmd.constraints.durability,
          JSON.stringify(initialState),
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: id,
        payload: {
          run_id: id,
          thread_id: cmd.thread_id,
          title: safeTitle,
          status: 'queued',
          mode: cmd.mode,
          verification_route: routeDecision.route,
          route_rule_id: routeDecision.matched_rule_id,
        },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'system:orchestrator',
        plane: 'orchestrator',
        action: 'run.spawned',
        targetRef: id,
        metadata: {
          trace_id: cmd.trace_id,
          mode: cmd.mode,
          sop_id: cmd.sop_id ?? null,
          agent_role: dispatch.childRole,
          parent_run_id: cmd.parent_run_id ?? null,
          verification_route: routeDecision.route,
          route_rule_id: routeDecision.matched_rule_id,
          route_mapping_version: routeDecision.mapping_version,
        },
        timestamp: nowIso,
      });

      return { run: this.requireRun(id), created: true };
    });
  }

  /**
   * ADR-0123 / ADR-0124 seamless subagent resume: atomically transitions a `paused`,
   * `awaiting_user`, `interrupted`, `failed`, or recent `completed` subagent run back to
   * `running` inside `BEGIN IMMEDIATE` so persisted `worker_conversation_v1` and
   * `workspace_cwd` are reused. Grants a fresh incremental segment budget
   * (`SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT = 30`), increments `resume_segments` (bounded by
   * `SUBAGENT_MAX_RESUME_SEGMENTS = 10`), and keeps `cumulative_steps` strictly monotonic.
   * Historical `verifier`/`coordinator` rows remain strictly read-only and are rejected.
   */
  reopenSubagentRunForResume(
    runId: string,
    options?: {
      readonly reason?: string | undefined;
      readonly stepBudgetSegment?: number | undefined;
      readonly nowIso?: string | undefined;
    },
  ): RunRow {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const current = this.requireRun(runId);
      if (current.worker_role === 'main_approval_anchor') {
        throw new AiloraError('ERR_NOT_FOUND', `Run "${runId}" not found`);
      }
      if (current.agent_role === 'verifier' || current.agent_role === 'coordinator') {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          `Legacy "${current.agent_role}" run "${runId}" is read-only and cannot be resumed`,
        );
      }
      const resumableStatuses: ReadonlySet<RunStatus> = new Set([
        'paused',
        'awaiting_user',
        'interrupted',
        'failed',
        'completed',
      ]);
      if (!resumableStatuses.has(current.status)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Subagent run "${runId}" in status "${current.status}" cannot be resumed`,
        );
      }
      const pendingGate = findPendingHumanGateForRun(this.db, runId);
      if (pendingGate) {
        throw new AiloraError('ERR_CONFLICT', pendingGate.message, {
          details: {
            reason: `pending_${pendingGate.kind}`,
            gate_kind: pendingGate.kind,
            ref_id: pendingGate.refId,
            run_id: runId,
          },
        });
      }

      const priorRecovery = parseRecoveryStateLocal(current.recovery_state_json);
      const priorResumeSegments = priorRecovery.resume_segments ?? 0;
      if (priorResumeSegments >= SUBAGENT_MAX_RESUME_SEGMENTS) {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Subagent run "${runId}" reached maximum resume segment ceiling (${priorResumeSegments}/${SUBAGENT_MAX_RESUME_SEGMENTS}). Start a fresh subagent if further work is needed.`,
          {
            details: {
              run_id: runId,
              resume_segments: priorResumeSegments,
              max_resume_segments: SUBAGENT_MAX_RESUME_SEGMENTS,
            },
          },
        );
      }

      const cumulativeSteps = Math.max(current.current_round, priorRecovery.cumulative_steps ?? 0);
      const nextResumeSegments = priorResumeSegments + 1;
      const stepBudgetSegment = Math.max(
        1,
        Math.min(
          100,
          Math.floor(options?.stepBudgetSegment ?? SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT),
        ),
      );
      const nextMaxRounds = Math.max(current.max_rounds, cumulativeSteps + stepBudgetSegment);
      const nextRecoveryObj: Record<string, unknown> = {
        ...priorRecovery,
        resumed_at: nowIso,
        cumulative_steps: cumulativeSteps,
        resume_segments: nextResumeSegments,
        step_budget_segment: stepBudgetSegment,
      };
      delete nextRecoveryObj['paused_reason'];
      delete nextRecoveryObj['stagnation_kind'];
      delete nextRecoveryObj['paused_at'];

      this.db
        .prepare(
          `UPDATE runs
           SET status = 'running',
               completed_at = NULL,
               current_round = ?,
               max_rounds = ?,
               recovery_state_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(cumulativeSteps, nextMaxRounds, JSON.stringify(nextRecoveryObj), nowIso, runId);
      appendEventLog(this.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: runId,
        payload: {
          run_id: runId,
          status: 'running',
          resumed_from: current.status,
          cumulative_steps: cumulativeSteps,
          resume_segments: nextResumeSegments,
          step_budget_segment: stepBudgetSegment,
          ...(options?.reason ? { reason: options.reason } : {}),
        },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:orchestrator',
        plane: 'orchestrator',
        action: 'run.status.resumed',
        targetRef: runId,
        metadata: {
          from: current.status,
          to: 'running',
          reason: options?.reason ?? 'subagent_resume',
          cumulative_steps: cumulativeSteps,
          resume_segments: nextResumeSegments,
          step_budget_segment: stepBudgetSegment,
        },
        timestamp: nowIso,
      });
      return this.requireRun(runId);
    });
  }

  /**
   * Projects a structured `SubagentInspectSummary` for `manage_subagents(action='inspect')`.
   */
  getSubagentInspectSummary(runId: string, nowMs = Date.now()): SubagentInspectSummary {
    const run = this.requireRun(runId);
    const recovery = parseRecoveryStateLocal(run.recovery_state_json);
    const stepRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ?')
      .get(runId) as { cnt: number } | undefined;
    const stepsCompleted = Math.max(
      Number(stepRow?.cnt ?? 0),
      run.current_round,
      recovery.cumulative_steps ?? 0,
    );
    const createdMs = Date.parse(run.created_at);
    const endMs = run.completed_at ? Date.parse(run.completed_at) : nowMs;
    const elapsedMs =
      Number.isFinite(createdMs) && Number.isFinite(endMs)
        ? Math.max(0, Math.round(endMs - createdMs))
        : 0;
    const artifactRows = this.db
      .prepare(
        `SELECT storage_path, title FROM library_items
         WHERE source_run_id = ? AND deleted_at IS NULL
         ORDER BY created_at ASC LIMIT 50`,
      )
      .all(runId) as Array<{ storage_path: string; title: string }>;
    const writtenFiles = artifactRows.map((row) => row.storage_path || row.title).slice(0, 50);
    const lastErrorRow = this.db
      .prepare(
        `SELECT content FROM agent_messages
         WHERE run_id = ? AND kind = 'error'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId) as { content: string } | undefined;
    const lifecycleStatus = run.status === 'escalated' ? 'failed' : run.status;

    return SubagentInspectSummarySchema.parse({
      run_id: run.id,
      ...(run.subagent_name ? { subagent_name: run.subagent_name } : {}),
      ...(run.template ? { template: run.template } : {}),
      lane: run.lane ?? 'interactive',
      status: lifecycleStatus,
      ...(recovery.paused_reason ? { paused_reason: recovery.paused_reason } : {}),
      steps_completed: stepsCompleted,
      max_rounds: run.max_rounds,
      cumulative_steps: stepsCompleted,
      ...(recovery.resume_segments !== undefined
        ? { resume_segments: recovery.resume_segments }
        : {}),
      ...(recovery.step_budget_segment !== undefined
        ? { step_budget_segment: recovery.step_budget_segment }
        : {}),
      elapsed_ms: elapsedMs,
      written_files: writtenFiles,
      last_error: lastErrorRow?.content ? lastErrorRow.content.slice(0, 400) : null,
      ...(run.workspace_cwd ? { workspace_cwd: run.workspace_cwd } : {}),
      updated_at: run.updated_at,
    });
  }

  /**
   * Re-queues an already-running run in place for immediate worker resume (for example,
   * when a user completes browser takeover & handback before the worker finishes yielding
   * into `awaiting_user`). Avoids an illegal `running -> running` state transition.
   */
  requeueRunningForResume(
    runId: string,
    options: {
      readonly leaseOwner: string;
      readonly leaseExpiresAt: string;
      readonly currentRound?: number | undefined;
      readonly checkpointState?: Record<string, unknown> | undefined;
      readonly nextStep?: string | null | undefined;
      readonly reason?: string | undefined;
      readonly nowIso?: string | undefined;
    },
  ): RunRow {
    const nowIso = options.nowIso ?? new Date().toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const current = this.requireRun(runId);
      if (current.status !== 'running') {
        throw new AiloraError(
          'ERR_CONFLICT',
          `requeueRunningForResume requires status "running", got "${current.status}"`,
        );
      }
      const nextRound = options.currentRound ?? current.current_round;
      this.db
        .prepare(
          `UPDATE runs
           SET current_round = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(nextRound, options.leaseOwner, options.leaseExpiresAt, nowIso, runId);

      if (options.checkpointState !== undefined) {
        const parentRow = this.db
          .prepare(
            `SELECT checkpoint_id, step_index FROM run_checkpoints
             WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`,
          )
          .get(runId) as { checkpoint_id: string; step_index: number } | undefined;

        this.db
          .prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `chk_${randomUUID()}`,
            runId,
            parentRow?.checkpoint_id ?? null,
            nextRound,
            current.durability,
            JSON.stringify(options.checkpointState),
            options.nextStep ?? null,
            nowIso,
          );
      }

      appendEventLog(this.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: runId,
        payload: {
          run_id: runId,
          status: 'running',
          current_round: nextRound,
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
        },
        createdAt: nowIso,
      });

      return this.requireRun(runId);
    });
  }

  transitionRun(
    runId: string,
    toStatus: RunStatus,
    options: {
      readonly leaseOwner?: string | null | undefined;
      readonly leaseExpiresAt?: string | null | undefined;
      readonly currentRound?: number | undefined;
      readonly checkpointState?: Record<string, unknown> | undefined;
      readonly nextStep?: string | null | undefined;
      readonly reason?: string | undefined;
      readonly acceptanceStatus?:
        | 'unknown'
        | 'passed'
        | 'failed'
        | 'not_applicable'
        | 'verified_pass'
        | 'surface_only_unverified'
        | 'env_unavailable'
        | undefined;
      readonly recoveryState?: Record<string, unknown> | undefined;
      readonly nowIso?: string | undefined;
    } = {},
  ): RunRow {
    const nowIso = options.nowIso ?? new Date().toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const current = this.requireRun(runId);
      if (!isValidRunTransition(current.status, toStatus)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Illegal run status transition ${current.status} -> ${toStatus}`,
        );
      }

      const completedAt = TERMINAL_STATUSES.has(toStatus) ? nowIso : null;
      const clearsLease = TERMINAL_STATUSES.has(toStatus) || toStatus === 'interrupted';
      const nextRound = options.currentRound ?? current.current_round;
      const leaseOwner =
        options.leaseOwner !== undefined
          ? options.leaseOwner
          : clearsLease
            ? null
            : current.lease_owner;
      const leaseExpiresAt =
        options.leaseExpiresAt !== undefined
          ? options.leaseExpiresAt
          : clearsLease
            ? null
            : current.lease_expires_at;

      this.db
        .prepare(
          `UPDATE runs
           SET status = ?, current_round = ?, lease_owner = ?, lease_expires_at = ?,
               updated_at = ?, completed_at = COALESCE(?, completed_at),
               acceptance_status = COALESCE(?, acceptance_status),
               recovery_state_json = COALESCE(?, recovery_state_json)
           WHERE id = ?`,
        )
        .run(
          toStatus,
          nextRound,
          leaseOwner,
          leaseExpiresAt,
          nowIso,
          completedAt,
          options.acceptanceStatus ?? null,
          options.recoveryState !== undefined ? JSON.stringify(options.recoveryState) : null,
          runId,
        );

      if (toStatus === 'completed' || toStatus === 'cancelled' || toStatus === 'escalated') {
        finalizeRunPlanInTx(this.db, runId, toStatus, nowIso);
      } else if (toStatus === 'failed') {
        finalizeRunPlanInTx(this.db, runId, 'failed', nowIso);
      }

      if (options.checkpointState !== undefined) {
        const parentRow = this.db
          .prepare(
            `SELECT checkpoint_id, step_index FROM run_checkpoints
             WHERE run_id = ? ORDER BY created_at DESC LIMIT 1`,
          )
          .get(runId) as { checkpoint_id: string; step_index: number } | undefined;

        this.db
          .prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `chk_${randomUUID()}`,
            runId,
            parentRow?.checkpoint_id ?? null,
            nextRound,
            current.durability,
            JSON.stringify(options.checkpointState),
            options.nextStep ?? null,
            nowIso,
          );
      }

      appendEventLog(this.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: runId,
        payload: {
          run_id: runId,
          status: toStatus,
          current_round: nextRound,
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
        },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'system:orchestrator',
        plane: 'orchestrator',
        action: `run.status.${toStatus}`,
        targetRef: runId,
        metadata: {
          from: current.status,
          to: toStatus,
          round: nextRound,
          reason: options.reason ?? null,
        },
        timestamp: nowIso,
      });

      return this.requireRun(runId);
    });
  }

  /**
   * Advances `current_round` and persists a new checkpoint for an actively running Run.
   */
  saveRoundCheckpoint(
    runId: string,
    input: {
      readonly currentRound: number;
      readonly checkpointState?: Record<string, unknown> | undefined;
      readonly nextStep?: string | null | undefined;
      readonly nowIso?: string | undefined;
    },
  ): RunRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return withImmediateTx(this.db, () => {
      const current = this.requireRun(runId);
      if (current.status !== 'running') {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Cannot save round checkpoint while run is in "${current.status}"`,
        );
      }
      this.db
        .prepare('UPDATE runs SET current_round = ?, updated_at = ? WHERE id = ?')
        .run(input.currentRound, nowIso, runId);

      if (input.checkpointState !== undefined) {
        const parentRow = this.db
          .prepare(
            `SELECT checkpoint_id FROM run_checkpoints
             WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`,
          )
          .get(runId) as { checkpoint_id: string } | undefined;

        this.db
          .prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `chk_${randomUUID()}`,
            runId,
            parentRow?.checkpoint_id ?? null,
            input.currentRound,
            current.durability,
            JSON.stringify(input.checkpointState),
            input.nextStep ?? null,
            nowIso,
          );
      }

      return this.requireRun(runId);
    });
  }

  /**
   * Atomically reserves a step `idempotency_key` prior to external capability dispatch.
   */
  reserveStep(input: {
    readonly runId: string;
    readonly stepIndex: number;
    readonly name: string;
    readonly capability: string;
    readonly idempotencyKey: string;
    readonly nowIso?: string | undefined;
  }): { readonly alreadySucceeded: boolean; readonly step: RunStepRow } {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const safeName = projectModelText(input.name, { stripXmlTags: true }).slice(0, 120);
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.db
        .prepare('SELECT * FROM run_steps WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as RunStepRow | undefined;
      if (existing) {
        if (existing.status === 'succeeded') {
          return { alreadySucceeded: true, step: existing };
        }
        this.db
          .prepare(
            `UPDATE run_steps
             SET status = 'running', error_code = NULL, started_at = ?, finished_at = NULL
             WHERE id = ?`,
          )
          .run(nowIso, existing.id);

        appendEventLog(this.db, {
          eventType: 'run.step.updated',
          entityType: 'run_step',
          entityId: existing.id,
          payload: {
            run_id: existing.run_id,
            step_id: existing.id,
            name: existing.name,
            status: 'running',
          },
          createdAt: nowIso,
        });

        const updated = this.db.prepare('SELECT * FROM run_steps WHERE id = ?').get(existing.id) as
          RunStepRow | undefined;
        if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Missing run step after update');
        return { alreadySucceeded: false, step: updated };
      }

      const id = `stp_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key, started_at
           ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.stepIndex,
          safeName,
          input.capability,
          input.idempotencyKey,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'run.step.updated',
        entityType: 'run_step',
        entityId: id,
        payload: {
          run_id: input.runId,
          step_id: id,
          step_index: input.stepIndex,
          name: safeName,
          status: 'running',
        },
        createdAt: nowIso,
      });

      const created = this.db.prepare('SELECT * FROM run_steps WHERE id = ?').get(id) as
        RunStepRow | undefined;
      if (!created) throw new AiloraError('ERR_TX_INVARIANT', 'Missing run step after insert');
      return { alreadySucceeded: false, step: created };
    });
  }

  completeStep(
    stepRowId: string,
    rawResult: StepExecutionResult,
    options: {
      readonly contextKey?: string | undefined;
      readonly nextStep?: string | null | undefined;
      readonly nowIso?: string | undefined;
    } = {},
  ): RunStepRow {
    const parsed = StepExecutionResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid StepExecutionResult payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const result = parsed.data;
    const nowIso = options.nowIso ?? new Date().toISOString();

    return withImmediateTx(this.db, () => {
      const step = this.db.prepare('SELECT * FROM run_steps WHERE id = ?').get(stepRowId) as
        RunStepRow | undefined;
      if (!step) {
        throw new AiloraError('ERR_NOT_FOUND', `Run step "${stepRowId}" not found`);
      }

      const run = this.requireRun(step.run_id);
      this.db
        .prepare(
          `UPDATE run_steps
           SET status = ?, error_code = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(result.status, result.error?.code ?? null, nowIso, stepRowId);

      const ctxKey = options.contextKey ?? `step.${result.step_id}`;
      this.db
        .prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(
          step.run_id,
          ctxKey,
          JSON.stringify({
            summary: result.summary,
            outputs: result.outputs,
            artifacts: result.artifacts,
          }),
          nowIso,
        );

      const parentRow = this.db
        .prepare(
          `SELECT checkpoint_id FROM run_checkpoints
           WHERE run_id = ? ORDER BY created_at DESC LIMIT 1`,
        )
        .get(step.run_id) as { checkpoint_id: string } | undefined;

      this.db
        .prepare(
          `INSERT INTO run_checkpoints (
             checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `chk_${randomUUID()}`,
          step.run_id,
          parentRow?.checkpoint_id ?? null,
          step.step_index,
          run.durability,
          JSON.stringify({
            last_step_id: result.step_id,
            status: result.status,
            summary: result.summary,
            outputs: result.outputs,
          }),
          options.nextStep ?? null,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'run.step.updated',
        entityType: 'run_step',
        entityId: stepRowId,
        payload: {
          run_id: step.run_id,
          step_id: stepRowId,
          step_index: step.step_index,
          name: step.name,
          status: result.status,
          summary: result.summary,
          ...(result.error ? { error_code: result.error.code } : {}),
        },
        createdAt: nowIso,
      });

      const updated = this.db.prepare('SELECT * FROM run_steps WHERE id = ?').get(stepRowId) as
        RunStepRow | undefined;
      if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Missing run step after completion');
      return updated;
    });
  }

  getLatestCheckpoint<T = Record<string, unknown>>(
    runId: string,
  ): {
    readonly checkpointId: string;
    readonly stepIndex: number;
    readonly nextStep: string | null;
    readonly state: T;
  } | null {
    const row = this.db
      .prepare(
        `SELECT checkpoint_id, step_index, next_step, state_json
         FROM run_checkpoints
         WHERE run_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(runId) as
      | { checkpoint_id: string; step_index: number; next_step: string | null; state_json: string }
      | undefined;

    if (!row) return null;
    return {
      checkpointId: row.checkpoint_id,
      stepIndex: row.step_index,
      nextStep: row.next_step,
      state: safeJsonParse<T>(row.state_json),
    };
  }

  /**
   * Records a deduplicated incident and escalates the Run after `max_reopens = 3`.
   */
  recordIncident(
    runId: string,
    category: string,
    fingerprint: string,
    evidenceRef?: string,
    nowIso = new Date().toISOString(),
  ): IncidentRecord {
    return withImmediateTx(this.db, () => {
      const run = this.requireRun(runId);
      const existing = this.db
        .prepare(
          `SELECT id, run_id, category, fingerprint, reopen_count, status
           FROM run_incidents
           WHERE run_id = ? AND category = ? AND fingerprint = ?`,
        )
        .get(runId, category, fingerprint) as
        | {
            id: string;
            run_id: string;
            category: string;
            fingerprint: string;
            reopen_count: number;
            status: 'open' | 'resolved' | 'circuit_broken';
          }
        | undefined;

      const nextReopen = (existing?.reopen_count ?? 0) + 1;
      const escalated = shouldEscalateIncident(nextReopen);
      const nextStatus: 'open' | 'circuit_broken' = escalated ? 'circuit_broken' : 'open';
      const incidentId = existing?.id ?? `inc_${randomUUID()}`;

      if (existing) {
        this.db
          .prepare(
            `UPDATE run_incidents
             SET reopen_count = ?, status = ?, evidence_ref = COALESCE(?, evidence_ref), updated_at = ?
             WHERE id = ?`,
          )
          .run(nextReopen, nextStatus, evidenceRef ?? null, nowIso, existing.id);
      } else {
        this.db
          .prepare(
            `INSERT INTO run_incidents (
               id, run_id, category, fingerprint, reopen_count, status, evidence_ref, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            incidentId,
            runId,
            category,
            fingerprint,
            nextReopen,
            nextStatus,
            evidenceRef ?? null,
            nowIso,
            nowIso,
          );
      }

      if (
        escalated &&
        !TERMINAL_STATUSES.has(run.status) &&
        isValidRunTransition(run.status, 'escalated')
      ) {
        this.db
          .prepare(
            `UPDATE runs
             SET status = 'escalated', lease_owner = NULL, lease_expires_at = NULL,
                 updated_at = ?, completed_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, runId);

        appendEventLog(this.db, {
          eventType: 'run.updated',
          entityType: 'run',
          entityId: runId,
          payload: {
            run_id: runId,
            status: 'escalated',
            reason: `incident_circuit_breaker:${category}:${fingerprint}`,
          },
          createdAt: nowIso,
        });

        appendAuditLog(this.db, {
          actor: 'system:circuit-breaker',
          plane: 'orchestrator',
          action: 'run.escalated',
          targetRef: runId,
          metadata: { category, fingerprint, reopen_count: nextReopen },
          timestamp: nowIso,
        });
      }

      return {
        id: incidentId,
        run_id: runId,
        category,
        fingerprint,
        reopen_count: nextReopen,
        status: nextStatus,
        escalated,
      };
    });
  }

  requestExplicitStop(runId: string, nowIso = new Date().toISOString()): RunRow {
    const current = this.requireRun(runId);
    if (current.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${runId}" not found`);
    }
    if (TERMINAL_STATUSES.has(current.status)) {
      withImmediateTxIfNeeded(this.db, () => {
        cancelPendingCheckpointsForRun(this.db, runId, {
          reason: 'explicit_user_stop',
          nowMs: Date.parse(nowIso),
        });
        expirePendingApprovalsForRunInTx(this.db, runId, {
          reason: 'explicit_user_stop',
          nowIso,
        });
      });
      return current;
    }
    return withImmediateTxIfNeeded(this.db, () => {
      const stopped = this.transitionRun(runId, 'cancelled', {
        reason: 'explicit_user_stop',
        nowIso,
      });
      cancelPendingCheckpointsForRun(this.db, runId, {
        reason: 'explicit_user_stop',
        nowMs: Date.parse(nowIso),
      });
      expirePendingApprovalsForRunInTx(this.db, runId, {
        reason: 'explicit_user_stop',
        nowIso,
      });
      return stopped;
    });
  }
}
