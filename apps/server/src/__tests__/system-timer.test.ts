import { describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { SystemTimerScheduler } from '../orchestrator/index.js';
import { listStewardJobs, pruneStewardJobs, withStewardJob } from '../steward/index.js';

describe('Phase 3 5.4-C1 single system timer and steward job retention', () => {
  it('runs due jobs from one timer chain, isolates failures, and advances each interval independently', async () => {
    vi.useFakeTimers();
    try {
      const base = Date.parse('2026-12-18T00:00:00.000Z');
      vi.setSystemTime(base);
      const warnings: Array<{
        readonly fields: Record<string, unknown>;
        readonly message: string;
      }> = [];
      const scheduler = new SystemTimerScheduler({
        warn: (fields, message) => warnings.push({ fields, message }),
      });
      const calls: string[] = [];
      scheduler.register({
        name: 'failing',
        intervalMs: 100,
        initialDelayMs: 0,
        run: () => {
          calls.push('failing');
          throw new Error('boom');
        },
      });
      scheduler.register({
        name: 'healthy',
        intervalMs: 100,
        initialDelayMs: 0,
        run: () => {
          calls.push('healthy');
        },
      });
      scheduler.register({
        name: 'slow',
        intervalMs: 250,
        initialDelayMs: 0,
        run: () => {
          calls.push('slow');
        },
      });

      scheduler.start(base);
      expect(scheduler.nextWakeAtMs()).toBe(base);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.sort()).toEqual(['failing', 'healthy', 'slow']);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe('system_timer.job_failed');

      calls.length = 0;
      await scheduler.tick(base + 99);
      expect(calls).toEqual([]);
      await scheduler.tick(base + 101);
      expect(calls.sort()).toEqual(['failing', 'healthy']);
      calls.length = 0;
      await scheduler.tick(base + 201);
      expect(calls.sort()).toEqual(['failing', 'healthy']);
      calls.length = 0;
      await scheduler.tick(base + 251);
      expect(calls).toEqual(['slow']);

      scheduler.stop();
      expect(scheduler.nextWakeAtMs()).toBeNull();
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists recent steward jobs read-only and prunes only old completed/failed rows', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const oldMs = Date.parse('2026-11-01T00:00:00.000Z');
      const recentMs = Date.parse('2026-12-17T00:00:00.000Z');
      await withStewardJob(
        db,
        { jobType: 'housekeeping', idempotencyKey: 'old-job', nowMs: oldMs },
        () => ({ ok: true }),
      );
      await withStewardJob(
        db,
        { jobType: 'skill_audit', idempotencyKey: 'recent-job', nowMs: recentMs },
        () => ({ audited: 2 }),
      );
      // A running lease must survive retention cleanup.
      db.prepare(
        `INSERT INTO steward_jobs (
           id, job_type, status, dry_run, lease_owner, lease_expires_at,
           idempotency_key, summary_json, started_at
         ) VALUES ('job_running', 'dreaming', 'running', 0, 'test', ?, NULL, '{}', ?)`,
      ).run('2026-11-01T00:30:00.000Z', '2026-11-01T00:00:00.000Z');
      // withStewardJob stamps finished_at with real clock; normalize to fixture times.
      db.prepare(
        "UPDATE steward_jobs SET finished_at = '2026-11-01T00:01:00.000Z' WHERE idempotency_key = 'old-job'",
      ).run();
      db.prepare(
        "UPDATE steward_jobs SET finished_at = '2026-12-17T00:01:00.000Z' WHERE idempotency_key = 'recent-job'",
      ).run();

      const before = listStewardJobs(db, { limit: 10 });
      expect(before.map((r) => r.idempotency_key)).toEqual(['recent-job', 'old-job', null]);
      expect(before[0]?.summary_json).toContain('audited');

      const removed = pruneStewardJobs(db, {
        olderThanDays: 30,
        nowMs: Date.parse('2026-12-18T00:00:00.000Z'),
      });
      expect(removed).toBe(1);
      const after = listStewardJobs(db, { limit: 10 });
      expect(after.map((r) => r.status)).toEqual(['completed', 'running']);
      expect(after.map((r) => r.idempotency_key)).toEqual(['recent-job', null]);
    } finally {
      db.close();
    }
  });
});
