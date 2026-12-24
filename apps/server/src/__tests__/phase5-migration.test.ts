import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/index.js';

const NOW = '2026-12-21T00:00:00.000Z';

describe('ADR-0071 Phase 5 migration 0041_runner_devices', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('applies 0001→0041 preserving legacy run rows/rowids and enforcing runner/runs invariants', () => {
    const migrationsSource = join(process.cwd(), 'src/db/migrations');
    const temp = mkdtempSync(join(tmpdir(), 'ailora-0041-test-'));
    tempDirs.push(temp);
    const migrationsDir = join(temp, 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
    const allMigrations = readdirSync(migrationsSource)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    expect(allMigrations.some((name) => name.startsWith('0041_'))).toBe(true);
    expect(allMigrations.some((name) => name.startsWith('0042_'))).toBe(true);
    expect(allMigrations.some((name) => name.startsWith('0043_'))).toBe(true);
    for (const name of allMigrations) {
      if (
        name.startsWith('0041_') ||
        name.startsWith('0042_') ||
        name.startsWith('0043_') ||
        name.startsWith('0044_') ||
        name.startsWith('0045_') ||
        name.startsWith('0046_') ||
        name.startsWith('0047_')
      )
        continue;
      copyFileSync(join(migrationsSource, name), join(migrationsDir, name));
    }

    const db = new DatabaseSync(':memory:');
    try {
      runMigrations(db, migrationsDir);
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0040');

      db.prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thread_p5', 'branch', 'Phase 5', 0, ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           goal_base_rev, created_at, updated_at
         ) VALUES ('run_legacy_codex', 'thread_p5', 'idem_codex', 'tr_codex', '旧 ACP 任务', 'react',
                   'failed', 'codex', 0, ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           created_at, updated_at
         ) VALUES ('run_legacy_builtin', 'thread_p5', 'idem_builtin', 'tr_builtin', '内置任务', 'sop',
                   'completed', 'builtin', ?, ?)`,
      ).run(NOW, NOW);
      const before = db
        .prepare('SELECT id, rowid, worker_adapter, goal_base_rev FROM runs ORDER BY rowid')
        .all() as Array<{
        id: string;
        rowid: number;
        worker_adapter: string;
        goal_base_rev: number | null;
      }>;
      expect(before).toHaveLength(2);
      const activeBefore = db.prepare('SELECT run_id FROM v_active_runs ORDER BY run_id').all();
      expect(activeBefore).toEqual([{ run_id: 'run_legacy_codex' }]);

      copyFileSync(
        join(migrationsSource, '0041_runner_devices.sql'),
        join(migrationsDir, '0041_runner_devices.sql'),
      );
      runMigrations(db, migrationsDir);
      expect(runMigrations(db, migrationsDir)).toEqual([]);

      expect(
        (
          db
            .prepare("SELECT version, sha256 FROM schema_migrations WHERE version = '0041'")
            .get() as { version: string; sha256: string } | undefined
        )?.version,
      ).toBe('0041');
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0041');

      // Existing rows, rowids, defaults and legacy worker_adapter values are preserved.
      const after = db
        .prepare(
          'SELECT id, rowid, worker_adapter, goal_base_rev, runner_device_id FROM runs ORDER BY rowid',
        )
        .all() as Array<{
        id: string;
        rowid: number;
        worker_adapter: string;
        goal_base_rev: number | null;
        runner_device_id: string | null;
      }>;
      expect(after).toEqual(before.map((row) => ({ ...row, runner_device_id: null })));
      expect(db.prepare('SELECT run_id FROM v_active_runs ORDER BY run_id').all()).toEqual(
        activeBefore,
      );
      const runColumns = db
        .prepare('SELECT name, "notnull" AS nn FROM pragma_table_info(\'runs\') ORDER BY cid')
        .all() as Array<{ name: string; nn: number }>;
      expect(runColumns).toHaveLength(46);
      expect(runColumns.at(-1)).toEqual({ name: 'runner_device_id', nn: 0 });
      expect(runColumns.at(-2)?.name).toBe('goal_base_rev');
      const vActiveColumns = db
        .prepare("SELECT name FROM pragma_table_info('v_active_runs') ORDER BY cid")
        .all() as Array<{ name: string }>;
      expect(vActiveColumns.map((c) => c.name)).toEqual([
        'run_id',
        'thread_id',
        'title',
        'mode',
        'worker_adapter',
        'status',
        'current_round',
        'max_rounds',
        'max_cost_usd',
        'timeout_ms',
        'acceptance_criteria_json',
        'lease_owner',
        'lease_expires_at',
        'created_at',
        'updated_at',
        'step_count',
        'last_step_at',
        'latest_checkpoint_id',
        'latest_checkpoint_at',
      ]);
      const indexNames = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexNames).toEqual([
        'idx_runs_goal',
        'idx_runs_parent',
        'idx_runs_route_metrics',
        'idx_runs_routine',
        'idx_runs_runner_device',
        'idx_runs_status',
      ]);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type IN ('view','trigger') AND name IN ('v_run_cost','trg_audit_logs_no_update','trg_audit_logs_no_delete','trg_thread_episodes_no_update','trg_thread_episodes_no_direct_delete') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'trg_audit_logs_no_delete' },
        { name: 'trg_audit_logs_no_update' },
        { name: 'trg_thread_episodes_no_direct_delete' },
        { name: 'trg_thread_episodes_no_update' },
        { name: 'v_run_cost' },
      ]);

      // runner_permission_requests is intentionally absent.
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE name = 'runner_permission_requests'",
          )
          .get(),
      ).toEqual({ cnt: 0 });

      // 'a2a' accepted; legacy values still accepted; unknown rejected.
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           created_at, updated_at
         ) VALUES ('run_a2a', 'thread_p5', 'idem_a2a', 'tr_a2a', 'A2A 任务', 'react',
                   'running', 'a2a', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           created_at, updated_at
         ) VALUES ('run_acp', 'thread_p5', 'idem_acp', 'tr_acp', 'ACP 任务', 'react',
                   'completed', 'acp', ?, ?)`,
      ).run(NOW, NOW);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
               created_at, updated_at
             ) VALUES ('run_bad', 'thread_p5', 'idem_bad', 'tr_bad', '坏任务', 'react',
                       'queued', 'unknown', ?, ?)`,
          )
          .run(NOW, NOW),
      ).toThrow();

      // runner_devices STRICT constraints + uniqueness.
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (
               id, display_name, token_hash, profiles_json, allowed_workspaces_json,
               capabilities_json, paired_at, created_at
             ) VALUES ('dev_bad_json', 'Bad', ?, 'not-json', '[]', '{}', ?, ?)`,
          )
          .run('h'.repeat(64), NOW, NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (
               id, display_name, token_hash, profiles_json, allowed_workspaces_json,
               capabilities_json, paired_at, created_at
             ) VALUES ('dev_short_hash', 'Bad', 'short', '[]', '[]', '{}', ?, ?)`,
          )
          .run(NOW, NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (
               id, display_name, token_hash, profiles_json, allowed_workspaces_json,
               capabilities_json, paired_at, created_at
             ) VALUES ('dev_blank', '   ', ?, '[]', '[]', '{}', ?, ?)`,
          )
          .run('i'.repeat(64), NOW, NOW),
      ).toThrow();
      const profileJson = JSON.stringify([
        {
          id: 'p',
          display_name: 'Profile',
          runtime_kind: 'acp',
          capabilities: [],
          tool_families: [],
        },
      ]);
      db.prepare(
        `INSERT INTO runner_devices (
           id, display_name, token_hash, profiles_json, allowed_workspaces_json,
           capabilities_json, paired_at, created_at
         ) VALUES ('dev_ok', '我的电脑', ?, ?, '["D:\\\\work"]', '{}', ?, ?)`,
      ).run('a'.repeat(64), profileJson, NOW, NOW);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (
               id, display_name, token_hash, profiles_json, allowed_workspaces_json,
               capabilities_json, paired_at, created_at
             ) VALUES ('dev_dup_hash', '重复', ?, '[]', '[]', '{}', ?, ?)`,
          )
          .run('a'.repeat(64), NOW, NOW),
      ).toThrow();
      expect(() =>
        db.prepare("UPDATE runner_devices SET profiles_json = '{}' WHERE id = 'dev_ok'").run(),
      ).toThrow();

      // runner_pairing_codes STRICT constraints.
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_pairing_codes (code_hash, expires_at, created_at)
             VALUES ('short', ?, ?)`,
          )
          .run(NOW, NOW),
      ).toThrow();
      db.prepare(
        `INSERT INTO runner_pairing_codes (code_hash, expires_at, created_at)
         VALUES (?, ?, ?)`,
      ).run('c'.repeat(64), NOW, NOW);
      db.prepare(
        `INSERT INTO runner_pairing_codes (code_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?)`,
      ).run('d'.repeat(64), NOW, NOW, NOW);

      // runner_device_id FK: invalid target rejected, valid attaches, deleting device SET NULL.
      expect(() =>
        db.prepare("UPDATE runs SET runner_device_id = 'dev_missing' WHERE id = 'run_a2a'").run(),
      ).toThrow();
      db.prepare("UPDATE runs SET runner_device_id = 'dev_ok' WHERE id = 'run_a2a'").run();
      expect(db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_a2a'").get()).toEqual({
        runner_device_id: 'dev_ok',
      });
      expect(
        db.prepare('SELECT COUNT(*) AS cnt FROM v_active_runs WHERE run_id = ?').get('run_a2a'),
      ).toEqual({ cnt: 1 });
      // Explicit unlink is the required backup/restore/Day-0 ordering.
      db.prepare(
        'UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL',
      ).run();
      db.prepare("DELETE FROM runner_devices WHERE id = 'dev_ok'").run();
      expect(db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_a2a'").get()).toEqual({
        runner_device_id: null,
      });

      // ON DELETE SET NULL also holds if a future caller deletes directly.
      db.prepare(
        `INSERT INTO runner_devices (
           id, display_name, token_hash, profiles_json, allowed_workspaces_json,
           capabilities_json, paired_at, created_at
         ) VALUES ('dev_ok2', '第二台', ?, '[]', '[]', '{}', ?, ?)`,
      ).run('b'.repeat(64), NOW, NOW);
      db.prepare("UPDATE runs SET runner_device_id = 'dev_ok2' WHERE id = 'run_a2a'").run();
      db.prepare("DELETE FROM runner_devices WHERE id = 'dev_ok2'").run();
      expect(db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_a2a'").get()).toEqual({
        runner_device_id: null,
      });

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      db.close();
    }
  });
});
