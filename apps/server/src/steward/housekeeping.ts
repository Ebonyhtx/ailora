import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { DISK_CRIT_PCT, DISK_WARN_PCT } from '@ailora/protocol';
import { purgeUnreferencedLibraryStoragePath } from '../config/bundle-static.js';
import {
  appendAuditLog,
  deleteBoardWorkspaceResources,
  isActiveWorkspaceRunConflict,
  purgeLibraryRevisionFiles,
  runWorkspaceMaintenance,
  withImmediateTx,
} from '../db/index.js';
import type { ClaimRow } from './claims.js';
import { defaultDiskUsedRatio, workspaceDatabasePaths } from './disk-metrics.js';
import { pruneInvalidPinnedFacts } from './episodes.js';

export type StatFsRatioFn = (path: string) => number;

/** Cache root entries reserved for the opt-in sandbox package cache (ADR-0066/ADR-0068). */
const RESERVED_CACHE_ENTRIES = new Set(['packages', 'package-cache']);

export interface EntropyMetrics {
  readonly databaseBytes: number;
  readonly walBytes: number;
  readonly libraryBytes: number;
  readonly tasksBytes: number;
  readonly memoryBytes: number;
  readonly logsBytes: number;
  readonly cacheBytes: number;
  readonly activeClaims: number;
  readonly duplicateActiveClaims: number;
  readonly orphanRuns: number;
  readonly staleSkills: number;
  readonly trashItems: number;
  readonly trashBytes: number;
}

export interface HousekeepingReport {
  readonly decayedClaims: number;
  readonly expiredClaims: number;
  readonly prunedNoiseClaims: number;
  readonly deduplicatedClaims: number;
  readonly demotedCoreClaims: number;
  readonly prunedPinnedFacts: number;
  readonly cleanedStreams: number;
  readonly cleanedInvites: number;
  readonly purgedTrashItems: number;
  readonly deletedTaskDirs: number;
  readonly deletedLogFiles: number;
  readonly clearedCacheEntries: number;
  readonly clearedWorkspaceCacheRows: number;
  readonly compactedTelemetryRows: number;
  readonly removedWorkspaceBlobs: number;
  readonly removedGoalBlobs: number;
  readonly diskUsedRatio: number;
  readonly writeProtected: boolean;
  readonly dryRun: boolean;
  readonly entropy: EntropyMetrics;
  readonly trashReminded?: number | undefined;
}

const NOISE_FRAGMENT_RE = /^(?:先不设提醒|好|好的|收到|谢谢|按等号.*)$/i;

/**
 * Sleep-time consolidation & nightly housekeeping (`docs/02` Plane 4 & `docs/13` Section 2):
 * decays unused claim salience, supersedes duplicate active texts, demotes excess core claims,
 * cleans stuck streams / expired pairing invites, prunes logs & task sandboxes (>7d), truncates WAL,
 * and guards disk headroom at 80%/90%.
 */
export interface WorkspaceStorageStats {
  readonly databaseBytes: number;
  readonly libraryBytes: number;
  readonly tasksBytes: number;
  readonly memoryBytes: number;
  readonly totalBytes: number;
}

function sumDirectoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      const child = join(dirPath, ent.name);
      if (ent.isDirectory()) {
        total += sumDirectoryBytes(child);
      } else if (ent.isFile()) {
        total += statSync(child).size;
      }
    }
  } catch {
    // Ignore transient unreadable entries cleanly
  }
  return total;
}

function isProtectedTaskEntry(name: string, activeRunIds: ReadonlySet<string>): boolean {
  if (activeRunIds.has(name)) return true;
  if (name.endsWith('-evidence') && activeRunIds.has(name.slice(0, -'-evidence'.length))) {
    return true;
  }
  return name.endsWith('-home') && activeRunIds.has(name.slice(0, -'-home'.length));
}

