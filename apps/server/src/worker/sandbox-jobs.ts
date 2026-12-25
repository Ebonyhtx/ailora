import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import type { SandboxBrokerClient } from '../capabilities/sandbox-client.js';
import { withImmediateTx } from '../db/index.js';

export interface TerminateRunSandboxJobsResult {
  readonly killed: number;
  readonly reconciled: number;
  readonly failed: number;
  readonly remaining: number;
}

export function isSandboxJobNotFoundError(error: unknown): boolean {
  if (error instanceof AiloraError) return error.code === 'ERR_NOT_FOUND';
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { readonly code?: unknown }).code === 'ERR_NOT_FOUND'
  );
}

/**
 * Broker-confirmed absence (restart/expiry) is terminal: the broker no longer tracks or can
 * kill the job, so leaving the durable row active would block seeding/latches forever.
 */
export function reconcileMissingSandboxJob(db: DatabaseSync, runId: string, jobId: string): void {
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE sandbox_jobs
       SET status = 'exited', ended_at = COALESCE(ended_at, ?), last_polled_at = ?
       WHERE id = ? AND run_id = ? AND status IN ('starting', 'running')`,
    ).run(nowIso, nowIso, jobId, runId);
  });
}

/**
 * Quiesces active persistent sandbox jobs owned by a run before the run's workspace is
 * copied into a retry/iteration workspace or before a skill scope narrows. Broker termination
 * is attempted for every active row; rows whose broker kill fails stay active in SQLite so
 * seeding/cleanup callers can fail closed until they are proven stopped.
 */
export async function terminateActiveSandboxJobsForRun(input: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly sandboxClient?: SandboxBrokerClient | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<TerminateRunSandboxJobsResult> {
  const rows = input.db
    .prepare(
      `SELECT id, broker_job_id, approval_id
       FROM sandbox_jobs
       WHERE run_id = ? AND status IN ('starting', 'running')`,
    )
    .all(input.runId) as Array<{
    id: string;
    broker_job_id: string;
    approval_id: string;
  }>;
  if (rows.length === 0) return { killed: 0, reconciled: 0, failed: 0, remaining: 0 };
  if (!input.sandboxClient) {
    return { killed: 0, reconciled: 0, failed: rows.length, remaining: rows.length };
  }
  let killed = 0;
  let reconciled = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const res = await input.sandboxClient.killPersistentJob(
        {
          job_id: row.broker_job_id,
          run_id: input.runId,
          use_case: 'worker_shell_job',
          approval_id: row.approval_id,
        },
        input.signal,
      );
      const nowIso = new Date().toISOString();
      withImmediateTx(input.db, () => {
        input.db
          .prepare(
            `UPDATE sandbox_jobs
             SET status = ?, ended_at = COALESCE(ended_at, ?), last_polled_at = ?
             WHERE id = ?`,
          )
          .run(res.status, nowIso, nowIso, row.id);
      });
      killed += 1;
    } catch (error) {
      if (isSandboxJobNotFoundError(error)) {
        reconcileMissingSandboxJob(input.db, input.runId, row.id);
        reconciled += 1;
      } else {
        failed += 1;
      }
    }
  }
  return { killed, reconciled, failed, remaining: failed };
}

export function hasActiveSandboxJobsForRun(db: DatabaseSync, runId: string): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 AS active FROM sandbox_jobs
         WHERE run_id = ? AND status IN ('starting', 'running') LIMIT 1`,
      )
      .get(runId) as { active: number } | undefined;
    return Boolean(row);
  } catch {
    // Minimal migration fixtures without sandbox_jobs cannot have live sandbox jobs.
    return false;
  }
}
