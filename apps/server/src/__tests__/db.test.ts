import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  it('applies baseline migration idempotently, seeds system state, enforces append-only audit_logs, and excludes retired tables', () => {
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
      ]);

      const second = runMigrations(db);
      expect(second).toEqual([]);

      const meta = db.prepare('SELECT key, value FROM system_meta').all() as Array<{
        key: string;
        value: string;
      }>;
      expect(meta.find((r) => r.key === 'schema_version')?.value).toBe('0011');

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

      const integrity = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, string>>;
      expect(integrity.map((row) => Object.values(row)[0])).toEqual(['ok']);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const tableNames = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );
      for (const retired of [
        'registry_pins',
        'skills',
        'compat_cutover',
        'legacy_data_archive',
        'legacy_run_handoffs_archive',
        'mcp_servers',
        'skill_registry',
        'thread_summaries',
        'messages_fts',
        'claims_fts',
      ]) {
        expect(tableNames.has(retired), `retired table ${retired} must be absent`).toBe(false);
      }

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

  it('creates STRICT action_receipts with closed status/effect constraints and indexes', () => {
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

  it('rejects post-apply edits to shipped SQL migrations and rolls back failed transactions atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-'));
    try {
      const baselineSql = readFileSync(
        join(process.cwd(), 'src/db/migrations/0001_baseline.sql'),
        'utf8',
      );
      writeFileSync(join(dir, '0001_baseline.sql'), baselineSql, 'utf8');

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

        writeFileSync(join(dir, '0001_baseline.sql'), `${baselineSql}\n-- altered\n`, 'utf8');
        expect(() => runMigrations(db, dir)).toThrowError(AiloraError);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces baseline views, workspace CAS/STRICT tables, autonomy grants, email accounts, runner FKs, and constraints', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const now = '2026-12-26T00:00:00.000Z';

      // Views: v_active_runs (19 columns) and v_run_cost.
      const activeRunViewCols = (
        db.prepare('PRAGMA table_info(v_active_runs)').all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(activeRunViewCols).toHaveLength(19);
      expect(db.prepare('SELECT * FROM v_run_cost').all()).toEqual([]);

      // Required active tables including CJK FTS5 projections and STRICT domain tables.
      const tableNames = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );
      for (const required of [
        'app_kv',
        'autonomy_grants',
        'email_accounts',
        'human_checkpoints',
        'runner_devices',
        'runner_pairing_codes',
        'library_item_revisions',
        'goal_workspace_readme',
        'goal_workspaces',
        'goal_workspace_revisions',
        'goal_files',
        'thread_episodes',
        'thread_pinned_facts',
        'subagent_handoffs',
        'verification_decisions',
        'acceptance_decisions',
        'messages_search_fts',
        'claims_search_fts',
        'library_search_fts',
        'workspace_search_fts',
      ]) {
        expect(tableNames.has(required), `missing required table ${required}`).toBe(true);
      }

      // threads.kind supports workspace and rejects unknown kinds.
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_ws_1', 'workspace', 'WS', ?, ?)`,
      ).run(now, now);
      expect(() =>
        db
          .prepare(
            `INSERT INTO threads (id, kind, title, created_at, updated_at)
             VALUES ('thr_bad', 'invalid', 'Bad', ?, ?)`,
          )
          .run(now, now),
      ).toThrow();

      // routines.sop_id is nullable.
      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, next_run_at, created_at, thread_id)
         VALUES ('rtn_null_sop', 'Daily', '0 8 * * *', NULL, '{}', ?, ?, 'thread_main')`,
      ).run(now, now);

      // boards.kind enforces html_app only.
      expect(() =>
        db
          .prepare(
            `INSERT INTO boards (id, slug, title, icon, kind, config_json, created_at, updated_at)
             VALUES ('brd_bad', 'bad', 'Bad', 'check', 'markdown', '{}', ?, ?)`,
          )
          .run(now, now),
      ).toThrow();

      // model_usage enforces role-attributed layer and exposes nullable usage_scope.
      const usageCols = (
        db.prepare('PRAGMA table_info(model_usage)').all() as Array<{
          name: string;
          notnull: number;
        }>
      ).find((col) => col.name === 'usage_scope');
      expect(usageCols).toMatchObject({ name: 'usage_scope', notnull: 0 });
      const insertUsage = db.prepare(
        `INSERT INTO model_usage (
           id, plane, layer, provider, model, input_tokens, output_tokens,
           cache_read_tokens, latency_ms, cost_usd, created_at
         ) VALUES (?, 'interaction', ?, 'openai', 'gpt-5', 10, 5, 0, 25, 0.001, ?)`,
      );
      expect(() => insertUsage.run('u_valid', 'verifier', now)).not.toThrow();
      expect(() => insertUsage.run('u_bad', 'invalid_layer', now)).toThrow(
        /CHECK constraint failed/i,
      );

      // personal_vault_items carries origin column.
      const vaultCols = (
        db.prepare('PRAGMA table_info(personal_vault_items)').all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(vaultCols).toContain('origin');

      // 6 Phase-4 workspace & Goal CAS triggers.
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_ws_2', 'workspace', 'WS2', ?, ?)`,
      ).run(now, now);
      // trg_goals_workspace_thread_insert: rejects non-workspace thread and duplicate ownership.
      expect(() =>
        db
          .prepare(
            `INSERT INTO goals (id, kind, title, status, thread_id, workspace_thread_id, created_at, updated_at)
             VALUES ('gol_bad_ws', 'goal', 'Bad WS', 'active', 'thread_main', 'thread_main', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/exclusively owned workspace thread/i);
      db.prepare(
        `INSERT INTO goals (id, kind, title, status, thread_id, workspace_thread_id, created_at, updated_at)
         VALUES ('gol_ws_a', 'goal', 'WS A', 'active', 'thread_main', 'thr_ws_1', ?, ?)`,
      ).run(now, now);
      expect(() =>
        db
          .prepare(
            `INSERT INTO goals (id, kind, title, status, thread_id, workspace_thread_id, created_at, updated_at)
             VALUES ('gol_ws_dup', 'goal', 'WS Dup', 'active', 'thread_main', 'thr_ws_1', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/exclusively owned workspace thread/i);
      // trg_goals_workspace_thread_update: rejects stealing an already-owned workspace thread.
      db.prepare(
        `INSERT INTO goals (id, kind, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_cas', 'goal', 'CAS Test', 'active', 'thread_main', ?, ?)`,
      ).run(now, now);
      expect(() =>
        db.prepare(`UPDATE goals SET workspace_thread_id = 'thr_ws_1' WHERE id = 'gol_cas'`).run(),
      ).toThrow(/exclusively owned workspace thread/i);
      // trg_boards_workspace_thread_insert: rejects non-workspace and goal-owned workspace threads.
      expect(() =>
        db
          .prepare(
            `INSERT INTO boards (id, slug, title, icon, kind, config_json, workspace_thread_id, created_at, updated_at)
             VALUES ('brd_bad_ws', 'bad-ws', 'Bad WS', 'check', 'html_app', '{}', 'thr_ws_1', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/exclusively owned workspace thread/i);
      db.prepare(
        `INSERT INTO boards (id, slug, title, icon, kind, config_json, workspace_thread_id, created_at, updated_at)
         VALUES ('brd_ws_a', 'ws-a', 'WS A', 'check', 'html_app', '{}', 'thr_ws_2', ?, ?)`,
      ).run(now, now);
      // trg_boards_workspace_thread_update: rejects stealing a board-owned workspace thread.
      db.prepare(
        `INSERT INTO boards (id, slug, title, icon, kind, config_json, created_at, updated_at)
         VALUES ('brd_ws_b', 'ws-b', 'WS B', 'check', 'html_app', '{}', ?, ?)`,
      ).run(now, now);
      expect(() =>
        db
          .prepare(`UPDATE boards SET workspace_thread_id = 'thr_ws_2' WHERE id = 'brd_ws_b'`)
          .run(),
      ).toThrow(/exclusively owned workspace thread/i);
      // trg_threads_workspace_kind_locked: cannot downgrade an owned workspace thread.
      expect(() =>
        db.prepare(`UPDATE threads SET kind = 'branch' WHERE id = 'thr_ws_1'`).run(),
      ).toThrow(/workspace thread kind cannot change/i);
      // Goal CAS triggers enforce head_rev validity and protect head_rev from deletion.
      db.prepare(
        `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES ('gol_cas', 0, ?)`,
      ).run(now);
      expect(() =>
        db
          .prepare(
            `UPDATE goal_workspaces SET head_rev = 2, updated_at = ? WHERE goal_id = 'gol_cas'`,
          )
          .run(now),
      ).toThrow(/head_rev/i);
      const validSha = 'a'.repeat(64);
      db.prepare(
        `INSERT INTO goal_workspace_revisions (goal_id, rev, parent_rev, manifest_json, created_at)
         VALUES ('gol_cas', 1, NULL, '{"version":1,"files":[]}', ?)`,
      ).run(now);
      db.prepare(
        `UPDATE goal_workspaces SET head_rev = 1, updated_at = ? WHERE goal_id = 'gol_cas'`,
      ).run(now);
      expect(() =>
        db
          .prepare(`DELETE FROM goal_workspace_revisions WHERE goal_id = 'gol_cas' AND rev = 1`)
          .run(),
      ).toThrow(/cannot delete a goal revision referenced by head_rev/i);

      // app_kv & goal_files CHECK constraints.
      const insertAppKv = db.prepare(
        `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES (?, 'brd_ws_a', ?, ?, ?, 2, ?, ?)`,
      );
      expect(() => insertAppKv.run('board', 'k1', '{}', 'user_data', 1, now)).not.toThrow();
      expect(() => insertAppKv.run('thread', 'k2', '{}', 'user_data', 1, now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertAppKv.run('board', 'k3', '{}', 'temp_class', 1, now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertAppKv.run('board', 'k4', '{bad-json', 'user_data', 1, now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertAppKv.run('board', 'k5', '{}', 'user_data', 0, now)).toThrow(
        /CHECK constraint failed/i,
      );
      const insertGoalFile = db.prepare(
        `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
         VALUES ('gol_cas', 1, ?, ?, 10, ?)`,
      );
      expect(() => insertGoalFile.run('notes/ok.md', validSha, now)).not.toThrow();
      expect(() => insertGoalFile.run('notes/bad_upper.md', 'A'.repeat(64), now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertGoalFile.run('notes/bad_short.md', 'deadbeef', now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertGoalFile.run('', validSha, now)).toThrow(/CHECK constraint failed/i);

      // runner_devices, runner_pairing_codes CHECKs + runs.runner_device_id FK & ON DELETE SET NULL.
      const validTokenHash = 'b'.repeat(64);
      db.prepare(
        `INSERT INTO runner_devices (id, display_name, token_hash, profiles_json, allowed_workspaces_json, capabilities_json, paired_at, created_at)
         VALUES ('rdev_1', 'Dev Runner', ?, '[]', '[]', '{}', ?, ?)`,
      ).run(validTokenHash, now, now);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (id, display_name, token_hash, paired_at, created_at)
             VALUES ('rdev_short', 'Bad', 'short', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_devices (id, display_name, token_hash, profiles_json, paired_at, created_at)
             VALUES ('rdev_badjson', 'Bad', ?, '{}', ?, ?)`,
          )
          .run('c'.repeat(64), now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_pairing_codes (code_hash, expires_at, created_at)
             VALUES (?, ?, ?)`,
          )
          .run('d'.repeat(64), now, now),
      ).not.toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO runner_pairing_codes (code_hash, expires_at, created_at)
             VALUES ('too_short', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status, runner_device_id, created_at, updated_at)
             VALUES ('run_bad_rdev', 'thread_main', 'ik_bad_rdev', 'tr_bad_rdev', 'T', 'react', 'running', 'rdev_missing', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/FOREIGN KEY constraint failed/i);
      db.prepare(
        `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter, acceptance_status, verification_route, runner_device_id, created_at, updated_at)
         VALUES ('run_ap', 'thread_main', 'ik_ap', 'tr_ap', 'T', 'react', 'running', 'a2a', 'verified_pass', 'independent_eval', 'rdev_1', ?, ?)`,
      ).run(now, now);
      db.prepare(`DELETE FROM runner_devices WHERE id = 'rdev_1'`).run();
      expect(db.prepare(`SELECT runner_device_id FROM runs WHERE id = 'run_ap'`).get()).toEqual({
        runner_device_id: null,
      });

      // runs, task_acceptance_state, acceptance_decisions & plugin_components CHECK constraints.
      expect(() =>
        db.prepare(`UPDATE runs SET acceptance_status = 'bogus_status' WHERE id = 'run_ap'`).run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db.prepare(`UPDATE runs SET verification_route = 'bogus_route' WHERE id = 'run_ap'`).run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db.prepare(`UPDATE runs SET worker_adapter = 'bogus_adapter' WHERE id = 'run_ap'`).run(),
      ).toThrow(/CHECK constraint failed/i);

      db.prepare(
        `INSERT INTO task_acceptance_state (root_run_id, paused_reason, last_failure_class, updated_at)
         VALUES ('run_ap', 'budget_checkpoint', 'env_unavailable', ?)`,
      ).run(now);
      expect(() =>
        db
          .prepare(
            `UPDATE task_acceptance_state SET paused_reason = 'bogus' WHERE root_run_id = 'run_ap'`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `UPDATE task_acceptance_state SET last_failure_class = 'bogus' WHERE root_run_id = 'run_ap'`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      const insertAccDec = db.prepare(
        `INSERT INTO acceptance_decisions (id, run_id, handoff_id, action, safe_summary_key, created_at)
         VALUES (?, 'run_ap', 'hof_1', ?, ?, ?)`,
      );
      expect(() =>
        insertAccDec.run('ad_ok', 'pause_budget', 'budget_checkpoint', now),
      ).not.toThrow();
      expect(() => insertAccDec.run('ad_bad_act', 'bogus_action', 'delivered', now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertAccDec.run('ad_bad_key', 'deliver', 'bogus_key', now)).toThrow(
        /CHECK constraint failed/i,
      );

      db.prepare(
        `INSERT INTO plugins (name, display_name, manifest_sha256, installed_at, updated_at, source_type)
         VALUES ('plug_chk', 'Plug', ?, ?, ?, 'upload')`,
      ).run(validSha, now, now);
      db.prepare(
        `INSERT INTO plugin_components (
           plugin_name, component_type, component_key, source_path, display_name, digest,
           status, trial_status, consecutive_failures, created_at, updated_at
         ) VALUES ('plug_chk', 'skill', 's1', 'skills/s1/SKILL.md', 'S1', ?, 'ready', 'passed', 0, ?, ?)`,
      ).run(validSha, now, now);
      expect(() =>
        db
          .prepare(
            `UPDATE plugin_components SET trial_status = 'bogus' WHERE plugin_name = 'plug_chk'`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `UPDATE plugin_components SET consecutive_failures = -1 WHERE plugin_name = 'plug_chk'`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      // human_checkpoints: intentionally non-expiring (no expires_at), CHECKs, and CASCADE on run delete.
      const hcCols = (
        db.prepare('PRAGMA table_info(human_checkpoints)').all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(hcCols).not.toContain('expires_at');
      db.prepare(
        `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at)
         VALUES ('run_hc', 'thread_main', 'ik_hc', 'tr_hc', 'HC', 'react', 'awaiting_user', ?, ?)`,
      ).run(now, now);
      const insertHc = db.prepare(
        `INSERT INTO human_checkpoints (id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at)
         VALUES (?, 'run_hc', 'thread_main', ?, ?, 'Title', 'Prompt', ?, ?, ?)`,
      );
      expect(() =>
        insertHc.run('hc_ok', 'msg_hc_1', 'delivery', 'pending', now, now),
      ).not.toThrow();
      expect(() => insertHc.run('hc_bad_kind', 'msg_hc_2', 'bogus', 'pending', now, now)).toThrow(
        /CHECK constraint failed/i,
      );
      expect(() => insertHc.run('hc_bad_st', 'msg_hc_3', 'delivery', 'expired', now, now)).toThrow(
        /CHECK constraint failed/i,
      );
      db.prepare(`DELETE FROM runs WHERE id = 'run_hc'`).run();
      expect(
        db.prepare(`SELECT COUNT(*) AS cnt FROM human_checkpoints WHERE id = 'hc_ok'`).get(),
      ).toEqual({ cnt: 0 });

      // approvals rejects high-risk scope = 'always'.
      expect(() =>
        db
          .prepare(
            `INSERT INTO approvals (
               id, run_id, card_message_id, connector, destination, use_case,
               impact_summary, scope, risk_tier, created_at
             ) VALUES ('ap_bad', 'run_ap', 'm_ap', 'pay', 'x', 'buy', 'pay', 'always', 'high', ?)`,
          )
          .run(now),
      ).toThrow(/CHECK constraint failed/i);

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('applies pure-LF 0010_unified_agent_inbox_and_subagents.sql with STRICT thread_inbox, agent_messages, runs metadata, and historical verifier compatibility', () => {
    const migrationSql = readFileSync(
      join(process.cwd(), 'src/db/migrations/0010_unified_agent_inbox_and_subagents.sql'),
    );
    expect(migrationSql.includes(0x0d)).toBe(false);

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const now = '2026-12-31T12:00:00.000Z';

      // Historical verifier and coordinator runs remain 100% readable/valid with nullable new columns.
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, agent_role, created_at, updated_at
         ) VALUES ('run_hist_verifier', 'thread_main', 'ik_hv', 'tr_hv', 'Legacy Verifier', 'react', 'completed', 'verifier', ?, ?)`,
      ).run(now, now);
      const histRow = db
        .prepare(
          `SELECT agent_role, template, lane, context_mode, workspace_cwd, isolation, subagent_name
           FROM runs WHERE id = 'run_hist_verifier'`,
        )
        .get() as Record<string, unknown>;
      expect(histRow).toEqual({
        agent_role: 'verifier',
        template: null,
        lane: 'interactive',
        context_mode: null,
        workspace_cwd: null,
        isolation: null,
        subagent_name: null,
      });

      // Subagent runs accept built-in 4 templates ('research', 'worker', 'browser', 'email') + custom slugs
      // and both lanes ('interactive', 'cron'), while rejecting empty/>48-char templates and invalid CHECK values.
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, agent_role,
           template, lane, context_mode, workspace_cwd, isolation, subagent_name, created_at, updated_at
         ) VALUES (
           'run_sub_1', 'thread_main', 'ik_sub_1', 'tr_sub_1', 'Research Task', 'react', 'running', 'worker',
           'research', 'interactive', 'fork', 'runs/research-a1b2', 'shared', 'market-research', ?, ?
         )`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, agent_role,
           template, lane, created_at, updated_at
         ) VALUES
           ('run_sub_browser', 'thread_main', 'ik_sub_b', 'tr_sub_b', 'Browser', 'react', 'running', 'worker', 'browser', 'interactive', ?, ?),
           ('run_sub_email', 'thread_main', 'ik_sub_e', 'tr_sub_e', 'Email', 'react', 'running', 'worker', 'email', 'cron', ?, ?),
           ('run_sub_custom', 'thread_main', 'ik_sub_c', 'tr_sub_c', 'Custom', 'react', 'running', 'worker', 'security-auditor_1', 'cron', ?, ?)`,
      ).run(now, now, now, now, now, now);
      const cronRows = db
        .prepare(`SELECT id, template, lane FROM runs WHERE lane = 'cron' ORDER BY id ASC`)
        .all();
      expect(cronRows).toEqual([
        { id: 'run_sub_custom', template: 'security-auditor_1', lane: 'cron' },
        { id: 'run_sub_email', template: 'email', lane: 'cron' },
      ]);
      const runIndexes = (
        db.prepare(`PRAGMA index_list(runs)`).all() as Array<{ name: string }>
      ).map((idx) => idx.name);
      expect(runIndexes).toContain('idx_runs_lane_active');
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, template, created_at, updated_at
             ) VALUES ('run_empty_tpl', 'thread_main', 'ik_et', 'tr_et', 'Bad', 'react', 'running', '', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, template, created_at, updated_at
             ) VALUES ('run_long_tpl', 'thread_main', 'ik_lt', 'tr_lt', 'Bad', 'react', 'running', ?, ?, ?)`,
          )
          .run('a'.repeat(49), now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, lane, created_at, updated_at
             ) VALUES ('run_bad_lane', 'thread_main', 'ik_bl', 'tr_bl', 'Bad', 'react', 'running', 'background', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, context_mode, created_at, updated_at
             ) VALUES ('run_bad_ctx', 'thread_main', 'ik_bc', 'tr_bc', 'Bad', 'react', 'running', 'clone', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, isolation, created_at, updated_at
             ) VALUES ('run_bad_iso', 'thread_main', 'ik_bi', 'tr_bi', 'Bad', 'react', 'running', 'docker', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/CHECK constraint failed/i);

      // Verify v_active_runs stays 19-column compatible with the new runs columns.
      const vActiveCols = (
        db.prepare('PRAGMA table_info(v_active_runs)').all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(vActiveCols).toHaveLength(19);

      // STRICT thread_inbox enforces CHECK constraints and partial unique dedupe/client_message_id indexes.
      const insertInbox = db.prepare(
        `INSERT INTO thread_inbox (
           id, thread_id, kind, status, sender_role, sender_id, source_run_id,
           dedupe_key, client_message_id, payload_json, created_at
         ) VALUES (?, 'thread_main', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      expect(() =>
        insertInbox.run(
          'ibx_1',
          'user_message',
          'pending',
          'user',
          null,
          null,
          'dedupe_1',
          'cmid_1',
          '{"text":"hello"}',
          now,
        ),
      ).not.toThrow();
      // Duplicate dedupe_key in same thread rejected.
      expect(() =>
        insertInbox.run(
          'ibx_dup_dedupe',
          'user_message',
          'pending',
          'user',
          null,
          null,
          'dedupe_1',
          null,
          '{}',
          now,
        ),
      ).toThrow(/UNIQUE constraint failed/i);
      // Duplicate client_message_id in same thread rejected.
      expect(() =>
        insertInbox.run(
          'ibx_dup_cmid',
          'user_message',
          'pending',
          'user',
          null,
          null,
          null,
          'cmid_1',
          '{}',
          now,
        ),
      ).toThrow(/UNIQUE constraint failed/i);
      // Multiple NULL dedupe_key / client_message_id rows are allowed.
      expect(() =>
        insertInbox.run(
          'ibx_2',
          'subagent_message',
          'processing',
          'subagent',
          'run_sub_1',
          'run_sub_1',
          null,
          null,
          '{"kind":"progress"}',
          now,
        ),
      ).not.toThrow();
      expect(() =>
        insertInbox.run(
          'ibx_3',
          'routine_event',
          'processed',
          'routine',
          'rtn_1',
          null,
          null,
          null,
          '{"no_reply":true}',
          now,
        ),
      ).not.toThrow();
      // Priority DESC ordering ensures priority=100 reminders jump immediately ahead of priority=0 user messages.
      db.prepare(
        `INSERT INTO thread_inbox (
           id, thread_id, kind, status, sender_role, payload_json, priority, created_at
         ) VALUES ('ibx_reminder_p100', 'thread_main', 'routine_event', 'pending', 'routine', '{"reminder":true}', 100, '2026-12-31T12:05:00.000Z')`,
      ).run();
      const orderedPending = db
        .prepare(
          `SELECT id, priority FROM thread_inbox
             WHERE thread_id = 'thread_main' AND status = 'pending'
             ORDER BY priority DESC, created_at ASC`,
        )
        .all() as Array<{ id: string; priority: number }>;
      expect(orderedPending[0]).toEqual({ id: 'ibx_reminder_p100', priority: 100 });
      expect(orderedPending[1]).toEqual({ id: 'ibx_1', priority: 0 });

      // Invalid kind / status / JSON rejected.
      expect(() =>
        insertInbox.run(
          'ibx_bad_kind',
          'bogus',
          'pending',
          'user',
          null,
          null,
          null,
          null,
          '{}',
          now,
        ),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        insertInbox.run(
          'ibx_bad_status',
          'user_message',
          'cancelled',
          'user',
          null,
          null,
          null,
          null,
          '{}',
          now,
        ),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        insertInbox.run(
          'ibx_bad_json',
          'user_message',
          'pending',
          'user',
          null,
          null,
          null,
          null,
          '{not-json',
          now,
        ),
      ).toThrow(/CHECK constraint failed/i);

      // STRICT agent_messages enforces bidirectional roles, kinds, valid JSON, and CASCADE on run delete.
      const insertAgentMsg = db.prepare(
        `INSERT INTO agent_messages (
           id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id,
           kind, content, deliverables_json, created_at
         ) VALUES (?, 'thread_main', 'run_sub_1', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      expect(() =>
        insertAgentMsg.run(
          'amsg_1',
          'main',
          'main',
          'subagent',
          'run_sub_1',
          'instruction',
          'Focus on Q4 metrics.',
          '[]',
          now,
        ),
      ).not.toThrow();
      expect(() =>
        insertAgentMsg.run(
          'amsg_2',
          'subagent',
          'run_sub_1',
          'main',
          'main',
          'done',
          'Completed research.',
          '[{"kind":"file","path":"runs/research-a1b2/summary.md"}]',
          now,
        ),
      ).not.toThrow();
      expect(() =>
        insertAgentMsg.run(
          'amsg_bad_kind',
          'subagent',
          'run_sub_1',
          'main',
          'main',
          'bogus',
          'x',
          '[]',
          now,
        ),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        insertAgentMsg.run(
          'amsg_bad_role',
          'verifier',
          'run_sub_1',
          'main',
          'main',
          'done',
          'x',
          '[]',
          now,
        ),
      ).toThrow(/CHECK constraint failed/i);

      // Deleting the subagent run cascades agent_messages and nulls thread_inbox.source_run_id.
      db.prepare(`DELETE FROM runs WHERE id = 'run_sub_1'`).run();
      expect(
        db.prepare(`SELECT COUNT(*) AS cnt FROM agent_messages WHERE run_id = 'run_sub_1'`).get(),
      ).toEqual({ cnt: 0 });
      expect(db.prepare(`SELECT source_run_id FROM thread_inbox WHERE id = 'ibx_2'`).get()).toEqual(
        { source_run_id: null },
      );

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const integrity = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, string>>;
      expect(integrity.map((row) => Object.values(row)[0])).toEqual(['ok']);
    } finally {
      db.close();
    }
  });
});
