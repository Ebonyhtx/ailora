import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';

describe('apps/server SQLite DB & migrations', () => {
  it('applies initial migration idempotently, seeds system state, and enforces append-only audit_logs', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      const first = runMigrations(db);
      expect(first.map((m) => m.version)).toEqual([
        '0001',
        '0002',
        '0003',
        '0004',
        '0005',
        '0006',
        '0007',
        '0008',
        '0009',
        '0010',
        '0011',
        '0012',
        '0013',
        '0014',
        '0015',
        '0016',
        '0017',
        '0018',
        '0019',
        '0020',
        '0021',
        '0022',
        '0023',
        '0024',
        '0025',
        '0027',
        '0028',
        '0029',
        '0030',
        '0031',
        '0032',
        '0033',
        '0034',
        '0035',
        '0036',
        '0037',
        '0038',
        '0039',
        '0040',
        '0041',
        '0042',
        '0043',
        '0044',
        '0045',
        '0046',
        '0047',
      ]);

      const second = runMigrations(db);
      expect(second).toEqual([]);

      const meta = db.prepare('SELECT key, value FROM system_meta').all() as Array<{
        key: string;
        value: string;
      }>;
      expect(meta.find((r) => r.key === 'schema_version')?.value).toBe('0047');
      const userStateColumns = (
        db.prepare('PRAGMA table_info(user_state)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(userStateColumns).toEqual(['id', 'timezone', 'locale', 'memory_paused', 'updated_at']);
      expect(
        db.prepare('SELECT timezone, locale, memory_paused FROM user_state WHERE id = 1').get(),
      ).toEqual({
        timezone: 'UTC',
        locale: 'zh-CN',
        memory_paused: 0,
      });
      const runColumns = db.prepare('PRAGMA table_info(runs)').all() as Array<{
        name: string;
        dflt_value: string | null;
      }>;
      const agentRoleColumn = runColumns.find((c) => c.name === 'agent_role');
      expect(agentRoleColumn).toBeTruthy();
      expect(agentRoleColumn?.dflt_value).toContain('worker');

      const mainThread = db.prepare("SELECT id, kind FROM threads WHERE kind = 'main'").get() as
        { id: string; kind: string } | undefined;
      expect(mainThread?.id).toBe('thread_main');

      const auditId = withImmediateTx(db, () =>
        appendAuditLog(db, {
          actor: 'test',
          plane: 'db',
          action: 'test.event',
          targetRef: 'thread_main',
        }),
      );

      expect(() =>
        db.prepare("UPDATE audit_logs SET action = 'tampered' WHERE id = ?").run(auditId),
      ).toThrowError(/append-only/);
      expect(() => db.prepare('DELETE FROM audit_logs WHERE id = ?').run(auditId)).toThrowError(
        /append-only/,
      );
    } finally {
      db.close();
    }
  });

  it('creates STRICT action_receipts with closed status/effect constraints and indexes in 0018', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const columns = db.prepare('PRAGMA table_info(action_receipts)').all() as Array<{
        name: string;
        notnull: number;
      }>;
      expect(columns.map((c) => c.name)).toEqual([
        'receipt_id',
        'turn_id',
        'thread_id',
        'tool_name',
        'tool_call_id',
        'status',
        'effect_kind',
        'target_ref',
        'safe_summary_key',
        'run_id',
        'created_at',
      ]);
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'action_receipts'",
        )
        .all() as Array<{ name: string }>;
      expect(
        indexes
          .map((row) => row.name)
          .filter((name) => !name.startsWith('sqlite_autoindex_'))
          .sort(),
      ).toEqual(['idx_action_receipts_thread', 'idx_action_receipts_turn']);
      const insert = db.prepare(
        `INSERT INTO action_receipts (
           receipt_id, turn_id, thread_id, tool_name, tool_call_id, status,
           effect_kind, safe_summary_key, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      expect(() =>
        insert.run(
          'rcpt_1',
          'turn_1',
          'thread_main',
          'tidy_memory',
          'tc_1',
          'ok',
          'memory_tidied',
          'memory_tidied',
          '2026-12-17T00:00:00.000Z',
        ),
      ).not.toThrow();
      expect(() =>
        insert.run(
          'rcpt_2',
          'turn_1',
          'thread_main',
          'tidy_memory',
          'tc_2',
          'skipped',
          'memory_tidied',
          'memory_tidied',
          '2026-12-17T00:00:00.000Z',
        ),
      ).toThrow();
      expect(() =>
        insert.run(
          'rcpt_3',
          'turn_1',
          'thread_main',
          'tidy_memory',
          'tc_3',
          'ok',
          'made_up',
          'memory_tidied',
          '2026-12-17T00:00:00.000Z',
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('backfills 0013 routine.goal_id and run routine/goal links from legacy data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0013-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const fullDir = join(dir, 'migrations');
      mkdirSync(fullDir, { recursive: true });
      const files = readdirSync(sourceDir)
        .filter((name) => /^\d{4}_.+\.sql$/.test(name))
        .sort();
      for (const name of files) {
        if (
          name.startsWith('0013_') ||
          name.startsWith('0020_') ||
          name.startsWith('0021_') ||
          name.startsWith('0023_') ||
          name.startsWith('0024_') ||
          name.startsWith('0025_') ||
          name.startsWith('0028_') ||
          name.startsWith('0031_') ||
          name.startsWith('0039_') ||
          name.startsWith('0040_') ||
          name.startsWith('0041_') ||
          name.startsWith('0042_') ||
          name.startsWith('0043_') ||
          name.startsWith('0044_') ||
          name.startsWith('0045_')
        ) {
          continue;
        }
        writeFileSync(join(fullDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
      }

      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db, fullDir);
        const nowIso = '2026-12-01T00:00:00.000Z';
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO goals (id, kind, parent_id, title, status, created_at, updated_at)
             VALUES ('gol_a', 'goal', NULL, '目标 A', 'active', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO routines
               (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
             VALUES ('rtn_a', '约定 A', '0 8 * * *', 'sop.agent.task', '{}', 'run_once', 1, ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(`UPDATE goals SET routine_id = 'rtn_a' WHERE id = 'gol_a'`).run();

          db.prepare(
            `INSERT INTO goals (id, kind, parent_id, title, status, created_at, updated_at)
             VALUES ('gol_b', 'goal', NULL, '目标 B', 'active', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO routines
               (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
             VALUES ('rtn_b', '约定 B', '0 9 * * *', 'sop.agent.task', ?, 'run_once', 1, ?, ?)`,
          ).run(JSON.stringify({ goal_id: 'gol_b' }), nowIso, nowIso);
          db.prepare(
            `INSERT INTO routines
               (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
             VALUES ('rtn_bad_json', '坏 JSON 约定', '0 9 * * *', 'sop.agent.task', '{not-json', 'run_once', 1, ?, ?)`,
          ).run(nowIso, nowIso);

          for (const [id, key, title] of [
            ['run_a', 'routine:rtn_a:2026-12-01T00:00:00.000Z', 'A 运行'],
            ['run_b', 'routine:rtn_b:manual:abc', 'B 运行'],
            ['run_c', 'manual:other', '手动运行'],
            ['run_d', 'manual:other2', '无目标运行'],
            ['run_e', 'manual:broken-json', '坏元数据运行'],
          ] as const) {
            db.prepare(
              `INSERT INTO runs (
                 id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
               ) VALUES (?, 'thread_main', ?, 'tr_test', ?, 'sop', 'completed', ?, ?)`,
            ).run(id, key, title, nowIso, nowIso);
          }
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES ('run_c', 'task_meta', ?, ?)`,
          ).run(JSON.stringify({ goal_id: 'gol_a' }), nowIso);
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES ('run_d', 'task_meta', ?, ?)`,
          ).run(JSON.stringify({ goal_id: 'gol_missing' }), nowIso);
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES ('run_e', 'task_meta', '{not-json', ?)`,
          ).run(nowIso);
        });

        const migrationSql = readFileSync(join(sourceDir, '0013_watch_routine_links.sql'), 'utf8');
        writeFileSync(join(fullDir, '0013_watch_routine_links.sql'), migrationSql, 'utf8');
        const applied = runMigrations(db, fullDir);
        expect(applied.map((m) => m.version)).toEqual(['0013']);

        const routineLinks = db
          .prepare('SELECT id, goal_id FROM routines ORDER BY id')
          .all() as Array<{ id: string; goal_id: string | null }>;
        expect(routineLinks).toEqual([
          { id: 'rtn_a', goal_id: 'gol_a' },
          { id: 'rtn_b', goal_id: 'gol_b' },
          { id: 'rtn_bad_json', goal_id: null },
        ]);
        const runLinks = db
          .prepare('SELECT id, routine_id, goal_id FROM runs ORDER BY id')
          .all() as Array<{ id: string; routine_id: string | null; goal_id: string | null }>;
        expect(runLinks).toEqual([
          { id: 'run_a', routine_id: 'rtn_a', goal_id: 'gol_a' },
          { id: 'run_b', routine_id: 'rtn_b', goal_id: 'gol_b' },
          { id: 'run_c', routine_id: null, goal_id: 'gol_a' },
          { id: 'run_d', routine_id: null, goal_id: null },
          { id: 'run_e', routine_id: null, goal_id: null },
        ]);
        const meta = db
          .prepare("SELECT value FROM system_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(meta.value).toBe('0013');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('upgrades legacy interruption_budget_daily=12 to 3 via 0015 and defaults agent_role via 0016', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0015-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const fullDir = join(dir, 'migrations');
      mkdirSync(fullDir, { recursive: true });
      const files = readdirSync(sourceDir)
        .filter((name) => /^\d{4}_.+\.sql$/.test(name))
        .sort();
      for (const name of files) {
        if (
          name.startsWith('0015_') ||
          name.startsWith('0016_') ||
          name.startsWith('0017_') ||
          name.startsWith('0018_') ||
          name.startsWith('0020_') ||
          name.startsWith('0021_') ||
          name.startsWith('0024_') ||
          name.startsWith('0025_') ||
          name.startsWith('0028_') ||
          name.startsWith('0036_') ||
          name.startsWith('0039_') ||
          name.startsWith('0040_') ||
          name.startsWith('0041_') ||
          name.startsWith('0042_') ||
          name.startsWith('0043_') ||
          name.startsWith('0044_') ||
          name.startsWith('0045_')
        ) {
          continue;
        }
        writeFileSync(join(fullDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
      }
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db, fullDir);
        withImmediateTx(db, () => {
          db.prepare('UPDATE user_state SET interruption_budget_daily = 12 WHERE id = 1').run();
          db.prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
             ) VALUES ('run_legacy_role', 'thread_main', 'k_legacy_role', 'tr_legacy', 'Legacy', 'react', 'completed', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          ).run();
        });
        for (const name of [
          '0015_attention_budget_default.sql',
          '0016_agent_roles.sql',
          '0017_handoff_verification_acceptance.sql',
          '0018_action_receipts.sql',
        ]) {
          writeFileSync(join(fullDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
        }
        const applied = runMigrations(db, fullDir);
        expect(applied.map((m) => m.version)).toEqual(['0015', '0016', '0017', '0018']);
        const state = db
          .prepare('SELECT interruption_budget_daily FROM user_state WHERE id = 1')
          .get() as { interruption_budget_daily: number };
        expect(state.interruption_budget_daily).toBe(3);
        const legacyRun = db
          .prepare("SELECT agent_role FROM runs WHERE id = 'run_legacy_role'")
          .get() as { agent_role: string };
        expect(legacyRun.agent_role).toBe('worker');
        const legacyRoute = db
          .prepare("SELECT verification_route FROM runs WHERE id = 'run_legacy_role'")
          .get() as { verification_route: string };
        expect(legacyRoute.verification_route).toBe('none');
        const schemaVersion = db
          .prepare("SELECT value FROM system_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(schemaVersion.value).toBe('0018');
        expect(runMigrations(db, fullDir)).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects post-apply edits to shipped SQL migrations and rolls back failed transactions atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-'));
    try {
      const initialSql = readFileSync(
        join(process.cwd(), 'src/db/migrations/0001_initial.sql'),
        'utf8',
      );
      writeFileSync(join(dir, '0001_initial.sql'), initialSql, 'utf8');

      const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
      try {
        runMigrations(db, dir);

        expect(() =>
          withImmediateTx(db, () => {
            appendEventLog(db, {
              eventType: 'settings.updated',
              entityType: 'user_state',
              entityId: '1',
              payload: { locale: 'zh-CN' },
            });
            throw new Error('simulated crash');
          }),
        ).toThrowError('simulated crash');

        const eventCount = db.prepare('SELECT COUNT(*) AS cnt FROM event_log').get() as {
          cnt: number;
        };
        expect(eventCount.cnt).toBe(0);

        expect(() => withImmediateTx(db, () => withImmediateTx(db, () => 'nested'))).toThrowError(
          AiloraError,
        );

        writeFileSync(join(dir, '0001_initial.sql'), `${initialSql}\n-- altered\n`, 'utf8');
        expect(() => runMigrations(db, dir)).toThrowError(AiloraError);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rebuilds runs via 0020 preserving rowid/relations and archives legacy handoffs via 0021', () => {
    const legacyHandoffTable = ['run', 'handoffs'].join('_');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-n1-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const fullDir = join(dir, 'migrations');
      mkdirSync(fullDir, { recursive: true });
      const files = readdirSync(sourceDir)
        .filter((name) => /^\d{4}_.+\.sql$/.test(name))
        .sort();
      for (const name of files) {
        if (
          name.startsWith('0020_') ||
          name.startsWith('0021_') ||
          name.startsWith('0024_') ||
          name.startsWith('0025_') ||
          name.startsWith('0028_') ||
          name.startsWith('0039_') ||
          name.startsWith('0040_') ||
          name.startsWith('0041_') ||
          name.startsWith('0042_') ||
          name.startsWith('0043_') ||
          name.startsWith('0044_') ||
          name.startsWith('0045_')
        ) {
          continue;
        }
        writeFileSync(join(fullDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
      }
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db, fullDir);
        const nowIso = '2026-12-17T08:00:00.000Z';
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
             ) VALUES ('run_keep', 'thread_main', 'k_keep', 'tr_keep', '保留任务', 'react', 'running', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, status, idempotency_key, started_at
             ) VALUES ('stp_keep', 'run_keep', 1, '写文件', 'worker.write', 'running', 'k_step', ?)`,
          ).run(nowIso);
          db.prepare(
            `INSERT INTO ${legacyHandoffTable} (
               id, run_id, thread_id, goal, status, summary_md, content_hash, created_at, updated_at
             ) VALUES ('hof_legacy', 'run_keep', 'thread_main', '旧目标', 'completed', '旧总结', 'h_legacy', ?, ?)`,
          ).run(nowIso, nowIso);
        });
        const rowidBefore = (
          db.prepare("SELECT rowid FROM runs WHERE id = 'run_keep'").get() as { rowid: number }
        ).rowid;

        for (const name of ['0020_run_recovery_state.sql', '0021_legacy_handoff_archive.sql']) {
          writeFileSync(join(fullDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
        }
        const applied = runMigrations(db, fullDir);
        expect(applied.map((m) => m.version)).toEqual(['0020', '0021']);

        const rowidAfter = (
          db.prepare("SELECT rowid FROM runs WHERE id = 'run_keep'").get() as { rowid: number }
        ).rowid;
        expect(rowidAfter).toBe(rowidBefore);
        expect(
          db.prepare("SELECT recovery_state_json, status FROM runs WHERE id = 'run_keep'").get(),
        ).toEqual({ recovery_state_json: '{}', status: 'running' });
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(
          db.prepare("SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = 'run_keep'").get(),
        ).toEqual({ cnt: 1 });
        expect(
          db.prepare("SELECT goal FROM legacy_run_handoffs_archive WHERE id = 'hof_legacy'").get(),
        ).toEqual({ goal: '旧目标' });
        expect(
          db
            .prepare(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${legacyHandoffTable}'`,
            )
            .get(),
        ).toBeUndefined();
        expect(db.prepare('SELECT stage FROM compat_cutover WHERE id = 1').get()).toEqual({
          stage: 'N+1',
        });
        expect(
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get(),
        ).toEqual({ value: '0021' });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('normalizes legacy board kinds and strips dead board config fields in migration 0029', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0029-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (
        name.startsWith('0029_') ||
        name.startsWith('0040_') ||
        name.startsWith('0041_') ||
        name.startsWith('0042_') ||
        name.startsWith('0043_') ||
        name.startsWith('0044_') ||
        name.startsWith('0045_')
      )
        continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const now = '2026-12-17T00:00:00.000Z';
      db.prepare(
        `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at)
         VALUES ('brd_legacy', 'legacy-dash', '旧应用', 'check', 'dashboard', 1, 0, ?, ?, ?)`,
      ).run(
        JSON.stringify({ html: '<p>x</p>', data_bindings: [], allowed_actions: ['kv_set'] }),
        now,
        now,
      );
      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toContain('0029');
      const row = db
        .prepare('SELECT kind, config_json FROM boards WHERE id = ?')
        .get('brd_legacy') as {
        kind: string;
        config_json: string;
      };
      expect(row.kind).toBe('html_app');
      expect(JSON.parse(row.config_json)).toEqual({ html: '<p>x</p>' });
      expect(() =>
        db
          .prepare(
            `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at)
             VALUES ('brd_bad', 'bad-kind', '坏类型', 'check', 'gallery', 1, 0, '{}', ?, ?)`,
          )
          .run(now, now),
      ).toThrowError();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates legacy model_usage layers to role attribution and rejects old labels in 0030', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0030-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (name.startsWith('0030_')) continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const now = '2026-12-17T00:00:00.000Z';
      const insert = db.prepare(
        `INSERT INTO model_usage (
           id, run_id, plane, layer, provider, model,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           thinking_tokens, cache_status, latency_ms, cost_usd, created_at
         ) VALUES (?, NULL, 'interaction', ?, 'openai', 'gpt-4o', 10, 5, 0, 0, 0, 'miss', 1, 0.01, ?)`,
      );
      insert.run('mu_chat_old', 'chat', now);
      insert.run('mu_router_old', 'router', now);
      insert.run('mu_watch_old', 'watch', now);
      insert.run('mu_attention_old', 'attention', now);
      insert.run('mu_worker_old', 'worker', now);

      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toContain('0030');
      const rows = db.prepare('SELECT id, layer FROM model_usage ORDER BY id').all() as Array<{
        id: string;
        layer: string;
      }>;
      expect(rows).toEqual([
        { id: 'mu_attention_old', layer: 'steward' },
        { id: 'mu_chat_old', layer: 'main' },
        { id: 'mu_router_old', layer: 'main' },
        { id: 'mu_watch_old', layer: 'steward' },
        { id: 'mu_worker_old', layer: 'worker' },
      ]);
      expect(() =>
        db
          .prepare(
            `INSERT INTO model_usage (
               id, run_id, plane, layer, provider, model,
               input_tokens, output_tokens, cache_read_tokens, latency_ms, cost_usd, created_at
             ) VALUES ('mu_bad', NULL, 'interaction', 'chat', 'openai', 'gpt-4o', 1, 1, 0, 1, 0, ?)`,
          )
          .run(now),
      ).toThrowError();
      db.prepare(
        `INSERT INTO model_usage (
           id, run_id, plane, layer, provider, model,
           input_tokens, output_tokens, cache_read_tokens, latency_ms, cost_usd, created_at
         ) VALUES ('mu_verifier', NULL, 'capabilities', 'verifier', 'openai', 'gpt-4o', 1, 1, 0, 1, 0, ?)`,
      ).run(now);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes routines.sop_id nullable and drops pseudo sop.agent.task in migration 0031', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0031-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (name.startsWith('0031_')) continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const now = '2026-12-17T00:00:00.000Z';
      db.prepare(
        `INSERT INTO goals (id, kind, title, status, created_at, updated_at)
         VALUES ('gol_sop31', 'goal', '整理目标', 'active', ?, ?)`,
      ).run(now, now);
      const insert = db.prepare(
        `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
           next_run_at, created_at, thread_id, goal_id, paused_by, resume_enabled
         ) VALUES (?, ?, '0 8 * * *', ?, ?, 'run_once', 1, ?, ?, 'thread_main', ?, ?, ?)`,
      );
      insert.run(
        'rtn_agent_31',
        'Agent routine',
        'sop.agent.task',
        '{"kind":"agent"}',
        now,
        now,
        'gol_sop31',
        null,
        null,
      );
      insert.run(
        'rtn_reminder_31',
        'Reminder routine',
        'sop.reminder.deliver',
        '{"kind":"reminder"}',
        now,
        now,
        null,
        'goal_lifecycle',
        1,
      );

      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toContain('0031');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const columns = db.prepare('PRAGMA table_info(routines)').all() as Array<{
        name: string;
        notnull: number;
      }>;
      expect(columns.find((c) => c.name === 'sop_id')?.notnull).toBe(0);
      const tableSql = (
        db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'routines'")
          .get() as { sql: string }
      ).sql;
      expect(tableSql).toMatch(/STRICT\s*$/i);
      const rowidRows = db.prepare('SELECT rowid, id FROM routines ORDER BY rowid').all() as Array<{
        rowid: number;
        id: string;
      }>;
      expect(rowidRows).toEqual([
        { rowid: 1, id: 'rtn_agent_31' },
        { rowid: 2, id: 'rtn_reminder_31' },
      ]);
      const rows = db
        .prepare('SELECT id, sop_id, goal_id, paused_by, resume_enabled FROM routines ORDER BY id')
        .all() as Array<{
        id: string;
        sop_id: string | null;
        goal_id: string | null;
        paused_by: string | null;
        resume_enabled: number | null;
      }>;
      expect(rows).toEqual([
        {
          id: 'rtn_agent_31',
          sop_id: null,
          goal_id: 'gol_sop31',
          paused_by: null,
          resume_enabled: null,
        },
        {
          id: 'rtn_reminder_31',
          sop_id: 'sop.reminder.deliver',
          goal_id: null,
          paused_by: 'goal_lifecycle',
          resume_enabled: 1,
        },
      ]);
      const indexes = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'routines'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining(['idx_routines_due', 'idx_routines_thread', 'idx_routines_goal']),
      );
      // Nullable column accepts new agent routines with no pseudo flow id; CHECKs survive rebuild.
      expect(() =>
        db
          .prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id
             ) VALUES ('rtn_new_31', 'New agent routine', '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main')`,
          )
          .run(now, now),
      ).not.toThrowError();
      expect(() =>
        db
          .prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id
             ) VALUES ('rtn_bad_misfire', 'Bad misfire', '0 9 * * *', NULL, '{}', 'always', 1, ?, ?, 'thread_main')`,
          )
          .run(now, now),
      ).toThrowError();
      expect(() =>
        db
          .prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, paused_by
             ) VALUES ('rtn_bad_paused', 'Bad pause', '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', 'manual')`,
          )
          .run(now, now),
      ).toThrowError();
      expect(() =>
        db
          .prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, resume_enabled
             ) VALUES ('rtn_bad_resume', 'Bad resume', '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', 2)`,
          )
          .run(now, now),
      ).toThrowError();
      db.prepare('DELETE FROM goals WHERE id = ?').run('gol_sop31');
      expect(
        (
          db.prepare('SELECT goal_id FROM routines WHERE id = ?').get('rtn_agent_31') as {
            goal_id: string | null;
          }
        ).goal_id,
      ).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops the empty run_steers table and closes dead non-steer signals in migration 0032', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0032-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (name.startsWith('0032_')) continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const now = '2026-12-18T00:00:00.000Z';
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
         ) VALUES ('run_mig32', 'thread_main', 'k_mig32', 'tr_mig32', '迁移测试', 'react', 'running', ?, ?)`,
      ).run(now, now);
      const insertSignal = db.prepare(
        `INSERT INTO router_signals (
           id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
           payload_json, status, attempts, available_at, created_at, updated_at
         ) VALUES (?, 'urgent', 'chat', ?, 'thread_main', 'run_mig32', NULL, '{}', ?, 0, ?, ?, ?)`,
      );
      insertSignal.run('sig_dead_watch', 'watch.stalled', 'pending', now, now, now);
      insertSignal.run('sig_dead_watch_processing', 'watch.stalled', 'processing', now, now, now);
      insertSignal.run('sig_dead_dispatch', 'run.dispatch', 'pending', now, now, now);
      insertSignal.run('sig_live_steer', 'worker.steer', 'pending', now, now, now);
      db.prepare(
        `INSERT INTO run_steers (
           id, run_id, thread_id, instruction, status, idempotency_key, created_at, updated_at
         ) VALUES ('steer_mig32', 'run_mig32', 'thread_main', '旧的空壳引导', 'pending', 'k_steer32', ?, ?)`,
      ).run(now, now);

      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toContain('0032');
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_steers'")
          .get(),
      ).toBeUndefined();
      const rows = db
        .prepare('SELECT id, status, processed_at FROM router_signals ORDER BY id')
        .all() as Array<{ id: string; status: string; processed_at: string | null }>;
      expect(rows.find((row) => row.id === 'sig_dead_watch')).toMatchObject({
        status: 'done',
      });
      expect(rows.find((row) => row.id === 'sig_dead_watch')?.processed_at).toBeTruthy();
      expect(rows.find((row) => row.id === 'sig_dead_watch_processing')).toMatchObject({
        status: 'done',
      });
      expect(rows.find((row) => row.id === 'sig_dead_dispatch')).toMatchObject({
        status: 'done',
      });
      expect(rows.find((row) => row.id === 'sig_live_steer')).toEqual({
        id: 'sig_live_steer',
        status: 'pending',
        processed_at: null,
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('drops retired Phase 2 concepts and remaps legacy event types in migration 0036', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0036-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (name.startsWith('0036_')) continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const now = '2026-12-19T00:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO sparks (id, content, source_thread_id, status, created_at, updated_at)
           VALUES ('spk_legacy', '旧灵感', 'thread_main', 'captured', ?, ?)`,
        ).run(now, now);
        db.prepare(
          `INSERT INTO evolution_proposals (id, proposal_type, target, summary, proposal_json, created_at, updated_at)
           VALUES ('evp_legacy', 'prompt_patch', 'memory', '旧提案', '{}', ?, ?)`,
        ).run(now, now);
        const insertAttention = db.prepare(
          `INSERT INTO attention_queue (id, kind, ref_id, title, urgency, actionability, surface_target, min_focus_mode, created_at, feedback, feedback_at, score)
           VALUES (?, ?, ?, ?, 0.5, 0.5, 'capsule', 'life', ?, ?, ?, ?)`,
        );
        insertAttention.run('att_approval', 'approval', 'apr_1', '审批', now, null, null, 0);
        insertAttention.run(
          'att_spark',
          'spark_review',
          'spk_legacy',
          '旧灵感待整理',
          now,
          null,
          null,
          0,
        );
        insertAttention.run('att_digest', 'digest', 'dig_1', '摘要', now, 'ignored', now, 0.4);
        db.prepare(
          `INSERT OR REPLACE INTO system_meta (key, value, updated_at)
           VALUES ('alignment_synthesis_v1', '{}', ?), ('alignment_version', '1', ?), ('attention_feedback_v1', '{}', ?), ('trash_reminder_muted', '1', ?)`,
        ).run(now, now, now, now);
        db.prepare(
          `UPDATE user_state SET focus_mode = 'deep_focus', timezone = 'Asia/Shanghai', interruption_budget_daily = 12, interrupts_today = 4 WHERE id = 1`,
        ).run();
      });
      db.prepare(
        `INSERT INTO event_log (event_type, entity_type, entity_id, payload_json, created_at)
           VALUES ('spark.updated', 'spark', 'spk_legacy', '{}', ?), ('focus.updated', 'user_state', '1', '{}', ?), ('evolution.updated', 'evolution', 'evp_legacy', '{}', ?), ('message.created', 'message', 'msg_1', '{}', ?)`,
      ).run(now, now, now, now);
      const seqBefore = db
        .prepare('SELECT seq, event_type FROM event_log ORDER BY seq')
        .all() as Array<{ seq: number; event_type: string }>;
      expect(seqBefore.map((r) => r.event_type)).toEqual([
        'spark.updated',
        'focus.updated',
        'evolution.updated',
        'message.created',
      ]);

      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toEqual(['0036']);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sparks', 'evolution_proposals')",
          )
          .all(),
      ).toEqual([]);
      const attentionColumns = (
        db.prepare('PRAGMA table_info(attention_queue)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(attentionColumns).toEqual([
        'id',
        'kind',
        'ref_id',
        'title',
        'urgency',
        'actionability',
        'surface_target',
        'expires_at',
        'resolved_at',
        'created_at',
        'dedupe_key',
        'suppressed_reason',
      ]);
      expect(db.prepare('SELECT id, kind FROM attention_queue ORDER BY id').all()).toEqual([
        { id: 'att_approval', kind: 'approval' },
        { id: 'att_digest', kind: 'digest' },
      ]);
      const attentionIndexes = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attention_queue'",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(attentionIndexes).toEqual(
        expect.arrayContaining(['idx_attention_unresolved', 'idx_attention_dedupe']),
      );
      expect(
        db.prepare('SELECT timezone, locale, memory_paused FROM user_state WHERE id = 1').get(),
      ).toEqual({ timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 });
      const userColumns = (
        db.prepare('PRAGMA table_info(user_state)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(userColumns).toEqual(['id', 'timezone', 'locale', 'memory_paused', 'updated_at']);
      expect(
        db
          .prepare(
            "SELECT key FROM system_meta WHERE key IN ('alignment_synthesis_v1', 'alignment_version', 'attention_feedback_v1')",
          )
          .all(),
      ).toEqual([]);
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'trash_reminder_muted'").get() as {
            value: string;
          }
        ).value,
      ).toBe('1');
      const seqAfter = db
        .prepare('SELECT seq, event_type FROM event_log ORDER BY seq')
        .all() as Array<{ seq: number; event_type: string }>;
      expect(seqAfter).toEqual([
        { seq: seqBefore[0]!.seq, event_type: 'settings.updated' },
        { seq: seqBefore[1]!.seq, event_type: 'settings.updated' },
        { seq: seqBefore[2]!.seq, event_type: 'settings.updated' },
        { seq: seqBefore[3]!.seq, event_type: 'message.created' },
      ]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
