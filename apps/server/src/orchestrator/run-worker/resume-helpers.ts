import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getBriefRevisionStatus } from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import type { WorkerDeliverable } from '../../worker/index.js';

export function finalSummaryForCommit(text: string | null | undefined): string | undefined {
  const projected = projectModelText(text ?? '').trim();
  return projected ? projected.slice(0, 1000) : undefined;
}

/**
 * A pipeline human gate (declared checkpoint or delivery confirmation) suspends acceptance after
 * the worker already finished successfully. When the user approves it without comments/changes,
 * replaying the completed finish state is sufficient; re-invoking the worker model would only
 * re-read or needlessly re-edit confirmed deliverables and duplicate evaluator work.
 */
export function hasPendingWorkerInput(db: DatabaseSync, runId: string): boolean {
  // A replay may only reuse the old finish deliverables when no newer instruction or brief
  // revision arrived while waiting. Steers and brief updates are durable inputs the worker model
  // must still consume, so any pending change forces a real run.
  if (getBriefRevisionStatus(db, runId).pending) return true;
  const pendingSteer = db
    .prepare(
      `SELECT 1 AS present FROM router_signals
       WHERE run_id = ? AND signal_type = 'worker.steer' AND status = 'pending'
       LIMIT 1`,
    )
    .get(runId) as { present?: number } | undefined;
  return Boolean(pendingSteer);
}

export function lastWorkerLifecycleCompleted(db: DatabaseSync, runId: string): boolean {
  const lastLifecycle = db
    .prepare(
      `SELECT capability, status FROM run_steps
       WHERE run_id = ? AND capability IN ('worker.start', 'worker.complete')
       ORDER BY step_index DESC, rowid DESC LIMIT 1`,
    )
    .get(runId) as { capability?: string; status?: string } | undefined;
  return lastLifecycle?.capability === 'worker.complete' && lastLifecycle.status === 'succeeded';
}

export function shouldSkipWorkerModelOnApprovedCheckpointResume(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly resumedCheckpoints: readonly {
    readonly status: 'approved' | 'changes_requested';
    readonly decision_comment: string | null;
  }[];
}): boolean {
  const { resumedCheckpoints } = params;
  if (resumedCheckpoints.length === 0) return false;
  const allCleanApprovals = resumedCheckpoints.every(
    (checkpoint) =>
      checkpoint.status === 'approved' &&
      (checkpoint.decision_comment === null || checkpoint.decision_comment.trim().length === 0),
  );
  if (!allCleanApprovals) return false;
  if (hasPendingWorkerInput(params.db, params.runId)) return false;
  return lastWorkerLifecycleCompleted(params.db, params.runId);
}

/**
 * Budget-checkpoint resume replays the preserved finish deliverables and re-runs only the
 * acceptance pipeline under the raised budget. Any pending steer, brief revision, human gate
 * decision or incomplete worker lifecycle forces a real worker run instead of a stale replay.
 */
export function shouldSkipWorkerModelOnBudgetCheckpointResume(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly resumedCheckpoints: readonly {
    readonly status: 'approved' | 'changes_requested';
    readonly decision_comment: string | null;
  }[];
}): boolean {
  if (params.resumedCheckpoints.length > 0) return false;
  if (hasPendingWorkerInput(params.db, params.runId)) return false;
  return lastWorkerLifecycleCompleted(params.db, params.runId);
}

export function loadReplayDeliverables(
  db: DatabaseSync,
  runId: string,
  key: string,
): readonly WorkerDeliverable[] | null {
  const row = db
    .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
    .get(runId, key) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.every((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const record = item as Record<string, unknown>;
      return (
        typeof record['path'] === 'string' &&
        typeof record['title'] === 'string' &&
        typeof record['artifactKind'] === 'string' &&
        typeof record['mimeType'] === 'string' &&
        typeof record['bytes'] === 'number'
      );
    });
    return valid ? (parsed as WorkerDeliverable[]) : null;
  } catch {
    return null;
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function getRunSpentUsd(db: DatabaseSync, runId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_usage WHERE run_id = ?')
    .get(runId) as { spent: number };
  return row.spent;
}
