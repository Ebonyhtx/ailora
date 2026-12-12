import { existsSync, readdirSync, rmSync, statSync, statfsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import type { ClaimRow } from './claims.js';

export type StatFsRatioFn = (path: string) => number;

function defaultDiskUsedRatio(targetPath: string): number {
  try {
    const st = statfsSync(targetPath);
    if (st.blocks <= 0) return 0;
    const used = st.blocks - st.bavail;
    return Math.min(1, Math.max(0, used / st.blocks));
  } catch {
    return 0;
  }
}

export interface HousekeepingReport {
  readonly decayedClaims: number;
  readonly expiredClaims: number;
  readonly deduplicatedClaims: number;
  readonly deletedTaskDirs: number;
  readonly clearedCacheEntries: number;
  readonly diskUsedRatio: number;
  readonly writeProtected: boolean;
}

/**
 * Sleep-time consolidation & nightly housekeeping (`docs/02` Plane 4 & `docs/13` Section 2):
 * decays unused claim salience, supersedes duplicate active texts, truncates WAL,
 * prunes expired `tasks/<run-id>/` sandboxes (>7d), and guards disk headroom at 80%/90%.
 */
export function runNightlyHousekeeping(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly nowMs?: number | undefined;
  readonly taskTtlMs?: number | undefined;
  readonly diskUsedRatioFn?: StatFsRatioFn | undefined;
}): HousekeepingReport {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const taskTtlMs = input.taskTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const staleCutoffIso = new Date(nowMs - taskTtlMs).toISOString();

  const dbStats = withImmediateTx(input.db, () => {
    const expiredRes = input.db
      .prepare(
        `UPDATE claims
         SET status = 'superseded', updated_at = ?
         WHERE status = 'active' AND invalid_at IS NOT NULL AND invalid_at <= ?`,
      )
      .run(nowIso, nowIso);

    if (expiredRes.changes > 0) {
      input.db
        .prepare(
          "DELETE FROM claims_fts WHERE claim_id IN (SELECT id FROM claims WHERE status != 'active')",
        )
        .run();
    }

    const decayedRes = input.db
      .prepare(
        `UPDATE claims
         SET salience = MAX(0.05, ROUND(salience * 0.95, 4)), updated_at = ?
         WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?`,
      )
      .run(nowIso, staleCutoffIso);

    // Deduplicate identical active claims preserving highest salience / latest revision
    const active = input.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active'
         ORDER BY salience DESC, version DESC, updated_at DESC`,
      )
      .all() as unknown as ClaimRow[];

    const seenByText = new Map<string, string>();
    let deduplicatedClaims = 0;
    for (const c of active) {
      const normalized = `${c.topic}:${c.text.trim().toLowerCase()}`;
      const canonicalId = seenByText.get(normalized);
      if (canonicalId && canonicalId !== c.id) {
        input.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, c.id);
        input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
        deduplicatedClaims += 1;
      } else if (!canonicalId) {
        seenByText.set(normalized, c.id);
      }
    }

    appendAuditLog(input.db, {
      actor: 'system:housekeeper',
      plane: 'steward',
      action: 'steward.nightly_housekeeping',
      metadata: {
        expired: Number(expiredRes.changes),
        decayed: Number(decayedRes.changes),
        deduplicated: deduplicatedClaims,
      },
      timestamp: nowIso,
    });

    return {
      expiredClaims: Number(expiredRes.changes),
      decayedClaims: Number(decayedRes.changes),
      deduplicatedClaims,
    };
  });

  // WAL truncate & query planner optimization outside transaction (`docs/13` Section 2)
  input.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;');

  let deletedTaskDirs = 0;
  const tasksRoot = join(input.dataDir, 'tasks');
  if (existsSync(tasksRoot)) {
    const activeRunIds = new Set(
      (
        input.db
          .prepare(
            "SELECT id FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'paused')",
          )
          .all() as Array<{ id: string }>
      ).map((r) => r.id),
    );

    for (const entry of readdirSync(tasksRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (activeRunIds.has(entry.name)) continue;
      const fullPath = join(tasksRoot, entry.name);
      const st = statSync(fullPath);
      if (nowMs - st.mtimeMs > taskTtlMs) {
        rmSync(fullPath, { recursive: true, force: true });
        deletedTaskDirs += 1;
      }
    }
  }

  const ratioFn = input.diskUsedRatioFn ?? defaultDiskUsedRatio;
  const diskUsedRatio = ratioFn(input.dataDir);
  let clearedCacheEntries = 0;
  if (diskUsedRatio >= 0.8) {
    const cacheRoot = join(input.dataDir, 'cache');
    if (existsSync(cacheRoot)) {
      for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
        rmSync(join(cacheRoot, entry.name), { recursive: true, force: true });
        clearedCacheEntries += 1;
      }
    }
  }

  return {
    decayedClaims: dbStats.decayedClaims,
    expiredClaims: dbStats.expiredClaims,
    deduplicatedClaims: dbStats.deduplicatedClaims,
    deletedTaskDirs,
    clearedCacheEntries,
    diskUsedRatio,
    writeProtected: diskUsedRatio >= 0.9,
  };
}
