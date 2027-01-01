import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import {
  DISK_CRIT_PCT,
  DISK_WARN_PCT,
  PAUSED_SUBAGENT_TTL_MS,
  RunRecoveryStateSchema,
  SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
  SHARED_WORKSPACE_ROOT_DIR,
  SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
} from '@ailora/protocol';
import { purgeUnreferencedLibraryStoragePath } from '../config/bundle-static.js';
import { purgeLibraryPosterCache } from '../config/library-poster.js';
import {
  PROTECTED_SHARED_WORKSPACE_SUBDIRS,
  hasActiveGitWorktreeMarker,
} from '../config/shared-workspace.js';
import {
  appendAuditLog,
  appendEventLog,
  deleteBoardWorkspaceResources,
  isActiveWorkspaceRunConflict,
  purgeLibraryRevisionFiles,
  runWorkspaceMaintenance,
  withImmediateTx,
} from '../db/index.js';
import { readSystemMeta, writeSystemMeta } from '../config/system-meta.js';
import type { ClaimRow } from './claims.js';
import {
  defaultDiskUsedRatio,
  getSharedWorkspaceDiskMetrics,
  workspaceDatabasePaths,
  type SharedWorkspaceDiskMetrics,
} from './disk-metrics.js';
import { pruneInvalidPinnedFacts } from './episodes.js';
import { resolveUserTimeZone } from './projector.js';

export type StatFsRatioFn = (path: string) => number;

/** Persisted local calendar date (YYYY-MM-DD) of the last archival salience decay sweep. */
export const LAST_ARCHIVAL_DECAY_DATE_META_KEY = 'last_archival_decay_date';

const HOUSEKEEPING_CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const HOUSEKEEPING_PUNCT_SPACE_RE = /[\s，。！？、；：,.!?;:'"“”‘’（）()【】《》<>-]+/g;

/** Returns the user's local calendar date key (`YYYY-MM-DD`) for once-per-day decay gating. */
export function localCalendarDateKey(nowIso: string, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowIso));
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? '';
    const year = get('year');
    const month = get('month');
    const day = get('day');
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fall back to UTC calendar date on invalid timeZone strings.
  }
  return new Date(nowIso).toISOString().slice(0, 10);
}

export interface ArchivalDecayResult {
  readonly decayedClaims: number;
  readonly skippedAlreadyRanToday: boolean;
  readonly localDate: string;
}

function applyDailyArchivalSalienceDecayInTx(input: {
  readonly db: DatabaseSync;
  readonly nowIso: string;
  readonly staleCutoffIso: string;
  readonly localDate: string;
}): { readonly decayedClaims: number; readonly skippedAlreadyRanToday: boolean } {
  const lastDecayDate = readSystemMeta(input.db, LAST_ARCHIVAL_DECAY_DATE_META_KEY);
  if (lastDecayDate === input.localDate) {
    return { decayedClaims: 0, skippedAlreadyRanToday: true };
  }
  // Pure salience decay intentionally avoids bumping `updated_at` so Dreaming's input-hash
  // cache stays stable when no claim content, tier, or promotion eligibility changed.
  const decayedRes = input.db
    .prepare(
      `UPDATE claims
       SET salience = MAX(0.05, ROUND(salience * 0.95, 4))
       WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?`,
    )
    .run(input.staleCutoffIso);
  writeSystemMeta(input.db, LAST_ARCHIVAL_DECAY_DATE_META_KEY, input.localDate, input.nowIso);
  return { decayedClaims: Number(decayedRes.changes), skippedAlreadyRanToday: false };
}

/**
 * Decays stale `archival` claim salience (`* 0.95`, floor `0.05`) at most once per user local
 * calendar day without touching `updated_at`.
 */
