import type { DatabaseSync } from 'node:sqlite';
import type {
  AcceptanceAction,
  AcceptanceSafeSummaryKey,
  FailureClass,
  VerificationDecision,
  WorkerAdapterKind,
} from '@ailora/protocol';
import {
  appendEventLog,
  reopenLastPlanStepForAcceptance,
  withImmediateTx,
} from '../../db/index.js';
import type { WorkerRunResult } from '../../worker/index.js';
import { setAcceptanceFeedback } from '../../worker/run-state.js';
import { detectFailureOscillation } from '../../worker/evaluator/fuses.js';
import type { RunRow, RunStore } from '../checkpointer.js';
import { parseRunContextJson, writeRunContextJsonValue } from './artifacts.js';
import { failureFeedbackNote, type NormalizedInspection } from './evidence.js';
import {
  getTaskRemainingCostUsd,
  parseIdempotencyKeys,
  reserveDefectRepair,
  setTaskPausedReason,
  settleRepairCost,
  withTaskRepairLock,
  type TaskAcceptanceStateRow,
} from './retry-policy.js';

export interface RepairCostGuardRecord {
  readonly baseline_run_cost_usd: number;
  /** Positive remaining USD budget for capped runs; `null` means unlimited (`max_cost_usd <= 0`). */
  readonly remaining_usd: number | null;
  readonly target_run_id: string;
  readonly excluded_run_ids: readonly string[];
}

/**
 * Normalizes a persisted or computed `repair_cost_guard.remaining_usd` value.
 * Unlimited (`null`, non-finite, or `<= 0`) returns `null` so readers skip the budget guard
 * instead of coercing `JSON.stringify(Infinity) -> null` into `$0`.
 */
export function normalizeRepairCostGuardRemainingUsd(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return raw;
}

export function readRepairCostGuardRecord(
  db: DatabaseSync,
  rootRunId: string,
): RepairCostGuardRecord | null {
  const parsed = parseRunContextJson<Record<string, unknown>>(db, rootRunId, 'repair_cost_guard');
  if (!parsed) return null;
  const baseline =
    typeof parsed['baseline_run_cost_usd'] === 'number' &&
    Number.isFinite(parsed['baseline_run_cost_usd'])
      ? Math.max(0, parsed['baseline_run_cost_usd'])
      : 0;
  const targetRunId = typeof parsed['target_run_id'] === 'string' ? parsed['target_run_id'] : '';
  if (!targetRunId) return null;
  const excludedRunIds = Array.isArray(parsed['excluded_run_ids'])
    ? parsed['excluded_run_ids'].filter((id): id is string => typeof id === 'string')
    : [];
  return {
    baseline_run_cost_usd: baseline,
    remaining_usd: normalizeRepairCostGuardRemainingUsd(parsed['remaining_usd']),
    target_run_id: targetRunId,
    excluded_run_ids: excludedRunIds,
  };
}

const FAILURE_HISTORY_CONTEXT_KEY = 'acceptance_failure_fingerprints';
const LAYER2_SEMANTIC_REPAIR_CONTEXT_KEY = 'acceptance_layer2_semantic_repair_v1';

/**
 * ADR-0116 (E5-Repair): A first Layer-0 carrier/smoke syntax repair (`defect_repair_attempts === 1`)
 * that subsequently passes Layer-0 + real host Chromium smoke verification may stay on `'auto'`
 * and take the Layer-1 fast track. Escalate to `'deep'` only when `defect_repair_attempts >= 2`
 * or when a Layer-2 clean-room evaluator semantic rejection triggered a repair.
 */
