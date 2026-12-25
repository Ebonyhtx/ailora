import type { DatabaseSync } from 'node:sqlite';
import {
  WORKER_FAILURE_RETRY_MAX,
  EvaluatorBudgetStateSchema,
  type AcceptanceAction,
  type AcceptanceSafeSummaryKey,
  type FailureClass,
} from '@ailora/protocol';
import { withImmediateTx, withImmediateTxIfNeeded } from '../../db/index.js';
import type { WorkerRunResult } from '../../worker/index.js';
import type { RunRow, RunStore } from '../checkpointer.js';

export interface TaskAcceptanceStateRow {
  readonly root_run_id: string;
  readonly repair_attempts: number;
  readonly repair_cost_usd: number;
  readonly worker_failure_retries: number;
  readonly idempotency_keys_json: string;
  readonly paused_reason: string | null;
  readonly last_failure_class: string | null;
  readonly updated_at: string;
  readonly infra_retries: number;
  readonly defect_repair_attempts: number;
  readonly human_changes_requested_count: number;
  readonly evaluator_budget_json: string;
}

export function parseIdempotencyKeys(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function getOrCreateTaskState(db: DatabaseSync, rootRunId: string): TaskAcceptanceStateRow {
  const existing = db
    .prepare('SELECT * FROM task_acceptance_state WHERE root_run_id = ?')
    .get(rootRunId) as unknown as TaskAcceptanceStateRow | undefined;
  if (existing) return existing;
  const nowIso = new Date().toISOString();
  withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO task_acceptance_state (root_run_id, updated_at)
       VALUES (?, ?)`,
    ).run(rootRunId, nowIso);
  });
  return db
    .prepare('SELECT * FROM task_acceptance_state WHERE root_run_id = ?')
    .get(rootRunId) as unknown as TaskAcceptanceStateRow;
}

const taskRepairQueues = new Map<string, Promise<unknown>>();

/** Serializes repair attempts per root task so concurrent children cannot race budgets/fuses. */
export async function withTaskRepairLock<T>(rootRunId: string, fn: () => Promise<T>): Promise<T> {
  const previous = taskRepairQueues.get(rootRunId) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const chained = previous.catch(() => undefined).then(() => gate);
  taskRepairQueues.set(rootRunId, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    releaseGate();
    if (taskRepairQueues.get(rootRunId) === chained) taskRepairQueues.delete(rootRunId);
  }
}

export function getRunTreeRunIds(db: DatabaseSync, rootRunId: string): string[] {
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

export function getTaskSubtreeCostUsd(db: DatabaseSync, rootRunId: string): number {
  try {
    const row = db
      .prepare(
        `WITH RECURSIVE task_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN task_tree t ON r.parent_run_id = t.id
         ),
         cost_runs(id) AS (
           SELECT id FROM task_tree
           UNION
           SELECT rc.run_id
           FROM run_context rc
           JOIN runs r ON r.id = rc.run_id
           WHERE rc.key = 'task_meta'
             AND r.agent_role = 'verifier'
             AND json_valid(rc.value_json)
             AND (
               json_extract(rc.value_json, '$.evaluator_task_root_run_id') = ?
               OR json_extract(rc.value_json, '$.subject_run_id') IN (SELECT id FROM task_tree)
             )
         )
         SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
         WHERE run_id IN (SELECT id FROM cost_runs)`,
      )
      .get(rootRunId, rootRunId) as { cost: number } | undefined;
    const cost = Number(row?.cost ?? 0);
    return Number.isFinite(cost) ? cost : Number.POSITIVE_INFINITY;
  } catch {
    // Budget accounting failures must fail closed rather than granting free spend.
    return Number.POSITIVE_INFINITY;
  }
}

/** Remaining task budget under the recursive-subtree hard gate (Infinity when uncapped). */
export function getTaskRemainingCostUsd(
  db: DatabaseSync,
  store: RunStore,
  rootRunId: string,
  run: RunRow,
): number {
  const rootRun = store.getRunById(rootRunId);
  const maxCost = Number(rootRun?.max_cost_usd ?? run.max_cost_usd ?? 0);
  if (!(maxCost > 0)) return Number.POSITIVE_INFINITY;
  const subtree = getTaskSubtreeCostUsd(db, rootRunId);
  if (!Number.isFinite(subtree)) return 0;
  return Math.max(0, maxCost - subtree);
}

export interface DefectRepairReservation {
  readonly state: TaskAcceptanceStateRow;
  readonly key: string;
  readonly attempt: number;
  readonly remainingBudgetUsd: number;
}

/**
 * Atomically reserves one defect repair attempt + idempotency key under BEGIN IMMEDIATE.
 * There is no fixed attempt/USD retry cap; the only automatic cap is the task recursive
 * subtree hard gate (`SUM(model_usage.cost_usd) <= run.max_cost_usd`) and fuse constraints.
 */
export function reserveDefectRepair(params: {
  readonly db: DatabaseSync;
  readonly rootRunId: string;
  readonly runId: string;
  readonly failureClass: FailureClass;
  readonly remainingBudgetUsd: number;
}): DefectRepairReservation | null {
  let reserved: DefectRepairReservation | null = null;
  const nowIso = new Date().toISOString();
  withImmediateTx(params.db, () => {
    params.db
      .prepare(
        `INSERT OR IGNORE INTO task_acceptance_state (root_run_id, updated_at)
         VALUES (?, ?)`,
      )
      .run(params.rootRunId, nowIso);
    const current = params.db
      .prepare('SELECT * FROM task_acceptance_state WHERE root_run_id = ?')
      .get(params.rootRunId) as unknown as TaskAcceptanceStateRow;
    if (params.remainingBudgetUsd <= 1e-9) return;
    const attempt = current.defect_repair_attempts + 1;
    const key = `repair:${params.rootRunId}:${params.runId}:${attempt}:${params.failureClass}`;
    const keys = parseIdempotencyKeys(current.idempotency_keys_json);
    keys.push(key);
    const keysJson = JSON.stringify(keys.slice(-64));
    params.db
      .prepare(
        `UPDATE task_acceptance_state
         SET defect_repair_attempts = ?, idempotency_keys_json = ?,
             last_failure_class = ?, updated_at = ?
         WHERE root_run_id = ?`,
      )
      .run(attempt, keysJson, params.failureClass, nowIso, params.rootRunId);
    reserved = {
      state: {
        ...current,
        defect_repair_attempts: attempt,
        idempotency_keys_json: keysJson,
        last_failure_class: params.failureClass,
        updated_at: nowIso,
      },
      key,
      attempt,
      remainingBudgetUsd: params.remainingBudgetUsd,
    };
  });
  return reserved;
}

/** Settles actual/charged retry cost after a reserved attempt; never increments attempts twice. */
export function settleRepairCost(
  db: DatabaseSync,
  rootRunId: string,
  costDelta: number,
): TaskAcceptanceStateRow {
  const current = getOrCreateTaskState(db, rootRunId);
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE task_acceptance_state
       SET repair_cost_usd = ?, updated_at = ?
       WHERE root_run_id = ?`,
    ).run(Math.max(0, current.repair_cost_usd) + Math.max(0, costDelta), nowIso, rootRunId);
  });
  return getOrCreateTaskState(db, rootRunId);
}

