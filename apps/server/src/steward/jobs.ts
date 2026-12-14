import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

export interface StewardJobOptions {
  readonly jobType: string;
  readonly dryRun?: boolean | undefined;
  readonly leaseOwner?: string | undefined;
  readonly leaseMs?: number | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface StewardJobResult<T> {
  readonly executed: boolean;
  readonly skippedReason?: 'lease_held' | 'idempotent_replay';
  readonly result?: T | undefined;
}

/**
 * Runs one bounded Steward job with a lease, idempotency key, dry-run flag and audit row.
 * Prevents overlapping maintenance jobs on the same data directory and replays completed
 * idempotent jobs without doing work twice.
 */
export async function withStewardJob<T>(
  db: DatabaseSync,
  options: StewardJobOptions,
  task: () => T | Promise<T>,
): Promise<StewardJobResult<T>> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseOwner = options.leaseOwner ?? `steward-${randomUUID().slice(0, 8)}`;
  const leaseMs = options.leaseMs ?? 10 * 60 * 1000;
  const dryRun = options.dryRun === true;

  if (options.idempotencyKey) {
    const prior = db
      .prepare(
        "SELECT summary_json FROM steward_jobs WHERE idempotency_key = ? AND status = 'completed'",
      )
      .get(options.idempotencyKey) as { summary_json: string } | undefined;
    if (prior) {
      try {
        return {
          executed: false,
          skippedReason: 'idempotent_replay',
          result: JSON.parse(prior.summary_json) as T,
        };
      } catch {
        return { executed: false, skippedReason: 'idempotent_replay' };
      }
    }
  }

  const active = db
    .prepare(
      `SELECT id FROM steward_jobs
       WHERE job_type = ? AND status = 'running' AND lease_expires_at > ? LIMIT 1`,
    )
    .get(options.jobType, nowIso) as { id: string } | undefined;
  if (active) {
    return { executed: false, skippedReason: 'lease_held' };
  }

  const jobId = `job_${randomUUID()}`;
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO steward_jobs (
         id, job_type, status, dry_run, lease_owner, lease_expires_at,
         idempotency_key, summary_json, started_at
       ) VALUES (?, ?, 'running', ?, ?, ?, ?, '{}', ?)`,
    ).run(
      jobId,
      options.jobType,
      dryRun ? 1 : 0,
      leaseOwner,
      leaseExpiresAt,
      options.idempotencyKey ?? null,
      nowIso,
    );
  });

  try {
    const result = await task();
    const finishedIso = new Date().toISOString();
    withImmediateTx(db, () => {
      db.prepare(
        `UPDATE steward_jobs
         SET status = 'completed', summary_json = ?, finished_at = ? WHERE id = ?`,
      ).run(JSON.stringify(result ?? {}), finishedIso, jobId);
      appendAuditLog(db, {
        actor: 'system:steward',
        plane: 'steward',
        action: `steward.job.${options.jobType}`,
        targetRef: jobId,
        metadata: { dry_run: dryRun, job_type: options.jobType },
        timestamp: finishedIso,
      });
    });
    return { executed: true, result };
  } catch (err) {
    const finishedIso = new Date().toISOString();
    withImmediateTx(db, () => {
      db.prepare(
        `UPDATE steward_jobs
         SET status = 'failed', summary_json = ?, finished_at = ? WHERE id = ?`,
      ).run(
        JSON.stringify({
          error: err instanceof Error ? err.message.slice(0, 300) : 'job failed',
        }),
        finishedIso,
        jobId,
      );
    });
    throw err;
  }
}
