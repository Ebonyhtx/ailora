import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';

describe('0023 goal-routine lifecycle migration', () => {
  it('backfills canonical links, restores high-confidence lifecycle orphans, drops goals.routine_id, and strips config goal_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0023-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const legacyDir = join(dir, 'migrations-0022');
      mkdirSync(legacyDir, { recursive: true });
      for (const name of readdirSync(sourceDir)
        .filter((file) => /^\d{4}_.+\.sql$/.test(file))
        .sort()) {
        if (Number.parseInt(name.slice(0, 4), 10) >= 23) continue;
        writeFileSync(join(legacyDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
      }

      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db, legacyDir);
        expect(
          (
            db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
              value: string;
            }
          ).value,
        ).toBe('0022');

        const nowIso = '2026-12-17T10:00:00.000Z';
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO threads (id, kind, title, created_at, updated_at)
             VALUES ('thread_branch', 'branch', '支线', ?, ?)`,
          ).run(nowIso, nowIso);
          const insertRoutine = db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, thread_id, goal_id, created_at
             ) VALUES (?, ?, '0 8 * * *', 'sop.agent.task', ?, 'run_once', ?, ?, ?, NULL, ?)`,
          );
          insertRoutine.run(
            'rtn_pointer',
            '指针约定',
            '{"kind":"agent"}',
            1,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_both',
            '双指针约定',
            JSON.stringify({ kind: 'agent', goal_id: 'gol_config' }),
            1,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_config',
            '配置约定',
            JSON.stringify({ kind: 'agent', goal_id: 'gol_config' }),
            1,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_missing_goal',
            '缺失目标约定',
            JSON.stringify({ kind: 'agent', goal_id: 'gol_missing' }),
            1,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_orphan',
            '孤儿约定',
            '{"kind":"agent"}',
            0,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_manual',
            '手动约定',
            '{"kind":"agent"}',
            0,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_later',
            '后来变更约定',
            '{"kind":"agent"}',
            0,
            nowIso,
            'thread_main',
            nowIso,
          );
          insertRoutine.run(
            'rtn_other_thread',
            '异线约定',
            '{"kind":"agent"}',
            0,
            nowIso,
            'thread_main',
            nowIso,
          );

          const insertGoal = db.prepare(
            `INSERT INTO goals (id, kind, parent_id, title, status, routine_id, thread_id, created_at, updated_at)
             VALUES (?, 'goal', NULL, ?, ?, ?, ?, ?, ?)`,
          );
          insertGoal.run(
            'gol_pointer',
            '指针目标',
            'active',
            'rtn_pointer',
            'thread_main',
            nowIso,
            nowIso,
          );
          insertGoal.run(
            'gol_pointer_pref',
            '双指针目标',
            'active',
            'rtn_both',
            'thread_main',
            nowIso,
            nowIso,
          );
          insertGoal.run('gol_config', '配置目标', 'active', null, 'thread_main', nowIso, nowIso);
          insertGoal.run(
            'gol_orphan',
            '孤儿恢复目标',
            'archived',
            null,
            'thread_main',
            nowIso,
            nowIso,
          );
          insertGoal.run('gol_manual', '手动暂停目标', 'done', null, 'thread_main', nowIso, nowIso);
          insertGoal.run('gol_later', '后改目标', 'done', null, 'thread_main', nowIso, nowIso);
          insertGoal.run(
            'gol_other_thread',
            '异线目标',
            'archived',
            null,
            'thread_branch',
            nowIso,
            nowIso,
          );

          const insertEvent = db.prepare(
            `INSERT INTO event_log (event_type, entity_type, entity_id, payload_json, is_tombstone, created_at)
             VALUES ('routine.updated', 'routine', ?, ?, 0, ?)`,
          );
          // rtn_orphan: manually enabled history then latest goal_archived pause with previous_goal_id.
          insertEvent.run(
            'rtn_orphan',
            JSON.stringify({ routine_id: 'rtn_orphan', enabled: true }),
            nowIso,
          );
          insertEvent.run(
            'rtn_orphan',
            JSON.stringify({
              routine_id: 'rtn_orphan',
              goal_id: null,
              previous_goal_id: 'gol_orphan',
              enabled: false,
              paused_reason: 'goal_archived',
            }),
            nowIso,
          );
          // rtn_manual: was manually disabled before the goal closed -> ambiguous, leave untouched.
          insertEvent.run(
            'rtn_manual',
            JSON.stringify({ routine_id: 'rtn_manual', enabled: false }),
            nowIso,
          );
          insertEvent.run(
            'rtn_manual',
            JSON.stringify({
              routine_id: 'rtn_manual',
              previous_goal_id: 'gol_manual',
              enabled: false,
              paused_reason: 'goal_completed',
            }),
            nowIso,
          );
          // rtn_later: pause event is not the latest routine.updated event.
          insertEvent.run(
            'rtn_later',
            JSON.stringify({
              routine_id: 'rtn_later',
              previous_goal_id: 'gol_later',
              enabled: false,
              paused_reason: 'goal_completed',
            }),
            nowIso,
          );
          insertEvent.run(
            'rtn_later',
            JSON.stringify({ routine_id: 'rtn_later', enabled: true }),
            nowIso,
          );
          // rtn_other_thread: referenced goal belongs to a different thread.
          insertEvent.run(
            'rtn_other_thread',
            JSON.stringify({
              routine_id: 'rtn_other_thread',
              previous_goal_id: 'gol_other_thread',
              enabled: false,
              paused_reason: 'goal_archived',
            }),
            nowIso,
          );
        });

        const rowidBefore = (
          db.prepare("SELECT rowid FROM goals WHERE id = 'gol_orphan'").get() as { rowid: number }
        ).rowid;

        const applied = runMigrations(db);
        expect(applied.map((m) => m.version)).toEqual([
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
        expect(runMigrations(db)).toEqual([]);

        const goalColumns = (
          db.prepare('PRAGMA table_info(goals)').all() as Array<{ name: string }>
        ).map((col) => col.name);
        expect(goalColumns).not.toContain('routine_id');
        expect(goalColumns).toEqual(
          expect.arrayContaining([
            'id',
            'kind',
            'parent_id',
            'title',
            'subtitle',
            'status',
            'created_at',
            'updated_at',
            'notes_md',
            'thread_id',
          ]),
        );
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(
          (db.prepare("SELECT rowid FROM goals WHERE id = 'gol_orphan'").get() as { rowid: number })
            .rowid,
        ).toBe(rowidBefore);

        const routineRows = db
          .prepare(
            'SELECT id, goal_id, paused_by, resume_enabled, config_json FROM routines ORDER BY id',
          )
          .all() as Array<{
          id: string;
          goal_id: string | null;
          paused_by: string | null;
          resume_enabled: number | null;
          config_json: string;
        }>;
        const byId = new Map(routineRows.map((row) => [row.id, row]));
        expect(byId.get('rtn_pointer')).toMatchObject({ goal_id: 'gol_pointer', paused_by: null });
        expect(byId.get('rtn_both')).toMatchObject({
          goal_id: 'gol_pointer_pref',
          paused_by: null,
        });
        expect(byId.get('rtn_config')).toMatchObject({ goal_id: 'gol_config', paused_by: null });
        expect(byId.get('rtn_missing_goal')).toMatchObject({ goal_id: null, paused_by: null });
        expect(byId.get('rtn_orphan')).toMatchObject({
          goal_id: 'gol_orphan',
          paused_by: 'goal_lifecycle',
          resume_enabled: 1,
        });
        expect(byId.get('rtn_manual')).toMatchObject({
          goal_id: null,
          paused_by: null,
          resume_enabled: null,
        });
        expect(byId.get('rtn_later')).toMatchObject({
          goal_id: null,
          paused_by: null,
          resume_enabled: null,
        });
        expect(byId.get('rtn_other_thread')).toMatchObject({
          goal_id: null,
          paused_by: null,
          resume_enabled: null,
        });
        for (const row of routineRows) {
          expect(JSON.parse(row.config_json)).not.toHaveProperty('goal_id');
        }

        const report = JSON.parse(
          (
            db
              .prepare("SELECT value FROM system_meta WHERE key = 'migration_0023_report'")
              .get() as {
              value: string;
            }
          ).value,
        ) as {
          goal_linked_routines: number;
          restored_goal_lifecycle_routines: number;
          unbound_routines: number;
        };
        expect(report).toEqual({
          goal_linked_routines: 4,
          restored_goal_lifecycle_routines: 1,
          unbound_routines: 4,
        });
        expect(
          (
            db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
              value: string;
            }
          ).value,
        ).toBe('0047');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