export function runDailyArchivalSalienceDecay(input: {
  readonly db: DatabaseSync;
  readonly nowMs?: number | undefined;
  readonly taskTtlMs?: number | undefined;
  readonly timeZone?: string | undefined;
  readonly dryRun?: boolean | undefined;
}): ArchivalDecayResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const taskTtlMs = input.taskTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const staleCutoffIso = new Date(nowMs - taskTtlMs).toISOString();
  const userTz = input.timeZone ?? resolveUserTimeZone(input.db);
  const localDate = localCalendarDateKey(nowIso, userTz);

  if (input.dryRun === true) {
    if (readSystemMeta(input.db, LAST_ARCHIVAL_DECAY_DATE_META_KEY) === localDate) {
      return { decayedClaims: 0, skippedAlreadyRanToday: true, localDate };
    }
    const count = (
      input.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM claims WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?",
        )
        .get(staleCutoffIso) as { cnt: number }
    ).cnt;
    return { decayedClaims: count, skippedAlreadyRanToday: false, localDate };
  }

  const res = withImmediateTx(input.db, () => {
    const applied = applyDailyArchivalSalienceDecayInTx({
      db: input.db,
      nowIso,
      staleCutoffIso,
      localDate,
    });
    if (!applied.skippedAlreadyRanToday) {
      appendAuditLog(input.db, {
        actor: 'system:housekeeper',
        plane: 'steward',
        action: 'steward.archival_salience_decay',
        metadata: {
          local_date: localDate,
          decayed: applied.decayedClaims,
        },
        timestamp: nowIso,
      });
    }
    return applied;
  });

  return { ...res, localDate };
}

function isProtectedUserOrMemoryDocClaim(db: DatabaseSync, claim: ClaimRow): boolean {
  if (claim.source_uri === 'identity_docs/MEMORY.md') return true;
  const userAuthored = db
    .prepare("SELECT 1 AS ok FROM claim_versions WHERE claim_id = ? AND actor = 'user' LIMIT 1")
    .get(claim.id) as { ok?: number } | undefined;
  return Boolean(userAuthored);
}

function isEmptyOrTrivialNoiseClaim(clean: string): boolean {
  const compact = clean.replace(HOUSEKEEPING_PUNCT_SPACE_RE, '');
  if (compact.length === 0) return true;
  const cjkMatches = compact.match(HOUSEKEEPING_CJK_RE);
  if (cjkMatches && cjkMatches.length > 0) {
    // Keep concise CJK memories ("住深圳", "不吃香菜", "对花生过敏", "养猫"); only prune
    // single-character CJK fragments with no supporting text.
    return compact.length < 2;
  }
  return compact.length < 4;
}

/** Cache root entries reserved for the opt-in sandbox package cache (ADR-0066/ADR-0068). */
const RESERVED_CACHE_ENTRIES = new Set(['packages', 'package-cache']);

export interface EntropyMetrics {
  readonly databaseBytes: number;
  readonly walBytes: number;
  readonly libraryBytes: number;
  readonly tasksBytes: number;
  readonly memoryBytes: number;
  readonly workspaceBytes: number;
  readonly workspaceRunsBytes: number;
  readonly workspaceScratchBytes: number;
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
  readonly deletedWorkspaceRunDirs: number;
  readonly deletedScratchToolOutputs: number;
  readonly deletedScratchMediaFiles: number;
  readonly cleanedThreadInboxRows: number;
  readonly cleanedAgentMessagesRows: number;
  readonly expiredPausedSubagents: number;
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
  readonly workspaceBytes: number;
  readonly sharedWorkspace: SharedWorkspaceDiskMetrics;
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

function hasSqliteTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function getActiveWorkspaceRunProtection(db: DatabaseSync): {
  readonly runIds: Set<string>;
  readonly workspaceCwds: Set<string>;
} {
  const runIds = new Set<string>();
  const workspaceCwds = new Set<string>();
  const hasWorkspaceCwdCol = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(runs)').all() as Array<{ name?: string }>;
      return cols.some((col) => col.name === 'workspace_cwd');
    } catch {
      return false;
    }
  })();

  const activeSql = hasWorkspaceCwdCol
    ? "SELECT id, workspace_cwd FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')"
    : "SELECT id FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')";
  const rows = db.prepare(activeSql).all() as Array<{ id: string; workspace_cwd?: string | null }>;
  for (const row of rows) {
    runIds.add(row.id);
    if (typeof row.workspace_cwd === 'string' && row.workspace_cwd.trim()) {
      const norm = row.workspace_cwd
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      workspaceCwds.add(norm);
    }
  }
  for (const protectedRunId of getPendingCheckpointProtection(db).runIds) {
    runIds.add(protectedRunId);
  }
  return { runIds, workspaceCwds };
}