export function getWorkspaceStorageStats(dataDir: string): WorkspaceStorageStats {
  const { dbPath, walPath } = workspaceDatabasePaths(dataDir);
  const databaseBytes =
    (existsSync(dbPath) ? statSync(dbPath).size : 0) +
    (existsSync(walPath) ? statSync(walPath).size : 0);
  const libraryBytes =
    sumDirectoryBytes(join(dataDir, 'library')) + sumDirectoryBytes(join(dataDir, 'bundles'));
  const tasksBytes = sumDirectoryBytes(join(dataDir, 'tasks'));
  const memoryBytes = sumDirectoryBytes(join(dataDir, 'memory'));
  return {
    databaseBytes,
    libraryBytes,
    tasksBytes,
    memoryBytes,
    totalBytes: databaseBytes + libraryBytes + tasksBytes + memoryBytes,
  };
}

function normalizeDedupeText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()【】-]+/g, '');
}

function isNearDuplicateKey(a: string, b: string): boolean {
  if (a === b) return true;
  const sepA = a.indexOf(':');
  const sepB = b.indexOf(':');
  const x = sepA >= 0 ? a.slice(sepA + 1) : a;
  const y = sepB >= 0 ? b.slice(sepB + 1) : b;
  if (x.length < 12 || y.length < 12) return false;
  const longer = x.length >= y.length ? x : y;
  const shorter = x.length >= y.length ? y : x;
  if (!longer.includes(shorter)) return false;
  const remainder = longer.replace(shorter, '');
  return normalizeDedupeText(remainder).length >= 4;
}

function getPendingCheckpointProtection(db: DatabaseSync): {
  readonly runIds: Set<string>;
  readonly libraryIds: Set<string>;
} {
  const runIds = new Set<string>();
  const libraryIds = new Set<string>();
  let rows: Array<{ run_id: string; evidence_json: string }> = [];
  try {
    rows = db
      .prepare("SELECT run_id, evidence_json FROM human_checkpoints WHERE status = 'pending'")
      .all() as Array<{ run_id: string; evidence_json: string }>;
  } catch {
    return { runIds, libraryIds };
  }
  for (const row of rows) {
    runIds.add(row.run_id);
    try {
      const parsed = JSON.parse(row.evidence_json) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>)['library_item_id'] === 'string'
        ) {
          libraryIds.add((item as Record<string, unknown>)['library_item_id'] as string);
        }
      }
    } catch {
      // Ignore malformed evidence JSON; run-level protection still applies.
    }
  }
  return { runIds, libraryIds };
}

export function getEntropyMetrics(db: DatabaseSync, dataDir: string): EntropyMetrics {
  const storage = getWorkspaceStorageStats(dataDir);
  const { dbPath, walPath } = workspaceDatabasePaths(dataDir);
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
  const activeRows = db
    .prepare(
      "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC, updated_at DESC",
    )
    .all() as Array<{ topic: string; text: string }>;
  const seen = new Set<string>();
  let duplicateActiveClaims = 0;
  for (const row of activeRows) {
    const norm = `${row.topic}:${normalizeDedupeText(row.text)}`;
    if (seen.has(norm) || [...seen].some((prev) => isNearDuplicateKey(prev, norm))) {
      duplicateActiveClaims += 1;
      continue;
    }
    seen.add(norm);
  }
  const orphanRuns = (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs r
         WHERE r.status NOT IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
           AND r.updated_at < ?`,
      )
      .get(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()) as { cnt: number }
  ).cnt;
  let staleSkills = 0;
  try {
    staleSkills = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM plugin_components
           WHERE component_type = 'skill'
             AND (status = 'quarantined' OR (status = 'disabled' AND error_json LIKE '%deprecated%'))`,
        )
        .get() as { cnt: number }
    ).cnt;
  } catch {
    staleSkills = 0;
  }
  const trashItems = (
    db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM library_items WHERE deleted_at IS NOT NULL) + (SELECT COUNT(*) FROM boards WHERE deleted_at IS NOT NULL) AS cnt',
      )
      .get() as { cnt: number }
  ).cnt;
  const logsBytes = sumDirectoryBytes(join(dataDir, 'logs'));
  const cacheBytes = sumDirectoryBytes(join(dataDir, 'cache'));
  return {
    databaseBytes: existsSync(dbPath) ? statSync(dbPath).size : 0,
    walBytes,
    libraryBytes: storage.libraryBytes,
    tasksBytes: storage.tasksBytes,
    memoryBytes: storage.memoryBytes,
    logsBytes,
    cacheBytes,
    activeClaims: activeRows.length,
    duplicateActiveClaims,
    orphanRuns,
    staleSkills,
    trashItems,
    trashBytes: storage.libraryBytes,
  };
}