export function shouldEscalateRepairToDeep(params: {
  readonly db: DatabaseSync;
  readonly rootRunId: string;
  readonly runId: string;
  readonly defectRepairAttempts: number;
}): boolean {
  if (params.defectRepairAttempts >= 2) return true;
  if (params.defectRepairAttempts <= 0) return false;
  const marker = parseRunContextJson<{ readonly triggered?: boolean }>(
    params.db,
    params.rootRunId,
    LAYER2_SEMANTIC_REPAIR_CONTEXT_KEY,
  );
  if (marker?.triggered === true) return true;
  try {
    const rejected = params.db
      .prepare(
        `SELECT 1 AS present FROM verification_decisions
         WHERE run_id = ? AND verdict IN ('needs_fix', 'reject')
         LIMIT 1`,
      )
      .get(params.runId) as { present?: number } | undefined;
    if (rejected) return true;
  } catch {
    // Ignore when verification_decisions is absent in isolated unit harnesses.
  }
  return false;
}

function getRunTreeRunIds(db: DatabaseSync, rootRunId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT id FROM run_tree`,
    )
    .all(rootRunId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function getRunIdsCostUsd(db: DatabaseSync, runIds: readonly string[]): number {
  if (runIds.length === 0) return 0;
  const placeholders = runIds.map(() => '?').join(', ');
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
       WHERE run_id IN (${placeholders})`,
    )
    .get(...runIds) as { cost: number } | undefined;
  const cost = Number(row?.cost ?? 0);
  return Number.isFinite(cost) ? cost : 0;
}

function getGuardedRepairCostUsd(
  db: DatabaseSync,
  rootRunId: string,
  guard: Pick<RepairCostGuardRecord, 'excluded_run_ids'>,
): number {
  const excluded = new Set(guard.excluded_run_ids);
  const included = getRunTreeRunIds(db, rootRunId).filter((id) => !excluded.has(id));
  return getRunIdsCostUsd(db, included);
}

export function setRepairCostGuard(
  db: DatabaseSync,
  rootRunId: string,
  targetRunId: string,
  remainingUsd: number | null,
): RepairCostGuardRecord {
  const excludedRunIds = getRunTreeRunIds(db, rootRunId).filter((id) => id !== targetRunId);
  const baselineRunCostUsd = getRunIdsCostUsd(db, [targetRunId]);
  // Never pass Infinity/NaN to JSON.stringify (which turns Infinity into null and used to be
  // read back as $0): persist explicit `null` when root max_cost_usd <= 0 (unlimited).
  const normalizedRemainingUsd = normalizeRepairCostGuardRemainingUsd(remainingUsd);
  const record: RepairCostGuardRecord = {
    baseline_run_cost_usd: baselineRunCostUsd,
    remaining_usd: normalizedRemainingUsd,
    target_run_id: targetRunId,
    excluded_run_ids: excludedRunIds,
  };
  writeRunContextJsonValue(db, rootRunId, 'repair_cost_guard', record);
  return record;
}

function clearRepairCostGuard(db: DatabaseSync, runId: string): void {
  try {
    withImmediateTx(db, () => {
      db.prepare("DELETE FROM run_context WHERE run_id = ? AND key = 'repair_cost_guard'").run(
        runId,
      );
    });
  } catch {
    // best-effort cleanup; guard is overwritten on next repair
  }
}

function loadFailureHistory(db: DatabaseSync, rootRunId: string): string[][] {
  const raw = parseRunContextJson<unknown>(db, rootRunId, FAILURE_HISTORY_CONTEXT_KEY);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is unknown[] => Array.isArray(entry))
    .map((entry) => entry.filter((item): item is string => typeof item === 'string'))
    .slice(-10);
}

export interface RepairFailureOutcome {
  readonly oscillating: boolean;
  readonly reason?: string | undefined;
  readonly historyDepth: number;
}

/**
 * Records the current failed-attempt fingerprint set and checks A→B→A / no-improvement
 * oscillator fuses. When triggered, the task is paused with `oscillation_detected` and no
 * further automatic repair is dispatched.
 */
