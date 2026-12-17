import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';

describe('ADRs 0050/0051 migrations 0024/0025', () => {
  it('rebuilds runs with awaiting_user/new route values preserving rowid/data and adds human_checkpoints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0024-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const legacyDir = join(dir, 'migrations-0023');
      mkdirSync(legacyDir, { recursive: true });
      for (const name of readdirSync(sourceDir)
        .filter((file) => /^\d{4}_.+\.sql$/.test(file))
        .sort()) {
        if (Number.parseInt(name.slice(0, 4), 10) >= 24) continue;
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
        ).toBe('0023');
        const nowIso = '2026-12-17T12:00:00.000Z';
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status, created_at,
               updated_at, verification_route, route_rule_id, route_mapping_version,
               recovery_state_json
             ) VALUES (
               'run_keep_0024', 'thread_main', 'k_keep_0024', 'tr_keep_0024', '保留任务', 'react',
               'running', ?, ?, 'check_only', 'R-SIMPLE-01', '2026-12-16.v1', ?
             )`,
          ).run(
            nowIso,
            nowIso,
            JSON.stringify({ resumed_at: nowIso, resume_instruction: '保留指令' }),
          );
        });
        const rowidBefore = (
          db.prepare("SELECT rowid FROM runs WHERE id = 'run_keep_0024'").get() as { rowid: number }
        ).rowid;

        // Copy 0024 + 0025 into the fixture dir so only those versions apply.
        for (const name of readdirSync(sourceDir)
          .filter((file) => /^002[45]_.+\.sql$/.test(file))
          .sort()) {
          writeFileSync(join(legacyDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
        }
        const applied = runMigrations(db, legacyDir);
        expect(applied.map((m) => m.version)).toEqual(['0024', '0025']);
        expect(runMigrations(db, legacyDir)).toEqual([]);
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

        const row = db
          .prepare(
            'SELECT rowid, status, verification_route, route_rule_id, route_mapping_version, recovery_state_json FROM runs WHERE id = ?',
          )
          .get('run_keep_0024') as {
          rowid: number;
          status: string;
          verification_route: string;
          route_rule_id: string;
          route_mapping_version: string;
          recovery_state_json: string;
        };
        expect(row.rowid).toBe(rowidBefore);
        expect(row.status).toBe('running');
        expect(row.verification_route).toBe('check_only');
        expect(JSON.parse(row.recovery_state_json)).toMatchObject({
          resume_instruction: '保留指令',
        });

        // 0024 CHECK constraints accept the new route/status and reject unknown values.
        db.prepare("UPDATE runs SET status = 'awaiting_user' WHERE id = 'run_keep_0024'").run();
        db.prepare(
          `UPDATE runs SET verification_route = 'human_checkpoint', route_rule_id = 'R-HUMAN-01',
             route_mapping_version = '2026-12-17.v1', route_human_checkpoint_required = 1,
             route_human_checkpoint_reasons_json = '["declared_checkpoint"]'
           WHERE id = 'run_keep_0024'`,
        ).run();
        expect(() =>
          db.prepare("UPDATE runs SET status = 'bogus' WHERE id = 'run_keep_0024'").run(),
        ).toThrowError();
        expect(() =>
          db
            .prepare("UPDATE runs SET verification_route = 'bogus' WHERE id = 'run_keep_0024'")
            .run(),
        ).toThrowError();
        expect(() =>
          db
            .prepare("UPDATE runs SET route_mapping_version = 'v9' WHERE id = 'run_keep_0024'")
            .run(),
        ).toThrowError();

        // 0025 human_checkpoints constraints; no expires_at column (silence is not consent).
        const checkpointColumns = (
          db.prepare('PRAGMA table_info(human_checkpoints)').all() as Array<{ name: string }>
        ).map((col) => col.name);
        expect(checkpointColumns).not.toContain('expires_at');
        expect(checkpointColumns).toEqual(
          expect.arrayContaining([
            'id',
            'run_id',
            'thread_id',
            'card_message_id',
            'checkpoint_key',
            'kind',
            'title',
            'prompt',
            'evidence_json',
            'allow_comment',
            'status',
            'decision_comment',
            'decided_by_device_id',
            'decided_at',
            'consumed_at',
            'spend_json',
            'spend_fingerprint',
            'linked_approval_id',
            'injected_at',
          ]),
        );
        const insertCheckpoint = db.prepare(
          `INSERT INTO human_checkpoints (
             id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at
           ) VALUES (?, 'run_keep_0024', 'thread_main', ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertCheckpoint.run(
          'chk_ok',
          'msg_chk_ok',
          'aesthetic',
          '选一个方向',
          '喜欢哪一版？',
          'pending',
          nowIso,
          nowIso,
        );
        expect(() =>
          insertCheckpoint.run(
            'chk_bad',
            'msg_chk_bad',
            'unknown_kind',
            't',
            'p',
            'pending',
            nowIso,
            nowIso,
          ),
        ).toThrowError();
        expect(() =>
          insertCheckpoint.run(
            'chk_bad_status',
            'msg_chk_bad_status',
            'plan',
            't',
            'p',
            'skipped',
            nowIso,
            nowIso,
          ),
        ).toThrowError();
        // Deleting the run cascades its checkpoints.
        db.prepare("DELETE FROM runs WHERE id = 'run_keep_0024'").run();
        expect(
          db.prepare("SELECT COUNT(*) AS cnt FROM human_checkpoints WHERE id = 'chk_ok'").get(),
        ).toEqual({ cnt: 0 });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
