import { existsSync, readdirSync, rmSync, statSync, statfsSync, unlinkSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join, resolve, sep } from 'node:path';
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
  readonly prunedNoiseClaims: number;
  readonly deduplicatedClaims: number;
  readonly demotedCoreClaims: number;
  readonly cleanedStreams: number;
  readonly cleanedInvites: number;
  readonly purgedTrashItems: number;
  readonly scrubbedLegacyMessages: number;
  readonly deletedTaskDirs: number;
  readonly deletedLogFiles: number;
  readonly clearedCacheEntries: number;
  readonly diskUsedRatio: number;
  readonly writeProtected: boolean;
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

export function getWorkspaceStorageStats(dataDir: string): WorkspaceStorageStats {
  const dbPath = join(dataDir, 'ailora.db');
  const walPath = join(dataDir, 'ailora.db-wal');
  const databaseBytes =
    (existsSync(dbPath) ? statSync(dbPath).size : 0) +
    (existsSync(walPath) ? statSync(walPath).size : 0);
  const libraryBytes = sumDirectoryBytes(join(dataDir, 'library'));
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

export function runNightlyHousekeeping(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly nowMs?: number | undefined;
  readonly taskTtlMs?: number | undefined;
  readonly trashRetentionMs?: number | undefined;
  readonly maxCoreClaims?: number | undefined;
  readonly diskUsedRatioFn?: StatFsRatioFn | undefined;
}): HousekeepingReport {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const taskTtlMs = input.taskTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const trashRetentionMs = input.trashRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxCoreClaims = Math.max(10, input.maxCoreClaims ?? 35);
  const staleCutoffIso = new Date(nowMs - taskTtlMs).toISOString();
  const trashCutoffIso = new Date(nowMs - trashRetentionMs).toISOString();
  const stuckStreamCutoffIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
  const staleInviteCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();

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
    const repairCorruptClaimFromQuote = (
      text: string,
      sourceQuote: string | null,
    ): string | null => {
      if (!sourceQuote || sourceQuote.includes('\uFFFD')) return null;
      const repaired = text.replace(
        /(.{1,2})\uFFFD+(.{1,2})/g,
        (match, before: string, after: string) => {
          const escapedBefore = before.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const escapedAfter = after.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`${escapedBefore}([^\\uFFFD]{1,6})${escapedAfter}`);
          const hit = re.exec(sourceQuote);
          return hit ? `${before}${hit[1]}${after}` : match;
        },
      );
      return repaired.includes('\uFFFD') ? null : repaired;
    };

    for (const c of active) {
      let clean = c.text.trim();
      if (clean.includes('\uFFFD')) {
        const repaired = repairCorruptClaimFromQuote(clean, c.source_quote);
        if (repaired) {
          clean = repaired;
          input.db
            .prepare('UPDATE claims SET text = ?, updated_at = ? WHERE id = ?')
            .run(clean, nowIso, c.id);
          input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
          input.db
            .prepare('INSERT INTO claims_fts (claim_id, text, topic) VALUES (?, ?, ?)')
            .run(c.id, clean, c.topic);
        } else {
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

      const normalized = `${c.topic}:${clean.toLowerCase()}`;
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

    // Recover orphaned streaming locks left behind by interrupted connections or crashes (>30m)
    const streamRes = input.db
      .prepare(
        `UPDATE active_streams
         SET status = 'failed', error_code = COALESCE(error_code, 'ERR_TIMEOUT'), updated_at = ?
         WHERE status = 'streaming' AND updated_at < ?`,
      )
      .run(nowIso, stuckStreamCutoffIso);

    // Scrub stray single relay replacement chars (`U+FFFD`) between intact characters in stored messages
    let scrubbedLegacyMessages = 0;
    const brokenMsgRows = input.db
      .prepare(
        `SELECT id, content_json FROM messages WHERE role = 'ailora' AND instr(content_json, char(65533)) > 0`,
      )
      .all() as Array<{ id: string; content_json: string }>;
    for (const msg of brokenMsgRows) {
      const cleaned = msg.content_json.replace(
        /([\u4e00-\u9fffA-Za-z0-9])\uFFFD([\u4e00-\u9fffA-Za-z0-9])/g,
        '$1$2',
      );
      if (cleaned !== msg.content_json) {
        input.db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(cleaned, msg.id);
        scrubbedLegacyMessages += 1;
        try {
          const parsed = JSON.parse(cleaned) as { text?: string };
          if (typeof parsed.text === 'string') {
            input.db
              .prepare('UPDATE messages_fts SET body_text = ? WHERE message_id = ?')
              .run(parsed.text, msg.id);
          }
        } catch {
          // Ignore malformed message JSON cleanly
        }
      }
    }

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

    // Purge 30-day expired Trash entries (`library_items` + `boards`) inside the same immediate tx
    const expiredTrashItems = input.db
      .prepare(
        'SELECT id, storage_path FROM library_items WHERE deleted_at IS NOT NULL AND deleted_at <= ?',
      )
      .all(trashCutoffIso) as Array<{ id: string; storage_path: string }>;
    const expiredTrashBoards = input.db
      .prepare('SELECT id FROM boards WHERE deleted_at IS NOT NULL AND deleted_at <= ?')
      .all(trashCutoffIso) as Array<{ id: string }>;

    if (expiredTrashBoards.length > 0) {
      input.db
        .prepare('DELETE FROM boards WHERE deleted_at IS NOT NULL AND deleted_at <= ?')
        .run(trashCutoffIso);
    }
    if (expiredTrashItems.length > 0) {
      input.db
        .prepare('DELETE FROM library_items WHERE deleted_at IS NOT NULL AND deleted_at <= ?')
        .run(trashCutoffIso);
    }
    const purgedTrashItems = expiredTrashItems.length + expiredTrashBoards.length;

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
      cleanedStreams: Number(streamRes.changes),
      cleanedInvites: Number(inviteExpireRes.changes) + Number(inviteDeleteRes.changes),
      purgedTrashItems,
      scrubbedLegacyMessages,
      expiredTrashStoragePaths: expiredTrashItems.map((row) => row.storage_path),
    };
  });

  // Unlink expired trashed disk artifacts strictly inside `$DATA_DIR/library/`
  const libRoot = resolve(input.dataDir, 'library');
  for (const relPath of dbStats.expiredTrashStoragePaths) {
    if (!relPath) continue;
    try {
      const candidate = resolve(input.dataDir, relPath.replace(/^\/+/, ''));
      if (
        candidate.startsWith(libRoot + sep) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
      ) {
        unlinkSync(candidate);
      }
    } catch {
      // Ignore transient unlink failures cleanly
    }
  }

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

  let deletedLogFiles = 0;
  const logsRoot = join(input.dataDir, 'logs');
  if (existsSync(logsRoot)) {
    for (const entry of readdirSync(logsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !/^ailora-\d{4}-\d{2}-\d{2}\.jsonl$/i.test(entry.name)) continue;
      const fullPath = join(logsRoot, entry.name);
      const st = statSync(fullPath);
      if (nowMs - st.mtimeMs > taskTtlMs) {
        rmSync(fullPath, { force: true });
        deletedLogFiles += 1;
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
    prunedNoiseClaims: dbStats.prunedNoiseClaims,
    deduplicatedClaims: dbStats.deduplicatedClaims,
    demotedCoreClaims: dbStats.demotedCoreClaims,
    cleanedStreams: dbStats.cleanedStreams,
    cleanedInvites: dbStats.cleanedInvites,
    purgedTrashItems: dbStats.purgedTrashItems,
    scrubbedLegacyMessages: dbStats.scrubbedLegacyMessages,
    deletedTaskDirs,
    deletedLogFiles,
    clearedCacheEntries,
    diskUsedRatio,
    writeProtected: diskUsedRatio >= 0.9,
  };
}