export function observeRepairFailure(params: {
  readonly db: DatabaseSync;
  readonly rootRunId: string;
  readonly failureClass: FailureClass;
  readonly fingerprints: readonly string[];
}): RepairFailureOutcome {
  const history = loadFailureHistory(params.db, params.rootRunId);
  const normalized = [...new Set(params.fingerprints.filter(Boolean))].sort();
  history.push(normalized);
  const trimmed = history.slice(-10);
  writeRunContextJsonValue(params.db, params.rootRunId, FAILURE_HISTORY_CONTEXT_KEY, trimmed);
  const oscillation = detectFailureOscillation(trimmed);
  if (oscillation.oscillating) {
    setTaskPausedReason(
      params.db,
      params.rootRunId,
      'oscillation_detected',
      'oscillation_detected',
    );
  }
  return {
    oscillating: oscillation.oscillating,
    ...(oscillation.reason ? { reason: oscillation.reason } : {}),
    historyDepth: trimmed.length,
  };
}

export interface DefectRepairOutcome {
  readonly reserved: boolean;
  readonly oscillating?: boolean | undefined;
  readonly oscillationReason?: string | undefined;
  readonly reason?:
    'budget_exhausted' | 'non_builtin' | 'oscillation' | 'run_not_running' | undefined;
  readonly repairRes?: WorkerRunResult | undefined;
  readonly taskState: TaskAcceptanceStateRow;
}

/**
 * Reserved defect-repair attempt (`defect_repair_attempts`): serialized per root task, bounded
 * only by the task recursive-subtree hard cost gate + oscillation/other fuses. Legacy fixed
 * attempt/USD limits are retired.
 */
