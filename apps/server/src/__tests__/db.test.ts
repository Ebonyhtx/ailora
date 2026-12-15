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
      ]);

      const second = runMigrations(db);
      expect(second).toEqual([]);

      const meta = db.prepare('SELECT key, value FROM system_meta').all() as Array<{
        key: string;
        value: string;
      }>;
      expect(meta.find((r) => r.key === 'schema_version')?.value).toBe('0012');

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
              eventType: 'focus.updated',
              entityType: 'user_state',
              entityId: '1',
              payload: { focus_mode: 'work' },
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
});