export function runNightlyHousekeeping(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly nowMs?: number | undefined;
  readonly taskTtlMs?: number | undefined;
  readonly trashRetentionMs?: number | undefined;
  readonly maxCoreClaims?: number | undefined;
  readonly diskUsedRatioFn?: StatFsRatioFn | undefined;
  readonly dryRun?: boolean | undefined;
  readonly logsTtlMs?: number | undefined;
}): HousekeepingReport {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dryRun = input.dryRun === true;
  const taskTtlMs = input.taskTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const trashRetentionMs = input.trashRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const logsTtlMs = input.logsTtlMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxCoreClaims = Math.max(10, input.maxCoreClaims ?? 35);
  const staleCutoffIso = new Date(nowMs - taskTtlMs).toISOString();
  const trashCutoffIso = new Date(nowMs - trashRetentionMs).toISOString();
  const stuckStreamCutoffIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
  const staleInviteCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const ratioFn = input.diskUsedRatioFn ?? defaultDiskUsedRatio;

  if (dryRun) {
    const activeRows = input.db
      .prepare(
        "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC, updated_at DESC",
      )
      .all() as Array<{ topic: string; text: string }>;
    const seen = new Set<string>();
    let wouldDedupe = 0;
    for (const row of activeRows) {
      const norm = `${row.topic}:${normalizeDedupeText(row.text)}`;
      if (seen.has(norm) || [...seen].some((prev) => isNearDuplicateKey(prev, norm))) {
        wouldDedupe += 1;
        continue;
      }
      seen.add(norm);
    }
    const expiredClaims = (
      input.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM claims WHERE status = 'active' AND invalid_at IS NOT NULL AND invalid_at <= ?",
        )
        .get(nowIso) as { cnt: number }
    ).cnt;
    const decayedClaims = (
      input.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM claims WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?",
        )
        .get(staleCutoffIso) as { cnt: number }
    ).cnt;
    const dryRunProtection = getPendingCheckpointProtection(input.db);
    const dryRunTrashItems = (
      input.db
        .prepare(
          'SELECT id, source_run_id FROM library_items WHERE deleted_at IS NOT NULL AND deleted_at <= ?',
        )
        .all(trashCutoffIso) as Array<{ id: string; source_run_id: string | null }>
    ).filter(
      (item) =>
        !dryRunProtection.libraryIds.has(item.id) &&
        !(item.source_run_id && dryRunProtection.runIds.has(item.source_run_id)),
    ).length;
    const dryRunTrashBoards = (
      input.db
        .prepare(
          `SELECT b.id, b.workspace_thread_id FROM boards b
           WHERE b.deleted_at IS NOT NULL AND b.deleted_at <= ?`,
        )
        .all(trashCutoffIso) as Array<{ id: string; workspace_thread_id: string | null }>
    ).filter((board) => {
      if (!board.workspace_thread_id) return true;
      const active = input.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE thread_id = ? AND status IN ('queued','running','awaiting_approval','awaiting_user','paused')`,
        )
        .get(board.workspace_thread_id) as { cnt: number };
      return active.cnt === 0;
    }).length;
    const purgedTrashItems = dryRunTrashItems + dryRunTrashBoards;
    const diskUsedRatio = ratioFn(input.dataDir);
    const dryRunMaintenance = runWorkspaceMaintenance({
      db: input.db,
      dataDir: input.dataDir,
      nowMs,
      dryRun: true,
      diskUsedRatioFn: () => diskUsedRatio,
    });
    let deletedTaskDirs = 0;
    const tasksRoot = join(input.dataDir, 'tasks');
    if (existsSync(tasksRoot)) {
      const activeRunIds = new Set(
        (
          input.db
            .prepare(
              "SELECT id FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')",
            )
            .all() as Array<{ id: string }>
        ).map((r) => r.id),
      );
      for (const protectedRunId of getPendingCheckpointProtection(input.db).runIds) {
        activeRunIds.add(protectedRunId);
      }
      for (const entry of readdirSync(tasksRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || isProtectedTaskEntry(entry.name, activeRunIds)) continue;
        if (nowMs - statSync(join(tasksRoot, entry.name)).mtimeMs > taskTtlMs) {
          deletedTaskDirs += 1;
        }
      }
    }
    let deletedLogFiles = 0;
    const logsRoot = join(input.dataDir, 'logs');
    if (existsSync(logsRoot)) {
      for (const entry of readdirSync(logsRoot, { withFileTypes: true })) {
        if (!entry.isFile() || !/^ailora-\d{4}-\d{2}-\d{2}\.jsonl$/i.test(entry.name)) continue;
        if (nowMs - statSync(join(logsRoot, entry.name)).mtimeMs > logsTtlMs) {
          deletedLogFiles += 1;
        }
      }
    }
    let clearedCacheEntries = 0;
    const cacheRoot = join(input.dataDir, 'cache');
    if (diskUsedRatio * 100 >= DISK_WARN_PCT && existsSync(cacheRoot)) {
      clearedCacheEntries = readdirSync(cacheRoot, { withFileTypes: true }).filter(
        (entry) => !RESERVED_CACHE_ENTRIES.has(entry.name),
      ).length;
    }
    return {
      decayedClaims,
      expiredClaims,
      prunedNoiseClaims: 0,
      deduplicatedClaims: wouldDedupe,
      demotedCoreClaims: Math.max(0, activeRows.length - maxCoreClaims),
      prunedPinnedFacts: 0,
      cleanedStreams: (
        input.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM active_streams WHERE status = 'streaming' AND updated_at < ?",
          )
          .get(stuckStreamCutoffIso) as { cnt: number }
      ).cnt,
      cleanedInvites: (
        input.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM pairing_invites WHERE status IN ('expired', 'revoked') AND created_at < ?",
          )
          .get(staleInviteCutoffIso) as { cnt: number }
      ).cnt,
      purgedTrashItems,
      deletedTaskDirs,
      deletedLogFiles,
      clearedCacheEntries,
      clearedWorkspaceCacheRows: dryRunMaintenance.clearedCacheRows,
      compactedTelemetryRows: dryRunMaintenance.compactedTelemetryRows,
      removedWorkspaceBlobs: dryRunMaintenance.removedWorkspaceBlobs,
      removedGoalBlobs: dryRunMaintenance.removedGoalBlobs,
      diskUsedRatio,
      writeProtected: diskUsedRatio * 100 >= DISK_CRIT_PCT,
      dryRun: true,
      entropy: getEntropyMetrics(input.db, input.dataDir),
      trashReminded: 0,
    };
  }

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

    // Deduplicate identical active claims & supersede stale noise fragments
    const active = input.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active'
         ORDER BY salience DESC, version DESC, updated_at DESC`,
      )
      .all() as unknown as ClaimRow[];

    const seenByText = new Map<string, string>();
    let deduplicatedClaims = 0;
    let prunedNoiseClaims = 0;

    for (const c of active) {
      const clean = c.text.trim();
      if (clean.includes('\uFFFD')) {
        // New writes reject U+FFFD and canonical projection strips it before persistence.
        // Legacy corrupt rows are superseded rather than guessed/repaired from regex context.
        input.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, c.id);
        input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
        prunedNoiseClaims += 1;
        continue;
      }

      const isNoise =
        (clean.length < 7 && c.topic !== 'person' && !/^用户/.test(clean)) ||
        NOISE_FRAGMENT_RE.test(clean);
      if (isNoise) {
        input.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, c.id);
        input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
        prunedNoiseClaims += 1;
        continue;
      }

      const normalized = `${c.topic}:${normalizeDedupeText(clean)}`;
      let canonicalId = seenByText.get(normalized);
      if (!canonicalId) {
        for (const [prevKey, prevId] of seenByText.entries()) {
          if (!prevKey.startsWith(`${c.topic}:`)) continue;
          if (isNearDuplicateKey(prevKey, normalized)) {
            canonicalId = prevId;
            break;
          }
        }
      }
      if (canonicalId && canonicalId !== c.id) {
        input.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = ?, supersedes_claim_id = COALESCE(supersedes_claim_id, ?), updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, canonicalId, nowIso, c.id);
        input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
        deduplicatedClaims += 1;
        appendAuditLog(input.db, {
          actor: 'system:housekeeper',
          plane: 'steward',
          action: 'claim.deduplicated',
          targetRef: c.id,
          metadata: { canonical_claim_id: canonicalId },
          timestamp: nowIso,
        });
      } else if (!canonicalId) {
        seenByText.set(normalized, c.id);
      }
    }

    // Prune oldest event_log entries only past 10,000 rows to bound growth cleanly
    const maxSeqRow = input.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log')
      .get() as { max_seq: number };
    if (maxSeqRow.max_seq > 10_000) {
      input.db.prepare('DELETE FROM event_log WHERE seq < ?').run(maxSeqRow.max_seq - 10_000);
    }

    // Demote excess core claims beyond maxCoreClaims to archival so MEMORY.md stays concise & cache-friendly
    let demotedCoreClaims = 0;
    const coreRows = input.db
      .prepare(
        `SELECT id FROM claims
         WHERE status = 'active' AND tier = 'core'
         ORDER BY salience DESC, updated_at DESC, rowid DESC`,
      )
      .all() as Array<{ id: string }>;
    if (coreRows.length > maxCoreClaims) {
      const toDemote = coreRows.slice(maxCoreClaims);
      for (const row of toDemote) {
        input.db
          .prepare("UPDATE claims SET tier = 'archival', updated_at = ? WHERE id = ?")
          .run(nowIso, row.id);
        demotedCoreClaims += 1;
      }
    }

    // Drop pinned-fact references whose authoritative claim/routine no longer qualifies (ADR-0070).
    const prunedPinnedFacts = pruneInvalidPinnedFacts(input.db, undefined, nowIso);

    // Recover orphaned streaming locks left behind by interrupted connections or crashes (>30m)
    const streamRes = input.db
      .prepare(
        `UPDATE active_streams
         SET status = 'failed', error_code = COALESCE(error_code, 'ERR_TIMEOUT'), updated_at = ?
         WHERE status = 'streaming' AND updated_at < ?`,
      )
      .run(nowIso, stuckStreamCutoffIso);

    // Expire overdue pending invites and prune old expired/revoked pairing records (>24h)
    const inviteExpireRes = input.db
      .prepare(
        `UPDATE pairing_invites
         SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(nowIso);
    const inviteDeleteRes = input.db
      .prepare(
        `DELETE FROM pairing_invites
         WHERE status IN ('expired', 'revoked') AND created_at < ?`,
      )
      .run(staleInviteCutoffIso);

    // Purge 30-day expired Trash entries (`library_items` + `boards`) inside the same immediate tx.
    // Pending human checkpoints pin their run workspace and evidence library items until decided.
    const pendingProtection = getPendingCheckpointProtection(input.db);
    const expiredTrashItems = (
      input.db
        .prepare(
          'SELECT id, storage_path, source_run_id FROM library_items WHERE deleted_at IS NOT NULL AND deleted_at <= ?',
        )
        .all(trashCutoffIso) as Array<{
        id: string;
        storage_path: string;
        source_run_id: string | null;
      }>
    ).filter(
      (item) =>
        !pendingProtection.libraryIds.has(item.id) &&
        !(item.source_run_id && pendingProtection.runIds.has(item.source_run_id)),
    );
    const expiredTrashBoards = input.db
      .prepare(
        'SELECT id, entry_library_item_id FROM boards WHERE deleted_at IS NOT NULL AND deleted_at <= ?',
      )
      .all(trashCutoffIso) as Array<{ id: string; entry_library_item_id: string | null }>;
    let deletedTrashBoards = 0;
    for (const board of expiredTrashBoards) {
      try {
        deleteBoardWorkspaceResources(input.db, {
          boardId: board.id,
          dataDir: input.dataDir,
          nowIso,
          actor: 'system:housekeeper',
        });
        input.db.prepare('DELETE FROM boards WHERE id = ?').run(board.id);
        deletedTrashBoards += 1;
      } catch (error) {
        // Keep the trashed App if its hidden workspace still has active/paused runs; unexpected
        // errors must roll back the housekeeping transaction rather than commit partial cleanup.
        if (!isActiveWorkspaceRunConflict(error)) throw error;
      }
    }
    const protectedTrashLibIds = new Set<string>();
    const protectedTrashStoragePaths = new Set<string>();
    const retainedTrashBoards = input.db
      .prepare('SELECT id, entry_library_item_id FROM boards WHERE deleted_at IS NOT NULL')
      .all() as Array<{ id: string; entry_library_item_id: string | null }>;
    for (const board of retainedTrashBoards) {
      if (board.entry_library_item_id) protectedTrashLibIds.add(board.entry_library_item_id);
      protectedTrashStoragePaths.add(`library/${board.id}.html`);
    }
    const purgeableTrashItems = expiredTrashItems.filter(
      (item) =>
        !protectedTrashLibIds.has(item.id) && !protectedTrashStoragePaths.has(item.storage_path),
    );
    for (const item of purgeableTrashItems) {
      input.db.prepare('DELETE FROM library_items WHERE id = ?').run(item.id);
    }
    const purgedTrashItems = purgeableTrashItems.length + deletedTrashBoards;

    appendAuditLog(input.db, {
      actor: 'system:housekeeper',
      plane: 'steward',
      action: 'steward.nightly_housekeeping',
      metadata: {
        expired: Number(expiredRes.changes),
        decayed: Number(decayedRes.changes),
        pruned_noise: prunedNoiseClaims,
        deduplicated: deduplicatedClaims,
        demoted_core: demotedCoreClaims,
        pruned_pinned_facts: prunedPinnedFacts,
        cleaned_streams: Number(streamRes.changes),
        cleaned_invites: Number(inviteExpireRes.changes) + Number(inviteDeleteRes.changes),
        purged_trash_items: purgedTrashItems,
      },
      timestamp: nowIso,
    });

    return {
      expiredClaims: Number(expiredRes.changes),
      decayedClaims: Number(decayedRes.changes),
      prunedNoiseClaims,
      deduplicatedClaims,
      demotedCoreClaims,
      prunedPinnedFacts,
      cleanedStreams: Number(streamRes.changes),
      cleanedInvites: Number(inviteExpireRes.changes) + Number(inviteDeleteRes.changes),
      purgedTrashItems,
      expiredTrashStoragePaths: purgeableTrashItems.map((row) => row.storage_path),
      expiredTrashItemIds: purgeableTrashItems.map((row) => row.id),
    };
  });
  const workspaceMaintenance = runWorkspaceMaintenance({
    db: input.db,
    dataDir: input.dataDir,
    nowMs,
    diskUsedRatioFn: () => ratioFn(input.dataDir),
  });

  // Reference-checked cleanup for expired trashed storage: legacy `library/` files and
  // content-addressed `bundles/<id>` directories survive while another row still references them.
  for (const relPath of dbStats.expiredTrashStoragePaths) {
    purgeUnreferencedLibraryStoragePath(input.db, input.dataDir, relPath);
  }
  purgeLibraryRevisionFiles(input.db, input.dataDir, dbStats.expiredTrashItemIds);

  // WAL truncate & query planner optimization outside transaction (`docs/13` Section 2)
  input.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;');

  let deletedTaskDirs = 0;
  const tasksRoot = join(input.dataDir, 'tasks');
  if (existsSync(tasksRoot)) {
    const activeRunIds = new Set(
      (
        input.db
          .prepare(
            "SELECT id FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')",
          )
          .all() as Array<{ id: string }>
      ).map((r) => r.id),
    );
    for (const protectedRunId of getPendingCheckpointProtection(input.db).runIds) {
      activeRunIds.add(protectedRunId);
    }

    for (const entry of readdirSync(tasksRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isProtectedTaskEntry(entry.name, activeRunIds)) continue;
      const fullPath = join(tasksRoot, entry.name);
      const st = statSync(fullPath);
      if (nowMs - st.mtimeMs > taskTtlMs) {
        rmSync(fullPath, { recursive: true, force: true });
        deletedTaskDirs += 1;
      }
    }
  }

  let deletedLogFiles = 0;
  const logsRoot = join(input.dataDir, 'logs');
  if (existsSync(logsRoot)) {
    for (const entry of readdirSync(logsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !/^ailora-\d{4}-\d{2}-\d{2}\.jsonl$/i.test(entry.name)) continue;
      const fullPath = join(logsRoot, entry.name);
      const st = statSync(fullPath);
      if (nowMs - st.mtimeMs > logsTtlMs) {
        rmSync(fullPath, { force: true });
        deletedLogFiles += 1;
      }
    }
  }

  const diskUsedRatio = ratioFn(input.dataDir);
  let clearedCacheEntries = 0;
  if (diskUsedRatio * 100 >= DISK_WARN_PCT) {
    const cacheRoot = join(input.dataDir, 'cache');
    if (existsSync(cacheRoot)) {
      for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
        // Never purge the owner-controlled sandbox package cache with disposable web/temp cache.
        if (RESERVED_CACHE_ENTRIES.has(entry.name)) continue;
        rmSync(join(cacheRoot, entry.name), { recursive: true, force: true });
        clearedCacheEntries += 1;
      }
    }
  }

  return {
    decayedClaims: dbStats.decayedClaims,
    expiredClaims: dbStats.expiredClaims,
    prunedNoiseClaims: dbStats.prunedNoiseClaims,
    deduplicatedClaims: dbStats.deduplicatedClaims,
    demotedCoreClaims: dbStats.demotedCoreClaims,
    prunedPinnedFacts: dbStats.prunedPinnedFacts,
    cleanedStreams: dbStats.cleanedStreams,
    cleanedInvites: dbStats.cleanedInvites,
    purgedTrashItems: dbStats.purgedTrashItems,
    deletedTaskDirs,
    deletedLogFiles,
    clearedCacheEntries,
    clearedWorkspaceCacheRows: workspaceMaintenance.clearedCacheRows,
    compactedTelemetryRows: workspaceMaintenance.compactedTelemetryRows,
    removedWorkspaceBlobs: workspaceMaintenance.removedWorkspaceBlobs,
    removedGoalBlobs: workspaceMaintenance.removedGoalBlobs,
    diskUsedRatio,
    writeProtected: diskUsedRatio * 100 >= DISK_CRIT_PCT,
    dryRun: false,
    entropy: getEntropyMetrics(input.db, input.dataDir),
  };
}
