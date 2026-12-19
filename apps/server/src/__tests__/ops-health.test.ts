import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DISK_CRIT_PCT, DISK_WARN_PCT } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  computeDiskUsagePct,
  defaultDiskUsedRatio,
  diskStateForPct,
  getDiskHealth,
  getEntropyMetrics,
  getSqliteFileMetrics,
  getWorkspaceStorageStats,
  LitestreamStatusProbe,
  parseLitestreamLagSec,
  runNightlyHousekeeping,
  workspaceDatabasePaths,
} from '../steward/index.js';

describe('Phase 5 operational health metrics (ADR-0068)', () => {
  it('computes disk thresholds from one shared 80/90 module with injected statfs and unknown fallback', () => {
    expect(DISK_WARN_PCT).toBe(80);
    expect(DISK_CRIT_PCT).toBe(90);
    expect(getDiskHealth('/data', { statfsFn: () => ({ blocks: 100, bavail: 21 }) })).toEqual({
      usage_pct: 79,
      warn_pct: 80,
      crit_pct: 90,
      state: 'ok',
    });
    expect(getDiskHealth('/data', { statfsFn: () => ({ blocks: 100, bavail: 20 }) })).toMatchObject(
      {
        usage_pct: 80,
        state: 'warn',
      },
    );
    expect(getDiskHealth('/data', { statfsFn: () => ({ blocks: 100, bavail: 10 }) })).toMatchObject(
      {
        usage_pct: 90,
        state: 'crit',
      },
    );
    // Values that round to the threshold use the displayed percentage for `state` too.
    expect(
      getDiskHealth('/data', { statfsFn: () => ({ blocks: 100_000, bavail: 20_001 }) }),
    ).toMatchObject({ usage_pct: 80, state: 'warn' });
    expect(
      getDiskHealth('/data', { statfsFn: () => ({ blocks: 100_000, bavail: 20_006 }) }),
    ).toMatchObject({ usage_pct: 79.99, state: 'ok' });
    expect(
      getDiskHealth('/data', { statfsFn: () => ({ blocks: 100_000, bavail: 10_001 }) }),
    ).toMatchObject({ usage_pct: 90, state: 'crit' });
    expect(
      getDiskHealth('/data', {
        statfsFn: () => {
          throw new Error('statfs unavailable');
        },
      }),
    ).toEqual({ usage_pct: null, warn_pct: 80, crit_pct: 90, state: 'unknown' });
    expect(computeDiskUsagePct('/data', () => ({ blocks: 0, bavail: 0 }))).toBeNull();
    expect(diskStateForPct(undefined)).toBe('unknown');
    expect(defaultDiskUsedRatio(process.cwd())).toBeGreaterThanOrEqual(0);
  });

  it('parses Litestream lag from JSON/Prometheus and reports unconfigured/unreachable probes honestly', async () => {
    expect(parseLitestreamLagSec('{"lag_sec":12.5}')).toBe(12.5);
    expect(parseLitestreamLagSec('  ')).toBeNull();
    expect(parseLitestreamLagSec('{bad json')).toBeNull();
    expect(parseLitestreamLagSec('litestream_replication_lag_seconds{db="/x"} 3.75\n')).toBe(3.75);
    expect(parseLitestreamLagSec('litestream_lag_seconds 0\n')).toBe(0);
    expect(parseLitestreamLagSec('litestream_sync_count 10\n')).toBeNull();

    const unconfigured = new LitestreamStatusProbe(undefined);
    unconfigured.start();
    expect(await unconfigured.refresh()).toEqual({ configured: false, lag_sec: null });
    unconfigured.stop();

    const logs: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
    const probe = new LitestreamStatusProbe('http://litestream:9090/metrics', {
      intervalMs: 0,
      timeoutMs: 1_000,
      onLog: (level, fields, message) => logs.push({ level, message, fields }),
      fetchFn: async () => new Response('litestream_replica_lag_seconds 4.2\n', { status: 200 }),
    });
    expect(await probe.refresh()).toEqual({ configured: true, lag_sec: 4.2 });
    expect(probe.snapshot).toEqual({ configured: true, lag_sec: 4.2 });
    expect(logs.at(-1)?.message).toBe('litestream.probe_complete');
    expect(logs.at(-1)?.level).toBe('info');

    const failureLogs: Array<Record<string, unknown>> = [];
    const unreachable = new LitestreamStatusProbe(
      'http://user:secret-pass@litestream:9090/metrics?token=leak-me',
      {
        intervalMs: 0,
        onLog: (_level, fields) => failureLogs.push(fields),
        fetchFn: async () => {
          throw new Error(
            'connect ECONNREFUSED http://user:secret-pass@litestream:9090/metrics?token=leak-me',
          );
        },
      },
    );
    expect(await unreachable.refresh()).toEqual({ configured: false, lag_sec: null });
    expect(failureLogs.at(-1)).toMatchObject({ error_name: 'Error' });
    expect(JSON.stringify(failureLogs)).not.toContain('secret-pass');
    expect(JSON.stringify(failureLogs)).not.toContain('leak-me');
    expect(JSON.stringify(failureLogs)).not.toContain('http://');

    const badStatus = new LitestreamStatusProbe('http://litestream:9090/metrics', {
      intervalMs: 0,
      fetchFn: async () => new Response('unavailable', { status: 500 }),
    });
    expect(await badStatus.refresh()).toEqual({ configured: false, lag_sec: null });

    const unparsed = new LitestreamStatusProbe('http://litestream:9090/metrics', {
      intervalMs: 0,
      fetchFn: async () => new Response('litestream_sync_count 3\n', { status: 200 }),
    });
    expect(await unparsed.refresh()).toEqual({ configured: true, lag_sec: null });
  });

  it('fixes the housekeeping database path and protects the sandbox package cache during cleanup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ops-health-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const { dbPath, walPath } = workspaceDatabasePaths(dir);
      mkdirSync(dirname(dbPath), { recursive: true });
      writeFileSync(dbPath, Buffer.alloc(123));
      writeFileSync(walPath, Buffer.alloc(7));
      // A stray legacy file at the old wrong path must not be counted as the live database.
      writeFileSync(join(dir, 'ailora.db'), Buffer.alloc(999));

      expect(getWorkspaceStorageStats(dir).databaseBytes).toBe(130);
      expect(getSqliteFileMetrics(dir)).toEqual({ database_bytes: 123, wal_bytes: 7 });
      expect(getEntropyMetrics(db, dir).walBytes).toBe(7);

      mkdirSync(join(dir, 'library'), { recursive: true });
      writeFileSync(join(dir, 'library', 'legacy.html'), Buffer.alloc(5));
      mkdirSync(join(dir, 'bundles', 'bnd-test', 'blobs'), { recursive: true });
      writeFileSync(join(dir, 'bundles', 'bnd-test', 'blobs', 'abc'), Buffer.alloc(11));
      expect(getWorkspaceStorageStats(dir).libraryBytes).toBe(16);
      expect(getEntropyMetrics(db, dir).libraryBytes).toBe(16);
      expect(getEntropyMetrics(db, dir).trashBytes).toBe(16);

      mkdirSync(join(dir, 'cache', 'packages'), { recursive: true });
      writeFileSync(join(dir, 'cache', 'packages', 'keep.tgz'), 'keep');
      mkdirSync(join(dir, 'cache', 'web'), { recursive: true });
      writeFileSync(join(dir, 'cache', 'web', 'tmp.json'), '{}');

      const dry = runNightlyHousekeeping({
        db,
        dataDir: dir,
        dryRun: true,
        diskUsedRatioFn: () => 0.85,
      });
      expect(dry.clearedCacheEntries).toBe(1);
      expect(dry.writeProtected).toBe(false);

      const real = runNightlyHousekeeping({
        db,
        dataDir: dir,
        diskUsedRatioFn: () => 0.85,
      });
      expect(real.clearedCacheEntries).toBe(1);
      expect(existsSync(join(dir, 'cache', 'web'))).toBe(false);
      expect(existsSync(join(dir, 'cache', 'packages', 'keep.tgz'))).toBe(true);

      const crit = runNightlyHousekeeping({
        db,
        dataDir: dir,
        dryRun: true,
        diskUsedRatioFn: () => 0.9,
      });
      expect(crit.writeProtected).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