export interface InfraRetryReservation {
  readonly state: TaskAcceptanceStateRow;
  readonly key: string;
  readonly attempt: number;
}

/**
 * Reserves the single silent worker/infra failure retry under BEGIN IMMEDIATE. It is separate
 * from defect repair accounting and bounded by WORKER_FAILURE_RETRY_MAX.
 */
export function reserveInfraRetry(
  db: DatabaseSync,
  rootRunId: string,
  runId: string,
  failureClass: FailureClass,
): InfraRetryReservation | null {
  let reserved: InfraRetryReservation | null = null;
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO task_acceptance_state (root_run_id, updated_at)
       VALUES (?, ?)`,
    ).run(rootRunId, nowIso);
    const current = db
      .prepare('SELECT * FROM task_acceptance_state WHERE root_run_id = ?')
      .get(rootRunId) as unknown as TaskAcceptanceStateRow;
    if (current.infra_retries >= WORKER_FAILURE_RETRY_MAX) return;
    const attempt = current.infra_retries + 1;
    const key = `worker-retry:${rootRunId}:${runId}:${attempt}:${failureClass}`;
    const keys = parseIdempotencyKeys(current.idempotency_keys_json);
    keys.push(key);
    const keysJson = JSON.stringify(keys.slice(-64));
    db.prepare(
      `UPDATE task_acceptance_state
       SET infra_retries = ?, idempotency_keys_json = ?, last_failure_class = ?, updated_at = ?
       WHERE root_run_id = ?`,
    ).run(attempt, keysJson, failureClass, nowIso, rootRunId);
    reserved = {
      state: {
        ...current,
        infra_retries: attempt,
        idempotency_keys_json: keysJson,
        last_failure_class: failureClass,
        updated_at: nowIso,
      },
      key,
      attempt,
    };
  });
  return reserved;
}

/** Human-requested changes are counted separately and never consume automatic budgets. */
export function incrementHumanChangesRequested(
  db: DatabaseSync,
  rootRunId: string,
): TaskAcceptanceStateRow {
  const current = getOrCreateTaskState(db, rootRunId);
  const nowIso = new Date().toISOString();
  withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `UPDATE task_acceptance_state
       SET human_changes_requested_count = human_changes_requested_count + 1,
           last_failure_class = 'human_changes_requested', updated_at = ?
       WHERE root_run_id = ?`,
    ).run(nowIso, rootRunId);
  });
  return {
    ...current,
    human_changes_requested_count: current.human_changes_requested_count + 1,
    last_failure_class: 'human_changes_requested',
    updated_at: nowIso,
  };
}

export function setTaskPausedReason(
  db: DatabaseSync,
  rootRunId: string,
  reason: string | null,
  failureClass?: FailureClass | undefined,
): void {
  getOrCreateTaskState(db, rootRunId);
  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE task_acceptance_state
       SET paused_reason = ?, last_failure_class = COALESCE(?, last_failure_class), updated_at = ?
       WHERE root_run_id = ?`,
    ).run(reason, failureClass ?? null, new Date().toISOString(), rootRunId);
  });
}