function isProtectedWorkspaceRunEntry(
  entryName: string,
  fullPath: string,
  protection: { readonly runIds: ReadonlySet<string>; readonly workspaceCwds: ReadonlySet<string> },
): boolean {
  if (PROTECTED_SHARED_WORKSPACE_SUBDIRS.has(entryName)) return true;
  if (hasActiveGitWorktreeMarker(fullPath)) return true;
  const relDir = `${SHARED_WORKSPACE_ROOT_DIR}/runs/${entryName}`;
  for (const cwd of protection.workspaceCwds) {
    if (cwd === relDir || cwd.startsWith(`${relDir}/`) || cwd.endsWith(`/runs/${entryName}`)) {
      return true;
    }
  }
  for (const runId of protection.runIds) {
    const cleanRun = runId.replace(/[^a-zA-Z0-9_-]/g, '');
    const shortId = cleanRun.slice(-8).toLowerCase();
    if (
      entryName === runId ||
      entryName === cleanRun ||
      (shortId.length >= 6 && entryName.toLowerCase().endsWith(`-${shortId}`))
    ) {
      return true;
    }
  }
  return false;
}

function isProtectedScratchEntry(entryName: string, activeRunIds: ReadonlySet<string>): boolean {
  for (const runId of activeRunIds) {
    if (!runId) continue;
    if (entryName === runId || entryName.startsWith(`${runId}-`) || entryName.includes(runId)) {
      return true;
    }
  }
  return false;
}

function pruneSharedWorkspaceEphemera(input: {
  readonly dataDir: string;
  readonly nowMs: number;
  readonly taskTtlMs: number;
  readonly scratchTtlMs: number;
  readonly protection: {
    readonly runIds: ReadonlySet<string>;
    readonly workspaceCwds: ReadonlySet<string>;
  };
  readonly dryRun: boolean;
}): {
  readonly deletedWorkspaceRunDirs: number;
  readonly deletedScratchToolOutputs: number;
  readonly deletedScratchMediaFiles: number;
} {
  const wsRoot = resolve(input.dataDir, SHARED_WORKSPACE_ROOT_DIR);
  let deletedWorkspaceRunDirs = 0;
  let deletedScratchToolOutputs = 0;
  let deletedScratchMediaFiles = 0;

  // IRON RULE: Housekeeping ONLY ever prunes inside `workspace/runs/`,
  // `workspace/.scratch/tool-outputs/`, and `workspace/.scratch/media/`.
  // `workspace/{projects,files,tools,goals,agents}`, `plugins/`, `library/`, `memory/` are NEVER touched.
  const runsRoot = join(wsRoot, 'runs');
  if (existsSync(runsRoot)) {
    try {
      const rootStat = lstatSync(runsRoot);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
          const fullPath = join(runsRoot, entry.name);
          let st;
          try {
            st = lstatSync(fullPath);
          } catch {
            continue;
          }
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          if (isProtectedWorkspaceRunEntry(entry.name, fullPath, input.protection)) continue;
          if (input.nowMs - st.mtimeMs > input.taskTtlMs) {
            if (!input.dryRun) {
              rmSync(fullPath, { recursive: true, force: true });
            }
            deletedWorkspaceRunDirs += 1;
          }
        }
      }
    } catch {
      // Ignore unreadable runs dir cleanly.
    }
  }

  const pruneScratchDir = (relDir: string): number => {
    const targetDir = join(wsRoot, relDir);
    if (!existsSync(targetDir)) return 0;
    let deleted = 0;
    try {
      const rootStat = lstatSync(targetDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
      for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
        const fullPath = join(targetDir, entry.name);
        let st;
        try {
          st = lstatSync(fullPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (isProtectedScratchEntry(entry.name, input.protection.runIds)) continue;
        if (input.nowMs - st.mtimeMs > input.scratchTtlMs) {
          if (!input.dryRun) {
            rmSync(fullPath, { recursive: true, force: true });
          }
          deleted += 1;
        }
      }
    } catch {
      // Ignore unreadable scratch dir cleanly.
    }
    return deleted;
  };

  deletedScratchToolOutputs = pruneScratchDir(SHARED_WORKSPACE_TOOL_OUTPUTS_REL);
  deletedScratchMediaFiles = pruneScratchDir(SHARED_WORKSPACE_MEDIA_SCRATCH_REL);

  return {
    deletedWorkspaceRunDirs,
    deletedScratchToolOutputs,
    deletedScratchMediaFiles,
  };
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
  const sharedWorkspace = getSharedWorkspaceDiskMetrics(dataDir);
  const workspaceBytes = sharedWorkspace.total_bytes;
  return {
    databaseBytes,
    libraryBytes,
    tasksBytes,
    memoryBytes,
    workspaceBytes,
    sharedWorkspace,
    totalBytes: databaseBytes + libraryBytes + tasksBytes + memoryBytes + workspaceBytes,
  };
}

function normalizeDedupeText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()【】-]+/g, '');
}

