import { existsSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DISK_CRIT_PCT, DISK_WARN_PCT, type DiskHealth, type DiskState } from '@ailora/protocol';

export interface StatFsSnapshot {
  readonly blocks: number;
  readonly bavail: number;
}

export type StatFsFn = (targetPath: string) => StatFsSnapshot;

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