export function getTaskPausedReason(db: DatabaseSync, rootRunId: string): string | null {
  try {
    const row = db
      .prepare('SELECT paused_reason FROM task_acceptance_state WHERE root_run_id = ?')
      .get(rootRunId) as { paused_reason: string | null } | undefined;
    return row?.paused_reason ?? null;
  } catch {
    return null;
  }
}

export function isBillingFailure(res: WorkerRunResult): boolean {
  const hay = `${res.errorCode ?? ''} ${res.errorMessage ?? ''} ${res.summary ?? ''}`;
  return /insufficient[_\s]?(?:balance|funds|credits?)|billing|out of credits?|credit balance|quota|余额不足|账户余额|余额用尽|欠费|请充值/i.test(
    hay,
  );
}

export function classifyWorkerFailure(res: WorkerRunResult): FailureClass {
  if (res.interruption?.awaiting === 'approval') return 'approval_required';
  if (res.errorCode === 'ERR_APPROVAL_REQUIRED') return 'approval_required';
  if (isBillingFailure(res)) return 'billing_quota';
  if (
    res.errorCode === 'ERR_NEEDS_USER_DECISION' ||
    res.errorCode === 'ERR_CLARIFICATION_REQUIRED'
  ) {
    return 'needs_user_decision';
  }
  if (
    res.errorCode === 'ERR_EVALUATOR_HARD_BUDGET' ||
    res.errorCode === 'ERR_EVALUATOR_BUDGET_CHECKPOINT'
  ) {
    return res.errorCode === 'ERR_EVALUATOR_BUDGET_CHECKPOINT'
      ? 'budget_checkpoint'
      : 'env_unavailable';
  }
  if (res.errorCode === 'ERR_EVALUATOR_FUSE_TRIGGERED') return 'oscillation_detected';
  if (
    res.errorCode === 'ERR_EVALUATOR_MODEL_UNAVAILABLE' ||
    res.errorCode === 'ERR_EVALUATOR_UNAVAILABLE' ||
    res.errorCode === 'ERR_EVALUATOR_NO_VERDICT' ||
    res.errorCode === 'ERR_CHECK_UNAVAILABLE' ||
    res.errorCode === 'ERR_SANDBOX_UNAVAILABLE' ||
    res.errorCode === 'ERR_BROWSER_UNAVAILABLE' ||
    res.errorCode === 'ERR_WORKER_CAPABILITY_BLOCKED'
  ) {
    return 'env_unavailable';
  }
  if (res.errorCode === 'ERR_RUN_TIMEOUT' || res.errorCode === 'ERR_LLM_TIMEOUT') {
    return 'transient_provider';
  }
  return 'worker_failed';
}

export function mapFailureToSafeKey(failureClass: FailureClass): AcceptanceSafeSummaryKey {
  switch (failureClass) {
    case 'billing_quota':
      return 'billing_pause';
    case 'verifier_unavailable':
    case 'evaluator_unavailable':
    case 'env_unavailable':
      return 'env_unavailable';
    case 'budget_checkpoint':
      return 'budget_checkpoint';
    case 'human_changes_requested':
      return 'human_changes_requested';
    case 'needs_user_decision':
      return 'needs_user_decision';
    case 'approval_required':
      return 'approval_required';
    case 'oscillation_detected':
      return 'delivery_failed';
    default:
      return 'delivery_failed';
  }
}

