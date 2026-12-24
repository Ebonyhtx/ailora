import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/index.js';

const NOW = '2026-12-20T00:00:00.000Z';

describe('ADR-0072 Phase 4 migration 0040_goal_workspaces', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('applies 0001→0040 preserving legacy rows, migrating board state once, and enforcing workspace/CAS/app_kv invariants', () => {
    const migrationsSource = join(process.cwd(), 'src/db/migrations');
    const temp = mkdtempSync(join(tmpdir(), 'ailora-0040-test-'));
    tempDirs.push(temp);
    const migrationsDir = join(temp, 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
    const allMigrations = readdirSync(migrationsSource)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    expect(allMigrations.some((name) => name.startsWith('0040_'))).toBe(true);
    for (const name of allMigrations) {
      if (
        name.startsWith('0040_') ||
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
      ).toBe('0039');

      db.prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thread_branch', 'branch', '临时对话', 0, ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
         ) VALUES ('run_legacy', 'thread_branch', 'idem_legacy', 'tr_legacy', '旧任务', 'react',
                   'completed', ?, ?)`,
      ).run(NOW, NOW);
      const runRowid = (
        db.prepare("SELECT rowid FROM runs WHERE id = 'run_legacy'").get() as { rowid: number }
      ).rowid;

      const legacyConfig =
        '{"html":"<p>legacy app</p>","state":{"normal":{"a":1},"overflow":1e999,' +
        '"dup":"first","dup":"second",' +
        `${JSON.stringify('k'.repeat(130))}:"too-long-key",` +
        '"bad\\u0000key":"nul-key","huge":' +
        `${JSON.stringify('x'.repeat(530 * 1024))}}}`;
      db.prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
         ) VALUES ('brd_legacy', 'legacy-app', '旧应用', 'check', 'html_app', 1, 0, ?, ?, ?)`,
      ).run(legacyConfig, NOW, NOW);
      db.prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
         ) VALUES ('brd_bad', 'bad-app', '坏应用', 'check', 'html_app', 1, 1, '{not-json', ?, ?)`,
      ).run(NOW, NOW);

      db.prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_parent', 'goal', NULL, '父目标', 'active', 'thread_main', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
           next_run_at, thread_id, goal_id, created_at
         ) VALUES ('rtn_legacy', '旧约定', '0 8 * * *', 'sop.agent.task', '{"kind":"agent"}',
                   'run_once', 1, ?, 'thread_main', 'gol_parent', ?)`,
      ).run(NOW, NOW);

      const threadRowidsBefore = db
        .prepare('SELECT id, rowid FROM threads ORDER BY id')
        .all() as Array<{ id: string; rowid: number }>;
      const boardConfigBefore = (
        db.prepare("SELECT config_json FROM boards WHERE id = 'brd_legacy'").get() as {
          config_json: string;
        }
      ).config_json;

      copyFileSync(
        join(migrationsSource, '0040_goal_workspaces.sql'),
        join(migrationsDir, '0040_goal_workspaces.sql'),
      );
      runMigrations(db, migrationsDir);
      expect(runMigrations(db, migrationsDir)).toEqual([]);

      expect(
        (
          db
            .prepare("SELECT version, sha256 FROM schema_migrations WHERE version = '0040'")
            .get() as { version: string; sha256: string } | undefined
        )?.version,
      ).toBe('0040');
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0040');

      // Threads/rowids preserved; workspace kind accepted; 0037 episode triggers survive.
      expect(db.prepare('SELECT id, rowid FROM threads ORDER BY id').all()).toEqual(
        threadRowidsBefore,
      );
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_ws_legacy', 'workspace', '隐藏工作区', ?, ?)`,
      ).run(NOW, NOW);
      expect(db.prepare("SELECT kind FROM threads WHERE id = 'thr_ws_legacy'").get()).toEqual({
        kind: 'workspace',
      });
      expect(() =>
        db
          .prepare(
            `INSERT INTO threads (id, kind, title, created_at, updated_at)
             VALUES ('thr_bad_kind', 'hidden', '坏类型', ?, ?)`,
          )
          .run(NOW, NOW),
      ).toThrow();
      const episodeTriggers = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'trigger'
             AND name IN ('trg_thread_episodes_no_update','trg_thread_episodes_no_direct_delete')
           ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      expect(episodeTriggers.map((row) => row.name)).toEqual([
        'trg_thread_episodes_no_direct_delete',
        'trg_thread_episodes_no_update',
      ]);

      // runs not rebuilt; goal_base_rev additive and checked.
      expect(
        (
          db.prepare("SELECT rowid FROM runs WHERE id = 'run_legacy'").get() as {
            rowid: number;
          }
        ).rowid,
      ).toBe(runRowid);
      expect(() =>
        db.prepare("UPDATE runs SET goal_base_rev = -1 WHERE id = 'run_legacy'").run(),
      ).toThrow();
      db.prepare("UPDATE runs SET goal_base_rev = 0 WHERE id = 'run_legacy'").run();

      // Workspace thread ownership triggers and ON DELETE SET NULL.
      db.prepare(
        "UPDATE goals SET workspace_thread_id = 'thr_ws_legacy' WHERE id = 'gol_parent'",
      ).run();
      expect(() =>
        db
          .prepare(
            `INSERT INTO boards (
               id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json,
               created_at, updated_at, workspace_thread_id
             ) VALUES ('brd_share', 'share', '共享', 'check', 'html_app', 1, 0, '{}', ?, ?, 'thr_ws_legacy')`,
          )
          .run(NOW, NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare("UPDATE goals SET workspace_thread_id = 'thread_main' WHERE id = 'gol_parent'")
          .run(),
      ).toThrow();
      expect(() =>
        db.prepare("UPDATE threads SET kind = 'branch' WHERE id = 'thr_ws_legacy'").run(),
      ).toThrow();
      db.prepare("DELETE FROM threads WHERE id = 'thr_ws_legacy'").run();
      expect(
        db.prepare("SELECT workspace_thread_id FROM goals WHERE id = 'gol_parent'").get(),
      ).toEqual({ workspace_thread_id: null });

      // Legacy board state copied once into app_kv; frozen archive byte-identical.
      expect(
        (
          db.prepare("SELECT config_json FROM boards WHERE id = 'brd_legacy'").get() as {
            config_json: string;
          }
        ).config_json,
      ).toBe(boardConfigBefore);
      const kvRows = db
        .prepare(
          "SELECT key, value_json, data_class, bytes, version FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_legacy' ORDER BY key",
        )
        .all() as Array<{
        key: string;
        value_json: string;
        data_class: string;
        bytes: number;
        version: number;
      }>;
      const kvByKey = new Map(kvRows.map((row) => [row.key, row]));
      expect([...kvByKey.keys()]).toEqual(['dup', 'huge', 'normal', 'overflow']);
      expect(kvByKey.get('dup')).toMatchObject({
        value_json: '"second"',
        data_class: 'user_data',
        version: 1,
      });
      expect(kvByKey.get('normal')?.value_json).toBe('{"a":1}');
      expect(kvByKey.get('overflow')?.value_json).toBe('9.0e+999');
      expect(kvByKey.get('huge')?.bytes).toBe(530 * 1024 + 2);
      expect(
        db.prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_id = 'brd_bad'").get(),
      ).toEqual({ cnt: 0 });
      const report = JSON.parse(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'migration_0040_report'").get() as {
            value: string;
          }
        ).value,
      ) as Record<string, number>;
      expect(report).toMatchObject({
        board_state_rows_migrated: 4,
        board_state_duplicate_keys_collapsed: 1,
        board_state_keys_skipped: 2,
        goal_workspaces: 0,
        workspace_threads: 0,
      });

      // app_kv constraints.
      expect(() =>
        db
          .prepare(
            `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
             VALUES ('other', 'x', 'k', '1', 'user_data', 1, 1, ?)`,
          )
          .run(NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
             VALUES ('goal', 'gol_parent', 'bad', 'not-json', 'user_data', 1, 1, ?)`,
          )
          .run(NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
             VALUES ('goal', 'gol_parent', '${'k'.repeat(129)}', '1', 'user_data', 1, 1, ?)`,
          )
          .run(NOW),
      ).toThrow();

      // Goal CAS metadata triggers/FKs: head, parent, immutable head revision, cascade.
      db.prepare(
        `INSERT INTO goal_workspace_revisions
           (goal_id, rev, parent_rev, manifest_json, message_md, created_by_run_id, created_at)
         VALUES ('gol_parent', 1, NULL, '{"files":[]}', 'rev1', 'run_legacy', ?)`,
      ).run(NOW);
      expect(() =>
        db
          .prepare(
            "INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES ('gol_parent', 2, ?)",
          )
          .run(NOW),
      ).toThrow();
      db.prepare(
        "INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES ('gol_parent', 1, ?)",
      ).run(NOW);
      expect(() =>
        db
          .prepare(
            `INSERT INTO goal_workspace_revisions
               (goal_id, rev, parent_rev, manifest_json, created_at)
             VALUES ('gol_parent', 2, 99, '{}', ?)`,
          )
          .run(NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare("DELETE FROM goal_workspace_revisions WHERE goal_id = 'gol_parent' AND rev = 1")
          .run(),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
             VALUES ('gol_parent', 1, 'a' || char(0) || 'b', ?, 1, ?)`,
          )
          .run('a'.repeat(64), NOW),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
             VALUES ('gol_parent', 1, 'a.txt', 'ABC', 1, ?)`,
          )
          .run(NOW),
      ).toThrow();
      db.prepare(
        `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
         VALUES ('gol_parent', 1, 'a.txt', ?, 6, ?)`,
      ).run('a'.repeat(64), NOW);

      // Simulated lifecycle: workspace run is reparented before the workspace thread is deleted.
      expect(() =>
        db
          .prepare("UPDATE goals SET workspace_thread_id = 'thr_ws_new' WHERE id = 'gol_parent'")
          .run(),
      ).toThrow();
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_ws_new', 'workspace', '目标工作区', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        "UPDATE goals SET workspace_thread_id = 'thr_ws_new' WHERE id = 'gol_parent'",
      ).run();
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, goal_id, created_at, updated_at
         ) VALUES ('run_ws_hist', 'thr_ws_new', 'idem_ws_hist', 'tr_ws_hist', '工作区运行', 'react',
                   'completed', 'gol_parent', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO library_items (
           id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path,
           bytes, created_at
         ) VALUES ('lib_ws', 'run_ws_hist', '成品', 'file', 'text/plain', 'h', 'library/x.txt', 1, ?)`,
      ).run(NOW);
      db.prepare(
        "INSERT INTO messages (id, thread_id, role, content_json, created_at) VALUES ('msg_ws', 'thr_ws_new', 'user', '{\"text\":\"hi\"}', ?)",
      ).run(NOW);
      db.prepare(
        "UPDATE runs SET thread_id = 'thread_branch' WHERE thread_id = 'thr_ws_new'",
      ).run();
      db.prepare("UPDATE goals SET workspace_thread_id = NULL WHERE id = 'gol_parent'").run();
      db.prepare("DELETE FROM threads WHERE id = 'thr_ws_new'").run();
      expect(
        db.prepare("SELECT thread_id, goal_id FROM runs WHERE id = 'run_ws_hist'").get(),
      ).toEqual({ thread_id: 'thread_branch', goal_id: 'gol_parent' });
      expect(
        db.prepare("SELECT source_run_id FROM library_items WHERE id = 'lib_ws'").get(),
      ).toEqual({ source_run_id: 'run_ws_hist' });

      // Goal cascade clears CAS metadata; final consistency checks.
      db.prepare("DELETE FROM goals WHERE id = 'gol_parent'").run();
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM goal_workspaces').get()).toEqual({ cnt: 0 });
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM goal_files').get()).toEqual({ cnt: 0 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      db.close();
    }
  });
});
