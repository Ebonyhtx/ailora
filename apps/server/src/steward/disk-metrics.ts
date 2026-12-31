import { existsSync, lstatSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import {
  DISK_CRIT_PCT,
  DISK_WARN_PCT,
  SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
  SHARED_WORKSPACE_ROOT_DIR,
  SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
  type DiskHealth,
  type DiskState,
} from '@ailora/protocol';

export interface StatFsSnapshot {
  readonly blocks: number;
  readonly bavail: number;
}

export type StatFsFn = (targetPath: string) => StatFsSnapshot;

export interface SharedWorkspaceDiskMetrics {
  readonly total_bytes: number;
  readonly projects_bytes: number;
  readonly files_bytes: number;
  readonly tools_bytes: number;
  readonly goals_bytes: number;
  readonly agents_bytes: number;
  readonly runs_bytes: number;
  readonly scratch_tool_outputs_bytes: number;
  readonly scratch_media_bytes: number;
  readonly scratch_total_bytes: number;
}

function measureDirBytesNoFollow(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const rootStat = lstatSync(dirPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      const child = join(dirPath, ent.name);
      try {
        const st = lstatSync(child);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          total += measureDirBytesNoFollow(child);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {
        // Ignore transient unreadable entries cleanly.
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/** Measures `<dataDir>/workspace/` total and per-subdirectory disk usage without following symlinks. */
export function getSharedWorkspaceDiskMetrics(dataDir: string): SharedWorkspaceDiskMetrics {
  const wsRoot = join(dataDir, SHARED_WORKSPACE_ROOT_DIR);
  const projects_bytes = measureDirBytesNoFollow(join(wsRoot, 'projects'));
  const files_bytes = measureDirBytesNoFollow(join(wsRoot, 'files'));
  const tools_bytes = measureDirBytesNoFollow(join(wsRoot, 'tools'));
  const goals_bytes = measureDirBytesNoFollow(join(wsRoot, 'goals'));
  const agents_bytes = measureDirBytesNoFollow(join(wsRoot, 'agents'));
  const runs_bytes = measureDirBytesNoFollow(join(wsRoot, 'runs'));
  const scratch_tool_outputs_bytes = measureDirBytesNoFollow(
    join(wsRoot, SHARED_WORKSPACE_TOOL_OUTPUTS_REL),
  );
  const scratch_media_bytes = measureDirBytesNoFollow(
    join(wsRoot, SHARED_WORKSPACE_MEDIA_SCRATCH_REL),
  );
  const scratch_total_bytes = measureDirBytesNoFollow(join(wsRoot, '.scratch'));
  const total_bytes = measureDirBytesNoFollow(wsRoot);
  return {
    total_bytes,
    projects_bytes,
    files_bytes,
    tools_bytes,
    goals_bytes,
    agents_bytes,
    runs_bytes,
    scratch_tool_outputs_bytes,
    scratch_media_bytes,
    scratch_total_bytes,
  };
}

const defaultStatFs: StatFsFn = (targetPath) => {
  const st = statfsSync(targetPath);
  return { blocks: st.blocks, bavail: st.bavail };
};

/** Shared data-directory layout so housekeeping, diagnostics and restore tooling agree. */
export function workspaceDatabasePaths(dataDir: string): {
  readonly dbPath: string;
  readonly walPath: string;
  readonly shmPath: string;
} {
  const dataSubdir = join(dataDir, 'data');
  return {
    dbPath: join(dataSubdir, 'ailora.db'),
    walPath: join(dataSubdir, 'ailora.db-wal'),
    shmPath: join(dataSubdir, 'ailora.db-shm'),
  };
}

export function computeDiskUsagePct(
  dataDir: string,
  statfsFn: StatFsFn = defaultStatFs,
): number | null {
  try {
    const st = statfsFn(dataDir);
    if (!st || !Number.isFinite(st.blocks) || st.blocks <= 0) return null;
    const used = st.blocks - st.bavail;
    if (!Number.isFinite(used)) return null;
    const pct = (used / st.blocks) * 100;
    return Math.min(100, Math.max(0, pct));
  } catch {
    return null;
  }
}

export function diskStateForPct(usagePct: number | null | undefined): DiskState {
  if (usagePct === null || usagePct === undefined || !Number.isFinite(usagePct)) return 'unknown';
  if (usagePct >= DISK_CRIT_PCT) return 'crit';
  if (usagePct >= DISK_WARN_PCT) return 'warn';
  return 'ok';
}

export function getDiskHealth(
  dataDir: string,
  options: { readonly statfsFn?: StatFsFn | undefined } = {},
): DiskHealth {
  const raw = computeDiskUsagePct(dataDir, options.statfsFn);
  const rounded = raw === null ? null : Math.round(raw * 100) / 100;
  return {
    usage_pct: rounded,
    warn_pct: DISK_WARN_PCT,
    crit_pct: DISK_CRIT_PCT,
    // Use the same displayed precision for the threshold decision so 79.999% cannot report
    // usage_pct=80 with state=ok.
    state: diskStateForPct(rounded),
  };
}

export function getSqliteFileMetrics(dataDir: string): {
  readonly database_bytes: number;
  readonly wal_bytes: number;
} {
  const { dbPath, walPath } = workspaceDatabasePaths(dataDir);
  return {
    database_bytes: existsSync(dbPath) ? statSync(dbPath).size : 0,
    wal_bytes: existsSync(walPath) ? statSync(walPath).size : 0,
  };
}

/** Housekeeping's 0..1 ratio view backed by the same thresholds/statfs calculation. */
export function defaultDiskUsedRatio(dataDir: string): number {
  const pct = computeDiskUsagePct(dataDir);
  return pct === null ? 0 : pct / 100;
}
