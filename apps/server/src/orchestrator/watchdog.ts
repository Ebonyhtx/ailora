import type { DatabaseSync } from 'node:sqlite';
import { MAX_INCIDENT_REOPENS } from '@ailora/protocol';
import { withImmediateTxIfNeeded } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import type { RunRow, RunStore } from './checkpointer.js';

export type WatchdogReason =
  | 'lease_expired'
  | 'cost_budget_exceeded'
  | 'timeout_exceeded'
  | 'max_rounds_exceeded'
  | 'loop_detected'
  | 'reopen_limit_exceeded';

export const ACCEPTANCE_PHASE_CONTEXT_KEY = 'acceptance.phase_state.v1';
export const ACCEPTANCE_PHASE_BUDGET_MS = 180_000;

export interface AcceptancePhaseState {
  readonly phase: 'acceptance' | 'repair' | 'verifier';
  readonly started_at: string;
  readonly budget_ms: number;
  readonly verifier_run_id?: string | undefined;
}

export function setRunAcceptancePhase(
  db: DatabaseSync,
  runId: string,
  state: AcceptancePhaseState,
): void {
  try {
    withImmediateTxIfNeeded(db, () => {
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      ).run(runId, ACCEPTANCE_PHASE_CONTEXT_KEY, JSON.stringify(state), new Date().toISOString());
    });
  } catch {
    // Minimal fixtures without run_context ignore phase persistence.
  }
}

export function clearRunAcceptancePhase(db: DatabaseSync, runId: string): void {
  try {
    withImmediateTxIfNeeded(db, () => {
      db.prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?').run(
        runId,
        ACCEPTANCE_PHASE_CONTEXT_KEY,
      );
    });
  } catch {
    // best-effort cleanup
  }
}

/**
 * Repair/retry attempts restart a full worker loop with their own `timeout_ms` budget inside
 * the same Run. Keep that phase outside the original `runs.created_at + timeout_ms` window so
 * the watchdog does not kill a legitimate late acceptance repair (ADR-0086).
 */
export function setRunRepairPhase(
  db: DatabaseSync,
  runId: string,
  workerTimeoutMs: number,
  nowMs: number = Date.now(),
): void {
  const workerBudget =
    Number.isFinite(workerTimeoutMs) && workerTimeoutMs > 0
      ? workerTimeoutMs + 60_000
      : ACCEPTANCE_PHASE_BUDGET_MS;
  setRunAcceptancePhase(db, runId, {
    phase: 'repair',
    started_at: new Date(nowMs).toISOString(),
    budget_ms: Math.max(120_000, workerBudget),
  });
}

function readAcceptancePhaseReadOnly(db: DatabaseSync, runId: string): AcceptancePhaseState | null {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, ACCEPTANCE_PHASE_CONTEXT_KEY) as { value_json?: unknown } | undefined;
    if (typeof row?.value_json !== 'string') return null;
    const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
    if (
      (parsed['phase'] !== 'acceptance' &&
        parsed['phase'] !== 'repair' &&
        parsed['phase'] !== 'verifier') ||
      typeof parsed['started_at'] !== 'string' ||
      !Number.isFinite(Date.parse(parsed['started_at'])) ||
      typeof parsed['budget_ms'] !== 'number' ||
      !Number.isFinite(parsed['budget_ms']) ||
      parsed['budget_ms'] <= 0
    ) {
      return null;
    }
    return {
      phase: parsed['phase'],
      started_at: parsed['started_at'],
      budget_ms: parsed['budget_ms'],
      ...(typeof parsed['verifier_run_id'] === 'string'
        ? { verifier_run_id: parsed['verifier_run_id'] }
        : {}),
    };
  } catch {
    return null;
  }
}