export function isNearDuplicateKey(a: string, b: string): boolean {
  if (a === b) return true;
  const sepA = a.indexOf(':');
  const sepB = b.indexOf(':');
  if (sepA >= 0 && sepB >= 0 && a.slice(0, sepA) !== b.slice(0, sepB)) return false;
  const x = sepA >= 0 ? a.slice(sepA + 1) : a;
  const y = sepB >= 0 ? b.slice(sepB + 1) : b;
  if (x.length < 12 || y.length < 12) return false;
  const longer = x.length >= y.length ? x : y;
  const shorter = x.length >= y.length ? y : x;
  const matchIdx = longer.indexOf(shorter);
  if (matchIdx < 0) return false;
  const prefix = longer.slice(0, matchIdx);
  const suffix = longer.slice(matchIdx + shorter.length);
  // Never merge when `shorter` matches mid-word / mid-number (e.g. `fact#1` inside `fact#10`)
  // or when the extra text introduces numeric qualifiers.
  if (
    (prefix.length > 0 && /[a-z0-9]$/i.test(prefix) && /^[a-z0-9]/i.test(shorter)) ||
    (suffix.length > 0 && /[a-z0-9]$/i.test(shorter) && /^[a-z0-9]/i.test(suffix))
  ) {
    return false;
  }
  const remainder = normalizeDedupeText(prefix + suffix);
  if (/\d/.test(remainder)) return false;
  return remainder.length <= 4;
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
    workspaceBytes: storage.workspaceBytes,
    workspaceRunsBytes: storage.sharedWorkspace.runs_bytes,
    workspaceScratchBytes: storage.sharedWorkspace.scratch_total_bytes,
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
  readonly scratchTtlMs?: number | undefined;
  readonly pausedSubagentTtlMs?: number | undefined;
  readonly trashRetentionMs?: number | undefined;
  readonly maxCoreClaims?: number | undefined;
  readonly diskUsedRatioFn?: StatFsRatioFn | undefined;
  readonly dryRun?: boolean | undefined;
  readonly logsTtlMs?: number | undefined;
  readonly timeZone?: string | undefined;
  /**
   * Whether to run the once-per-local-day archival salience decay sweep during this pass.
   * Defaults to `true` for standalone callers; the hourly scheduler passes `false` and schedules
   * daily decay separately via `runDailyArchivalSalienceDecay`.
   */
  readonly decayArchivalSalience?: boolean | undefined;
}): HousekeepingReport {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dryRun = input.dryRun === true;
  const taskTtlMs = input.taskTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const scratchTtlMs = input.scratchTtlMs ?? taskTtlMs;
  const pausedSubagentTtlMs = Math.max(1_000, input.pausedSubagentTtlMs ?? PAUSED_SUBAGENT_TTL_MS);
  const pausedCutoffMs = nowMs - pausedSubagentTtlMs;
  const trashRetentionMs = input.trashRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const logsTtlMs = input.logsTtlMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxCoreClaims = Math.max(10, input.maxCoreClaims ?? 35);
  const staleCutoffIso = new Date(nowMs - taskTtlMs).toISOString();
  const trashCutoffIso = new Date(nowMs - trashRetentionMs).toISOString();
  const stuckStreamCutoffIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
  const staleInviteCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const ratioFn = input.diskUsedRatioFn ?? defaultDiskUsedRatio;
  const shouldDecayArchival = input.decayArchivalSalience !== false;
  const userTz = input.timeZone ?? resolveUserTimeZone(input.db);
  const localDate = localCalendarDateKey(nowIso, userTz);

  const hasSubagentMetadataColumns = (() => {
    try {
      const cols = input.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      return names.has('subagent_name') && names.has('template') && names.has('lane');
    } catch {
      return false;
    }
  })();

  const findExpiredPausedSubagentRuns = (
    protectedRunIds: ReadonlySet<string>,
  ): Array<{
    readonly id: string;
    readonly thread_id: string;
    readonly subagentName: string;
    readonly template: string;
    readonly lane: 'interactive' | 'cron';
    readonly pausedAtIso: string;
    readonly pausedReason: string | null;
  }> => {
    const pausedRows = (
      hasSubagentMetadataColumns
        ? input.db
            .prepare(
              `SELECT id, thread_id, subagent_name, template, lane, updated_at, recovery_state_json
               FROM runs
               WHERE status = 'paused'
                 AND COALESCE(agent_role, 'worker') <> 'verifier'
                 AND COALESCE(worker_role, '') <> 'main_approval_anchor'`,
            )
            .all()
        : input.db
            .prepare(
              `SELECT id, thread_id, updated_at, recovery_state_json
               FROM runs
               WHERE status = 'paused'
                 AND COALESCE(agent_role, 'worker') <> 'verifier'
                 AND COALESCE(worker_role, '') <> 'main_approval_anchor'`,
            )
            .all()
    ) as Array<{
      id: string;
      thread_id: string;
      subagent_name?: string | null;
      template?: string | null;
      lane?: string | null;
      updated_at: string;
      recovery_state_json: string | null;
    }>;
    const expired: Array<{
      readonly id: string;
      readonly thread_id: string;
      readonly subagentName: string;
      readonly template: string;
      readonly lane: 'interactive' | 'cron';
      readonly pausedAtIso: string;
      readonly pausedReason: string | null;
    }> = [];
    for (const row of pausedRows) {
      if (protectedRunIds.has(row.id)) continue;
      // Defense-in-depth: never expire a run pinned by an active pending approval either.
      try {
        const pendingApproval = input.db
          .prepare("SELECT 1 FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1")
          .get(row.id);
        if (pendingApproval) continue;
      } catch {
        // Ignore on minimal fixtures without approvals table.
      }
      let pausedAtIso = row.updated_at;
      let pausedReason: string | null = null;
      if (row.recovery_state_json) {
        try {
          const parsed = RunRecoveryStateSchema.safeParse(JSON.parse(row.recovery_state_json));
          if (parsed.success) {
            if (parsed.data.paused_at) pausedAtIso = parsed.data.paused_at;
            if (parsed.data.paused_reason) pausedReason = parsed.data.paused_reason;
          }
        } catch {
          // Fall back to updated_at on malformed legacy JSON.
        }
      }
      const pausedAtMs = Date.parse(pausedAtIso);
      const isAutoCheckpointPause =
        pausedReason === 'step_checkpoint' || pausedReason === 'stagnation';
      if (isAutoCheckpointPause && Number.isFinite(pausedAtMs) && pausedAtMs <= pausedCutoffMs) {
        expired.push({
          id: row.id,
          thread_id: row.thread_id,
          subagentName:
            typeof row.subagent_name === 'string' && row.subagent_name.trim().length > 0
              ? row.subagent_name
              : row.id,
          template:
            typeof row.template === 'string' && row.template.trim().length > 0
              ? row.template
              : 'worker',
          lane: row.lane === 'cron' ? 'cron' : 'interactive',
          pausedAtIso,
          pausedReason,
        });
      }
    }
    return expired;
  };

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
    const decayedClaims =
      shouldDecayArchival &&
      readSystemMeta(input.db, LAST_ARCHIVAL_DECAY_DATE_META_KEY) !== localDate
        ? (
            input.db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM claims WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?",
              )
              .get(staleCutoffIso) as { cnt: number }
          ).cnt
        : 0;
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
    const activeProtection = getActiveWorkspaceRunProtection(input.db);
    const sharedPruneDryRun = pruneSharedWorkspaceEphemera({
      dataDir: input.dataDir,
      nowMs,
      taskTtlMs,
      scratchTtlMs,
      protection: activeProtection,
      dryRun: true,
    });
    const cleanedThreadInboxRows = hasSqliteTable(input.db, 'thread_inbox')
      ? Number(
          (
            input.db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM thread_inbox
                 WHERE status IN ('processed', 'failed')
                   AND COALESCE(processed_at, created_at) < ?`,
              )
              .get(staleCutoffIso) as { cnt: number }
          ).cnt,
        )
      : 0;
    const cleanedAgentMessagesRows = hasSqliteTable(input.db, 'agent_messages')
      ? Number(
          (
            input.db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM agent_messages
                 WHERE (delivered_at IS NOT NULL AND delivered_at < ?)
                    OR (created_at < ? AND run_id IN (
                          SELECT id FROM runs
                          WHERE status NOT IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
                        ))`,
              )
              .get(staleCutoffIso, staleCutoffIso) as { cnt: number }
          ).cnt,
        )
      : 0;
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
      deletedWorkspaceRunDirs: sharedPruneDryRun.deletedWorkspaceRunDirs,
      deletedScratchToolOutputs: sharedPruneDryRun.deletedScratchToolOutputs,
      deletedScratchMediaFiles: sharedPruneDryRun.deletedScratchMediaFiles,
      cleanedThreadInboxRows,
      cleanedAgentMessagesRows,
      expiredPausedSubagents: findExpiredPausedSubagentRuns(dryRunProtection.runIds).length,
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

    const decayedClaims = shouldDecayArchival
      ? applyDailyArchivalSalienceDecayInTx({
          db: input.db,
          nowIso,
          staleCutoffIso,
          localDate,
        }).decayedClaims
      : 0;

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
        prunedNoiseClaims += 1;
        continue;
      }

      const isNoise =
        !isProtectedUserOrMemoryDocClaim(input.db, c) &&
        c.topic !== 'person' &&
        isEmptyOrTrivialNoiseClaim(clean);
      if (isNoise) {
        input.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, c.id);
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

    // ADR-0123: prune processed/failed thread_inbox items and delivered/expired agent_messages
    // safely (table-existence guarded for pre-0010 DB compatibility).
    const cleanedThreadInboxRows = hasSqliteTable(input.db, 'thread_inbox')
      ? Number(
          input.db
            .prepare(
              `DELETE FROM thread_inbox
               WHERE status IN ('processed', 'failed')
                 AND COALESCE(processed_at, created_at) < ?`,
            )
            .run(staleCutoffIso).changes,
        )
      : 0;
    const cleanedAgentMessagesRows = hasSqliteTable(input.db, 'agent_messages')
      ? Number(
          input.db
            .prepare(
              `DELETE FROM agent_messages
               WHERE (delivered_at IS NOT NULL AND delivered_at < ?)
                  OR (created_at < ? AND run_id IN (
                        SELECT id FROM runs
                        WHERE status NOT IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
                      ))`,
            )
            .run(staleCutoffIso, staleCutoffIso).changes,
        )
      : 0;

    // ADR-0124 WS1: expire unclaimed `paused` subagent checkpoints older than PAUSED_SUBAGENT_TTL_MS (24h)
    // so paused checkpoints never accumulate unboundedly (skipping any run pinned by a pending human gate).
    const stalePausedRuns = findExpiredPausedSubagentRuns(pendingProtection.runIds);
    let expiredPausedSubagents = 0;
    for (const staleRun of stalePausedRuns) {
      const updated = input.db
        .prepare(
          `UPDATE runs
           SET status = 'cancelled',
               lease_owner = NULL,
               lease_expires_at = NULL,
               completed_at = COALESCE(completed_at, ?),
               updated_at = ?
           WHERE id = ? AND status = 'paused'`,
        )
        .run(nowIso, nowIso, staleRun.id);
      if (Number(updated.changes) !== 1) continue;
      expiredPausedSubagents += 1;
      appendEventLog(input.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: staleRun.id,
        payload: {
          run_id: staleRun.id,
          thread_id: staleRun.thread_id,
          status: 'cancelled',
          reason: 'paused_checkpoint_ttl_expired',
        },
        createdAt: nowIso,
      });
      const activeCount = (() => {
        try {
          const row = (
            hasSubagentMetadataColumns
              ? input.db
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM runs
                     WHERE lane = ?
                       AND thread_id = ?
                       AND COALESCE(agent_role, 'worker') <> 'verifier'
                       AND COALESCE(worker_role, '') <> 'main_approval_anchor'
                       AND status IN ('queued', 'running')`,
                  )
                  .get(staleRun.lane, staleRun.thread_id)
              : input.db
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM runs
                     WHERE thread_id = ?
                       AND COALESCE(agent_role, 'worker') <> 'verifier'
                       AND COALESCE(worker_role, '') <> 'main_approval_anchor'
                       AND status IN ('queued', 'running')`,
                  )
                  .get(staleRun.thread_id)
          ) as { cnt: number } | undefined;
          return Number(row?.cnt ?? 0);
        } catch {
          return 0;
        }
      })();
      appendEventLog(input.db, {
        eventType: 'subagent.status',
        entityType: 'run',
        entityId: staleRun.id,
        payload: {
          run_id: staleRun.id,
          thread_id: staleRun.thread_id,
          subagent_name: staleRun.subagentName,
          template: staleRun.template,
          lane: staleRun.lane,
          status: 'cancelled',
          active_count: activeCount,
          ...(staleRun.pausedReason ? { paused_reason: staleRun.pausedReason } : {}),
          error_summary: 'Expired unclaimed paused subagent checkpoint after TTL.',
        },
        createdAt: nowIso,
      });
      appendAuditLog(input.db, {
        actor: 'system:housekeeper',
        plane: 'steward',
        action: 'steward.paused_subagent_expired',
        targetRef: staleRun.id,
        metadata: {
          thread_id: staleRun.thread_id,
          paused_at: staleRun.pausedAtIso,
          paused_reason: staleRun.pausedReason,
          ttl_ms: pausedSubagentTtlMs,
        },
        timestamp: nowIso,
      });
    }

    appendAuditLog(input.db, {
      actor: 'system:housekeeper',
      plane: 'steward',
      action: 'steward.nightly_housekeeping',
      metadata: {
        expired: Number(expiredRes.changes),
        decayed: decayedClaims,
        pruned_noise: prunedNoiseClaims,
        deduplicated: deduplicatedClaims,
        demoted_core: demotedCoreClaims,
        pruned_pinned_facts: prunedPinnedFacts,
        cleaned_streams: Number(streamRes.changes),
        cleaned_invites: Number(inviteExpireRes.changes) + Number(inviteDeleteRes.changes),
        purged_trash_items: purgedTrashItems,
        cleaned_thread_inbox: cleanedThreadInboxRows,
        cleaned_agent_messages: cleanedAgentMessagesRows,
        expired_paused_subagents: expiredPausedSubagents,
      },
      timestamp: nowIso,
    });

    return {
      expiredClaims: Number(expiredRes.changes),
      decayedClaims,
      prunedNoiseClaims,
      deduplicatedClaims,
      demotedCoreClaims,
      prunedPinnedFacts,
      cleanedStreams: Number(streamRes.changes),
      cleanedInvites: Number(inviteExpireRes.changes) + Number(inviteDeleteRes.changes),
      purgedTrashItems,
      cleanedThreadInboxRows,
      cleanedAgentMessagesRows,
      expiredPausedSubagents,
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
  purgeLibraryPosterCache(input.dataDir, { itemIds: dbStats.expiredTrashItemIds });

  // Non-blocking passive WAL checkpoint & query planner optimization outside transaction
  // (graceful shutdown and backup restore retain TRUNCATE for full WAL compaction).
  input.db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA optimize;');

  const activeProtection = getActiveWorkspaceRunProtection(input.db);
  const sharedPruned = pruneSharedWorkspaceEphemera({
    dataDir: input.dataDir,
    nowMs,
    taskTtlMs,
    scratchTtlMs,
    protection: activeProtection,
    dryRun: false,
  });

  let deletedTaskDirs = 0;
  const tasksRoot = join(input.dataDir, 'tasks');
  if (existsSync(tasksRoot)) {
    const activeRunIds = activeProtection.runIds;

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
    deletedWorkspaceRunDirs: sharedPruned.deletedWorkspaceRunDirs,
    deletedScratchToolOutputs: sharedPruned.deletedScratchToolOutputs,
    deletedScratchMediaFiles: sharedPruned.deletedScratchMediaFiles,
    cleanedThreadInboxRows: dbStats.cleanedThreadInboxRows,
    cleanedAgentMessagesRows: dbStats.cleanedAgentMessagesRows,
    expiredPausedSubagents: dbStats.expiredPausedSubagents,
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