export async function runReservedDefectRepair(params: {
  readonly db: DatabaseSync;
  readonly store: RunStore;
  readonly run: RunRow;
  readonly rootRunId: string;
  readonly handoffId: string;
  readonly adapterKind: WorkerAdapterKind;
  readonly taskState: TaskAcceptanceStateRow;
  readonly failureClass: FailureClass;
  readonly fingerprints: readonly string[];
  readonly inspection?: NormalizedInspection | undefined;
  readonly verification?: VerificationDecision | null | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly executeAttempt: (options?: {
    readonly idempotencyKey?: string | undefined;
  }) => Promise<WorkerRunResult>;
  readonly onProgress?:
    ((event: { readonly state: 'working'; readonly reason: string }) => void) | undefined;
  readonly persistAcceptanceDecision: (
    db: DatabaseSync,
    input: {
      readonly runId: string;
      readonly handoffId: string;
      readonly verificationId?: string | undefined;
      readonly action: AcceptanceAction;
      readonly safeSummaryKey: AcceptanceSafeSummaryKey;
      readonly attempt: number;
      readonly costUsd: number;
      readonly presentationText: string;
    },
  ) => unknown;
}): Promise<DefectRepairOutcome> {
  return withTaskRepairLock(params.rootRunId, async () => {
    // ADR-0086: never reopen plan steps or dispatch repair for a run that has already
    // transitioned to failed/cancelled/escalated or been aborted.
    const latestRun = params.store.getRunById(params.run.id);
    if (!latestRun || latestRun.status !== 'running' || params.abortSignal?.aborted) {
      return { reserved: false, reason: 'run_not_running', taskState: params.taskState };
    }
    if (params.adapterKind !== 'builtin') {
      return { reserved: false, reason: 'non_builtin', taskState: params.taskState };
    }
    if (params.fingerprints.length > 0) {
      const fuse = observeRepairFailure({
        db: params.db,
        rootRunId: params.rootRunId,
        failureClass: params.failureClass,
        fingerprints: params.fingerprints,
      });
      if (fuse.oscillating) {
        return {
          reserved: false,
          oscillating: true,
          oscillationReason: fuse.reason,
          reason: 'oscillation',
          taskState: params.taskState,
        };
      }
    }
    const remainingBudgetUsd = getTaskRemainingCostUsd(
      params.db,
      params.store,
      params.rootRunId,
      params.run,
    );
    const reservation = reserveDefectRepair({
      db: params.db,
      rootRunId: params.rootRunId,
      runId: params.run.id,
      failureClass: params.failureClass,
      remainingBudgetUsd,
    });
    if (!reservation) {
      setTaskPausedReason(params.db, params.rootRunId, 'env_unavailable', params.failureClass);
      return { reserved: false, reason: 'budget_exhausted', taskState: params.taskState };
    }
    const taskState = reservation.state;
    const attempt = reservation.attempt;
    params.persistAcceptanceDecision(params.db, {
      runId: params.run.id,
      handoffId: params.handoffId,
      ...(params.verification ? { verificationId: params.verification.verification_id } : {}),
      action: 'repair',
      safeSummaryKey: 'delivery_failed',
      attempt,
      costUsd: taskState.repair_cost_usd,
      presentationText: '',
    });
    const nowIso = new Date().toISOString();
    reopenLastPlanStepForAcceptance(params.db, params.run.id, nowIso);
    if (params.inspection) {
      setAcceptanceFeedback(params.db, params.run.id, {
        note: failureFeedbackNote({
          failureClass: params.failureClass,
          checks: params.inspection.acceptance_evidence,
          note: params.inspection.note,
        }),
        failed_checks: params.inspection.acceptance_evidence
          .filter((entry) => entry.status === 'failed')
          .map((entry) => entry.check_id),
        attempt,
        recorded_at: nowIso,
      });
    } else if (params.verification) {
      writeRunContextJsonValue(params.db, params.rootRunId, LAYER2_SEMANTIC_REPAIR_CONTEXT_KEY, {
        triggered: true,
        verification_id: params.verification.verification_id,
        verdict: params.verification.verdict,
        attempt,
        recorded_at: nowIso,
      });
      setAcceptanceFeedback(params.db, params.run.id, {
        note: failureFeedbackNote({
          failureClass: params.failureClass,
          verification: params.verification,
        }),
        failed_checks: ['verifier.semantic_review'],
        attempt,
        recorded_at: nowIso,
      });
    }
    params.store.saveRoundCheckpoint(params.run.id, {
      currentRound: (params.store.requireRun(params.run.id).current_round ?? 0) + 1,
      checkpointState: {
        acceptance_repair: true,
        attempt,
        idempotency_key: reservation.key,
        ...(params.inspection ? { note: params.inspection.note } : {}),
        ...(params.verification ? { verifier: params.verification.verdict } : {}),
      },
      nextStep: 'reopen',
    });
    withImmediateTx(params.db, () => {
      appendEventLog(params.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: params.run.id,
        payload: {
          run_id: params.run.id,
          phase: 'acceptance_repair',
          attempt,
          idempotency_key: reservation.key,
          ...(params.inspection ? { note: params.inspection.note } : {}),
        },
        createdAt: nowIso,
      });
    });
    const remaining = normalizeRepairCostGuardRemainingUsd(reservation.remainingBudgetUsd);
    const guard = setRepairCostGuard(params.db, params.rootRunId, params.run.id, remaining);
    params.onProgress?.({ state: 'working', reason: 'repair_retry' });
    let repairRes: WorkerRunResult;
    try {
      repairRes = await params.executeAttempt({ idempotencyKey: reservation.key });
    } catch (err) {
      repairRes = {
        status: 'failed',
        summary: '',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_INTERNAL',
        errorMessage: err instanceof Error ? err.message : 'worker execution failed',
      };
    } finally {
      const costAfter = getGuardedRepairCostUsd(params.db, params.rootRunId, guard);
      clearRepairCostGuard(params.db, params.rootRunId);
      const costDelta = Math.max(0, costAfter - guard.baseline_run_cost_usd);
      settleRepairCost(params.db, params.rootRunId, costDelta);
    }
    const latestState =
      (params.db
        .prepare('SELECT * FROM task_acceptance_state WHERE root_run_id = ?')
        .get(params.rootRunId) as unknown as TaskAcceptanceStateRow | undefined) ?? taskState;
    return { reserved: true, repairRes, taskState: latestState };
  });
}

export function repairKeysSummary(taskState: TaskAcceptanceStateRow): string[] {
  return parseIdempotencyKeys(taskState.idempotency_keys_json);
}