export function failureActionFor(failureClass: FailureClass): AcceptanceAction {
  switch (failureClass) {
    case 'billing_quota':
      return 'pause_billing';
    case 'verifier_unavailable':
    case 'evaluator_unavailable':
    case 'env_unavailable':
      return 'report_env_unavailable';
    case 'budget_checkpoint':
      return 'pause_budget';
    case 'human_changes_requested':
      return 'human_changes_requested';
    case 'needs_user_decision':
    case 'approval_required':
      return 'ask_user';
    default:
      return 'degrade';
  }
}

export function failureRetryable(failureClass: FailureClass): boolean {
  return !(
    failureClass === 'billing_quota' ||
    failureClass === 'needs_user_decision' ||
    failureClass === 'approval_required' ||
    failureClass === 'budget_checkpoint' ||
    failureClass === 'human_changes_requested' ||
    failureClass === 'oscillation_detected'
  );
}

export function failureNextActionHint(
  failureClass: FailureClass,
): 'repair' | 'retry' | 'degrade' | 'ask_user' | 'pause_for_billing' {
  switch (failureClass) {
    case 'deliverable_defect':
    case 'missing_artifact':
      return 'repair';
    case 'billing_quota':
      return 'pause_for_billing';
    case 'needs_user_decision':
    case 'approval_required':
    case 'budget_checkpoint':
      return 'ask_user';
    case 'worker_failed':
    case 'verifier_unavailable':
    case 'evaluator_unavailable':
    case 'env_unavailable':
    case 'transient_provider':
    case 'infra_error':
      return 'retry';
    default:
      return 'degrade';
  }
}

export function failureObject(params: {
  readonly failureClass: FailureClass;
  readonly internalCode?: string | undefined;
  readonly safeKey: AcceptanceSafeSummaryKey;
  readonly retryable?: boolean | undefined;
  readonly hint?: 'repair' | 'retry' | 'degrade' | 'ask_user' | 'pause_for_billing' | undefined;
}): NonNullable<import('@ailora/protocol').SubagentHandoff['failure']> {
  return {
    failure_class: params.failureClass,
    ...(params.internalCode ? { internal_code: params.internalCode.slice(0, 120) } : {}),
    user_safe_summary_key: params.safeKey,
    retryable: params.retryable ?? failureRetryable(params.failureClass),
    next_action_hint: params.hint ?? failureNextActionHint(params.failureClass),
  };
}

/**
 * Applies an explicit out-of-band user budget addition to the persisted evaluator budget
 * state. Extends only the soft envelope/checkpoint; the hard cap remains the task root run's
 * max_cost_usd (which the authenticated resume route raises and audits in the same action).
 */
export function extendEvaluatorBudgetForUser(
  db: DatabaseSync,
  rootRunId: string,
  additionalUsd: number,
  nowIso = new Date().toISOString(),
): boolean {
  if (!(additionalUsd > 0) || !Number.isFinite(additionalUsd)) return false;
  const row = db
    .prepare('SELECT evaluator_budget_json FROM task_acceptance_state WHERE root_run_id = ?')
    .get(rootRunId) as { evaluator_budget_json: string } | undefined;
  if (!row?.evaluator_budget_json || row.evaluator_budget_json === '{}') return false;
  let parsed: ReturnType<typeof EvaluatorBudgetStateSchema.safeParse>;
  try {
    parsed = EvaluatorBudgetStateSchema.safeParse(JSON.parse(row.evaluator_budget_json));
  } catch {
    return false;
  }
  if (!parsed.success) return false;
  const state = parsed.data;
  const next = {
    ...state,
    soft: {
      ...state.soft,
      calls: state.soft.calls + state.reference.calls,
      time_ms: state.soft.time_ms + state.reference.time_ms,
      cost_usd:
        state.soft.cost_usd === null || state.soft.cost_usd === undefined
          ? state.soft.cost_usd
          : state.soft.cost_usd + additionalUsd,
    },
    user_added: {
      ...state.user_added,
      cost_usd: (state.user_added?.cost_usd ?? 0) + additionalUsd,
    },
    checkpoint: {
      state: 'continued' as const,
      last_at: nowIso,
      reason: 'user_budget_added',
    },
  };
  db.prepare(
    `UPDATE task_acceptance_state SET evaluator_budget_json = ?, updated_at = ? WHERE root_run_id = ?`,
  ).run(JSON.stringify(next), nowIso, rootRunId);
  return true;
}
