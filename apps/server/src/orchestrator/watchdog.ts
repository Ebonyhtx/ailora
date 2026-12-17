import type { DatabaseSync } from 'node:sqlite';
import { MAX_INCIDENT_REOPENS } from '@ailora/protocol';
import { projectModelText } from '../llm/index.js';
import type { RunStore } from './checkpointer.js';

export type WatchdogReason =
  | 'lease_expired'
  | 'cost_budget_exceeded'
  | 'timeout_exceeded'
  | 'max_rounds_exceeded'
  | 'loop_detected'
  | 'reopen_limit_exceeded';

const MAX_CONSECUTIVE_DUPLICATE_STEPS = 3;

export interface WatchdogFinding {
  readonly runId: string;
  readonly reason: WatchdogReason;
  readonly recommendedStatus: 'failed' | 'escalated';
  readonly detail: string;
}

/**
 * Strictly READ-ONLY deterministic Watchdog (`AGENTS.md` Section 2.2):
 * inspects SQLite `runs`, `run_steps`, `run_checkpoints`, and `model_usage` without ever
 * mutating prompts or contacting users directly. Loop/reopen detection lives here so the
 * orchestrator owns active-run enforcement; WATCH only records read-only findings.
 */
export function inspectActiveRunsReadOnly(
  db: DatabaseSync,
  nowMs = Date.now(),
): readonly WatchdogFinding[] {
  const activeRuns = db
    .prepare(
      `SELECT id, status, current_round, max_rounds, max_cost_usd, timeout_ms, lease_expires_at, created_at
       FROM runs
       WHERE status IN ('running', 'queued', 'awaiting_approval', 'awaiting_user')`,
    )
    .all() as Array<{
    id: string;
    status: string;
    current_round: number;
    max_rounds: number;
    max_cost_usd: number;
    timeout_ms: number;
    lease_expires_at: string | null;
    created_at: string;
  }>;

  const costStmt = db.prepare(
    'SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_usage WHERE run_id = ?',
  );
  const stepsStmt = db.prepare(
    `SELECT name, capability, error_code
     FROM run_steps
     WHERE run_id = ?
     ORDER BY step_index DESC LIMIT 8`,
  );
  const reopenCountStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM run_checkpoints
     WHERE run_id = ? AND next_step = 'reopen'`,
  );

  const findings: WatchdogFinding[] = [];

  for (const run of activeRuns) {
    // D2: awaiting_user is a non-expiring human checkpoint wait; include it in the active
    // observation list but never flag it as stalled/timeout/failed.
    if (run.status === 'awaiting_user') continue;
    const costRow = costStmt.get(run.id) as { spent: number };
    if (costRow.spent > run.max_cost_usd) {
      findings.push({
        runId: run.id,
        reason: 'cost_budget_exceeded',
        recommendedStatus: 'escalated',
        detail: `Spent $${costRow.spent.toFixed(4)} > limit $${run.max_cost_usd.toFixed(4)}`,
      });
      continue;
    }

    const createdMs = Date.parse(run.created_at);
    if (Number.isFinite(createdMs) && nowMs - createdMs > run.timeout_ms) {
      findings.push({
        runId: run.id,
        reason: 'timeout_exceeded',
        recommendedStatus: 'failed',
        detail: `Elapsed ${nowMs - createdMs}ms > timeout ${run.timeout_ms}ms`,
      });
      continue;
    }

    if (run.current_round > run.max_rounds) {
      findings.push({
        runId: run.id,
        reason: 'max_rounds_exceeded',
        recommendedStatus: 'escalated',
        detail: `Round ${run.current_round} > max ${run.max_rounds}`,
      });
      continue;
    }

    if (run.status === 'running' && run.lease_expires_at !== null) {
      const leaseMs = Date.parse(run.lease_expires_at);
      if (Number.isFinite(leaseMs) && nowMs > leaseMs) {
        findings.push({
          runId: run.id,
          reason: 'lease_expired',
          recommendedStatus: 'failed',
          detail: `Worker lease expired at ${run.lease_expires_at}`,
        });
        continue;
      }
    }

    const recentSteps = stepsStmt.all(run.id) as Array<{
      name: string;
      capability: string;
      error_code: string | null;
    }>;
    if (recentSteps.length >= MAX_CONSECUTIVE_DUPLICATE_STEPS) {
      const signatures = recentSteps.map((step) =>
        step.error_code
          ? `hash:${step.error_code}`
          : `${step.capability}:${projectModelText(step.name)}`,
      );
      const lead = signatures[0]!;
      let streak = 1;
      for (let i = 1; i < signatures.length; i += 1) {
        if (signatures[i] === lead) streak += 1;
        else break;
      }
      if (streak >= MAX_CONSECUTIVE_DUPLICATE_STEPS) {
        findings.push({
          runId: run.id,
          reason: 'loop_detected',
          recommendedStatus: 'escalated',
          detail: `Step "${lead}" repeated ${streak} consecutive times`,
        });
      }
    }

    const reopens = (reopenCountStmt.get(run.id) as { cnt: number }).cnt;
    if (reopens >= MAX_INCIDENT_REOPENS) {
      findings.push({
        runId: run.id,
        reason: 'reopen_limit_exceeded',
        recommendedStatus: 'escalated',
        detail: `Run reopens ${reopens} >= max_reopens ${MAX_INCIDENT_REOPENS}`,
      });
    }
  }

  return findings;
}

/**
 * Applies Watchdog findings explicitly via `RunStore` transitions.
 */
export function enforceWatchdogFindings(
  store: RunStore,
  findings: readonly WatchdogFinding[],
  nowIso = new Date().toISOString(),
): number {
  let transitioned = 0;
  for (const finding of findings) {
    const current = store.getRunById(finding.runId);
    if (
      !current ||
      current.status === 'awaiting_user' ||
      current.status === 'completed' ||
      current.status === 'cancelled' ||
      current.status === 'escalated'
    ) {
      continue;
    }
    if (finding.recommendedStatus === 'failed' && current.status === 'awaiting_approval') {
      // awaiting_approval transitions to cancelled/escalated via ApprovalGate expiry, not 'failed'.
      store.transitionRun(finding.runId, 'escalated', {
        reason: `watchdog:${finding.reason}`,
        nowIso,
      });
    } else {
      store.transitionRun(finding.runId, finding.recommendedStatus, {
        reason: `watchdog:${finding.reason}`,
        nowIso,
      });
    }
    transitioned += 1;
  }
  return transitioned;
}