export function formatWatchdogFailureSummary(title: string, reason: WatchdogReason): string {
  const safeTitle =
    projectModelText(title || '这项任务')
      .trim()
      .slice(0, 80) || '这项任务';
  switch (reason) {
    case 'timeout_exceeded':
      return `「${safeTitle}」运行时间超出上限，已经自动停下。你可以调整要求后让我重试，或换一种更轻量的方式来做。`;
    case 'cost_budget_exceeded':
      return `「${safeTitle}」已达到本次预算上限，已经自动停下。如需继续，请告诉我放宽范围或拆分步骤。`;
    case 'lease_expired':
      return `「${safeTitle}」中途失去响应，已经自动停下。你可以让我重新开始。`;
    case 'max_rounds_exceeded':
      return `「${safeTitle}」执行轮次超出上限仍未完成，已经自动停下。你可以告诉我调整重点后重试。`;
    case 'loop_detected':
      return `「${safeTitle}」连续遇到相同问题无法推进，已经自动停下。你可以补充说明后让我再试。`;
    case 'reopen_limit_exceeded':
      return `「${safeTitle}」多次修复后仍未通过检查，已经自动停下。你可以看看已有进展并告诉我如何调整。`;
  }
}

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
  const runningStartedStmt = db.prepare(
    `SELECT timestamp FROM audit_logs
     WHERE target_ref = ? AND action = 'run.status.running'
     ORDER BY rowid DESC LIMIT 1`,
  );
  const stepsStmt = db.prepare(
    `SELECT name, capability, status, error_code, detail_md
     FROM run_steps
     WHERE run_id = ?
     ORDER BY step_index DESC LIMIT 8`,
  );
  const reopenCountStmt = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM run_checkpoints WHERE run_id = ? AND next_step = 'reopen')
         AS checkpoint_reopens,
       (SELECT COALESCE(MAX(reopen_count), 0) FROM run_incidents WHERE run_id = ?)
         AS incident_reopens`,
  );

  const findings: WatchdogFinding[] = [];

  for (const run of activeRuns) {
    // D2: awaiting_user is a non-expiring human checkpoint wait; include it in the active
    // observation list but never flag it as stalled/timeout/failed.
    if (run.status === 'awaiting_user') continue;
    const costRow = costStmt.get(run.id) as { spent: number };
    if (run.max_cost_usd > 0 && costRow.spent > run.max_cost_usd) {
      findings.push({
        runId: run.id,
        reason: 'cost_budget_exceeded',
        recommendedStatus: 'escalated',
        detail: `Spent $${costRow.spent.toFixed(4)} > limit $${run.max_cost_usd.toFixed(4)}`,
      });
      continue;
    }

    // Approvals have their own expiry/reissue lifecycle (`awaiting_approval`), and `queued` runs
    // have not started executing yet; monitor execution timeout strictly once the run is `running`.
    if (run.status === 'running') {
      const acceptancePhase = readAcceptancePhaseReadOnly(db, run.id);
      if (acceptancePhase) {
        const phaseStartedMs = Date.parse(acceptancePhase.started_at);
        // ADR-0086: while a finished worker run is legitimately executing the acceptance /
        // clean-room verifier phase, separate the verifier phase budget from the worker's
        // `created_at + timeout_ms` so watchdog never preempts an active verifier mid-check.
        const verifierActive = acceptancePhase.verifier_run_id
          ? Boolean(
              db
                .prepare(
                  "SELECT 1 FROM runs WHERE id = ? AND status IN ('running', 'queued') LIMIT 1",
                )
                .get(acceptancePhase.verifier_run_id),
            )
          : false;
        if (
          Number.isFinite(phaseStartedMs) &&
          nowMs - phaseStartedMs > acceptancePhase.budget_ms &&
          !verifierActive
        ) {
          findings.push({
            runId: run.id,
            reason: 'timeout_exceeded',
            recommendedStatus: 'failed',
            detail: `Acceptance phase (${acceptancePhase.phase}) elapsed ${nowMs - phaseStartedMs}ms > budget ${acceptancePhase.budget_ms}ms`,
          });
          continue;
        }
      } else {
        const createdMs = Date.parse(run.created_at);
        let executionStartMs = createdMs;
        try {
          const startRow = runningStartedStmt.get(run.id) as { timestamp?: unknown } | undefined;
          if (typeof startRow?.timestamp === 'string') {
            const parsedStart = Date.parse(startRow.timestamp);
            if (
              Number.isFinite(parsedStart) &&
              (!Number.isFinite(createdMs) || parsedStart >= createdMs) &&
              parsedStart <= nowMs
            ) {
              executionStartMs = parsedStart;
            }
          }
        } catch {
          // Minimal fixtures without audit_logs fall back to created_at.
        }
        if (Number.isFinite(executionStartMs) && nowMs - executionStartMs > run.timeout_ms) {
          findings.push({
            runId: run.id,
            reason: 'timeout_exceeded',
            recommendedStatus: 'failed',
            detail: `Elapsed ${nowMs - executionStartMs}ms > timeout ${run.timeout_ms}ms`,
          });
          continue;
        }
      }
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
      status: string;
      error_code: string | null;
      detail_md: string | null;
    }>;
    if (recentSteps.length >= MAX_CONSECUTIVE_DUPLICATE_STEPS) {
      // Only repeated *failed* steps count as a loop. Successful repeated calls (e.g. several
      // MCP/browser actions or edits in one session) are legitimate work and are bounded by
      // max_rounds/cost budgets instead of being escalated as a loop. Include the failure
      // detail so a worker correcting different patch mismatches under one generic error code
      // is not mistaken for a loop while an identical failing operation still is.
      const signatures = recentSteps.map((step) =>
        step.status === 'failed'
          ? `${step.capability}:${projectModelText(step.name)}:${step.error_code ?? 'failed'}:${projectModelText(step.detail_md ?? '')}`
          : null,
      );
      const lead = signatures[0];
      if (lead) {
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
            detail: `Failed step "${lead}" repeated ${streak} consecutive times`,
          });
        }
      }
    }

    const reopenRow = reopenCountStmt.get(run.id, run.id) as {
      checkpoint_reopens: number;
      incident_reopens: number;
    };
    const reopens = Math.max(reopenRow.checkpoint_reopens, reopenRow.incident_reopens);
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

export interface WatchdogEnforceOptions {
  readonly onRunTransitioned?:
    | ((info: {
        readonly run: RunRow;
        readonly finding: WatchdogFinding;
        readonly toStatus: 'failed' | 'escalated';
        readonly failureSummary: string;
        readonly nowIso: string;
      }) => void)
    | undefined;
}

/**
 * Applies Watchdog findings explicitly via `RunStore` transitions, overwrites stale worker
 * summaries with honest failure summaries, clears acceptance phase locks, and notifies the
 * orchestrator composition hook so root runs produce user-visible failure explanations
 * (ADR-0086).
 */
export function enforceWatchdogFindings(
  store: RunStore,
  findings: readonly WatchdogFinding[],
  nowIso = new Date().toISOString(),
  options?: WatchdogEnforceOptions,
): number {
  let transitioned = 0;
  for (const finding of findings) {
    const current = store.getRunById(finding.runId);
    if (
      !current ||
      current.status === 'awaiting_user' ||
      current.status === 'completed' ||
      current.status === 'failed' ||
      current.status === 'cancelled' ||
      current.status === 'escalated'
    ) {
      continue;
    }
    const toStatus: 'failed' | 'escalated' =
      finding.recommendedStatus === 'failed' && current.status === 'awaiting_approval'
        ? 'escalated'
        : finding.recommendedStatus;
    store.transitionRun(finding.runId, toStatus, {
      reason: `watchdog:${finding.reason}`,
      nowIso,
      acceptanceStatus: 'failed',
    });
    const failureSummary = formatWatchdogFailureSummary(current.title, finding.reason);
    const db = store.getDatabase();
    withImmediateTxIfNeeded(db, () => {
      db.prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?').run(
        failureSummary,
        nowIso,
        finding.runId,
      );
      db.prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?').run(
        finding.runId,
        ACCEPTANCE_PHASE_CONTEXT_KEY,
      );
    });
    const updatedRun = store.getRunById(finding.runId) ?? {
      ...current,
      status: toStatus,
      summary_md: failureSummary,
    };
    options?.onRunTransitioned?.({
      run: updatedRun,
      finding,
      toStatus,
      failureSummary,
      nowIso,
    });
    transitioned += 1;
  }
  return transitioned;
}
