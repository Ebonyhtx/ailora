import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  buildSearchFtsQuery,
  flushSearchIndex,
  goalBlobRelPath,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { decryptBackupEnvelope, encryptBackupBuffer } from '../interaction/backup.js';
import { MemorySteward, runNightlyHousekeeping } from '../steward/index.js';

function createExecSpyDb(
  db: DatabaseSync,
  onExec?: (sql: string) => void,
): {
  readonly db: DatabaseSync;
  readonly execCalls: string[];
} {
  const execCalls: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          execCalls.push(sql);
          onExec?.(sql);
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;
  return { db: proxy, execCalls };
}

describe('Batch-4 Task 4A: Backend main-thread anti-stall optimizations', () => {
  it('runs encryptBackupBuffer and decryptBackupEnvelope asynchronously via libuv scrypt without blocking the event loop', async () => {
    const payload = Buffer.from('PK\x03\x04ailora-async-backup-payload-测试中文', 'utf8');
    const passphrase = 'correct-horse-battery-staple';

    // Prove encryptBackupBuffer yields to the event loop while scrypt runs on the threadpool.
    let encryptSettled = false;
    let tickRanWhileEncryptPending = false;
    const encryptPromise = encryptBackupBuffer(payload, passphrase, '2026-12-31T00:00:00.000Z');
    expect(encryptPromise).toBeInstanceOf(Promise);
    const trackedEncrypt = encryptPromise.finally(() => {
      encryptSettled = true;
    });
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        tickRanWhileEncryptPending = !encryptSettled;
        resolve();
      });
    });
    const envelope = await trackedEncrypt;
    expect(tickRanWhileEncryptPending).toBe(true);
    expect(envelope.format).toBe('ailora-enc-v1');
    expect(envelope.schema_version).toBe('2.0');
    expect(envelope.kdf).toEqual({ name: 'scrypt', N: 16_384, r: 8, p: 1, key_len: 32 });
    const rawCipher = Buffer.from(envelope.ciphertext_b64, 'base64');
    expect(rawCipher.includes(Buffer.from('ailora-async-backup-payload'))).toBe(false);

    // Prove decryptBackupEnvelope also runs asynchronously and round-trips byte-identically.
    let decryptSettled = false;
    let tickRanWhileDecryptPending = false;
    const decryptPromise = decryptBackupEnvelope(envelope, passphrase);
    expect(decryptPromise).toBeInstanceOf(Promise);
    const trackedDecrypt = decryptPromise.finally(() => {
      decryptSettled = true;
    });
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        tickRanWhileDecryptPending = !decryptSettled;
        resolve();
      });
    });
    const decrypted = await trackedDecrypt;
    expect(tickRanWhileDecryptPending).toBe(true);
    expect(decrypted.equals(payload)).toBe(true);

    // Error semantics remain identical to the previous synchronous contract.
    await expect(encryptBackupBuffer(payload, 'short')).rejects.toMatchObject({
      code: 'ERR_VALIDATION',
    });
    await expect(decryptBackupEnvelope(envelope, 'short')).rejects.toMatchObject({
      code: 'ERR_VALIDATION',
    });
    await expect(decryptBackupEnvelope({ format: 'bad' }, passphrase)).rejects.toMatchObject({
      code: 'ERR_VALIDATION',
    });
    await expect(decryptBackupEnvelope(envelope, 'wrong-passphrase-123')).rejects.toMatchObject({
      code: 'ERR_VAULT_DECRYPT_FAILED',
    });

    const tampered = {
      ...envelope,
      ciphertext_b64: Buffer.from(rawCipher.map((b, i) => (i === 0 ? b ^ 0xff : b))).toString(
        'base64',
      ),
    };
    await expect(decryptBackupEnvelope(tampered, passphrase)).rejects.toBeInstanceOf(AiloraError);
  });

  it('uses non-blocking PRAGMA wal_checkpoint(PASSIVE) during scheduled housekeeping instead of TRUNCATE', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b4-wal-'));
    try {
      runMigrations(db);
      const spy = createExecSpyDb(db);
      runNightlyHousekeeping({ db: spy.db, dataDir });

      expect(
        spy.execCalls.some(
          (sql) => sql.includes('wal_checkpoint(PASSIVE)') && sql.includes('PRAGMA optimize'),
        ),
      ).toBe(true);
      expect(spy.execCalls.some((sql) => sql.includes('wal_checkpoint(TRUNCATE)'))).toBe(false);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('pre-reads and tokenizes library/workspace documents outside BEGIN IMMEDIATE and handles vanishing/soft-deleted files cleanly', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b4-search-io-'));
    try {
      runMigrations(db);
      const libDir = join(dataDir, 'library');
      mkdirSync(libDir, { recursive: true });
      const docAbsPath = join(libDir, 'kyoto-notes.md');
      const docBody = '# 京都旅行笔记\n\n岚山竹林与宇治抹茶攻略。\n';
      writeFileSync(docAbsPath, docBody, 'utf8');
      const docHash = createHash('sha256').update(docBody, 'utf8').digest('hex');

      const wsBody = '# 项目规划\n\n深圳硬件原型打样清单。\n';
      const wsSha = createHash('sha256').update(wsBody, 'utf8').digest('hex');
      const wsRelPath = goalBlobRelPath('gol_perf', wsSha);
      const wsAbsPath = join(dataDir, wsRelPath);
      mkdirSync(dirname(wsAbsPath), { recursive: true });
      writeFileSync(wsAbsPath, wsBody, 'utf8');

      const nowIso = '2026-12-31T00:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, storage_path, content_hash, bytes,
             tags_json, created_at
           ) VALUES ('lib_cn_1', '京都旅行笔记.md', 'markdown', 'text/markdown', 'library/kyoto-notes.md', ?, ?, '[]', ?)`,
        ).run(docHash, Buffer.byteLength(docBody, 'utf8'), nowIso);

        db.prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, storage_path, content_hash, bytes,
             tags_json, created_at
           ) VALUES ('lib_missing', '已消失文档.md', 'markdown', 'text/markdown', 'library/gone.md', 'deadbeef', 12, '[]', ?)`,
        ).run(nowIso);

        db.prepare(
          `INSERT INTO goals (id, kind, title, status, created_at, updated_at)
           VALUES ('gol_perf', 'goal', '硬件原型', 'active', ?, ?)`,
        ).run(nowIso, nowIso);
        db.prepare(
          `INSERT INTO goal_workspace_revisions (goal_id, rev, parent_rev, manifest_json, message_md, created_at)
           VALUES ('gol_perf', 1, NULL, '[]', 'init', ?)`,
        ).run(nowIso);
        db.prepare(
          `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at)
           VALUES ('gol_perf', 1, ?)`,
        ).run(nowIso);
        db.prepare(
          `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
           VALUES ('gol_perf', 1, 'notes/plan.md', ?, ?, ?)`,
        ).run(wsSha, Buffer.byteLength(wsBody, 'utf8'), nowIso);
      });

      // Remove the files from disk AT the exact instant BEGIN IMMEDIATE starts: if disk reads
      // still occurred inside BEGIN IMMEDIATE, indexing would fail with ENOENT and insert 0 rows.
      let removedOnBegin = false;
      const spy = createExecSpyDb(db, (sql) => {
        if (sql === 'BEGIN IMMEDIATE' && !removedOnBegin) {
          removedOnBegin = true;
          rmSync(docAbsPath, { force: true });
          rmSync(wsAbsPath, { force: true });
        }
      });

      const flushed = flushSearchIndex(spy.db, dataDir);
      expect(removedOnBegin).toBe(true);
      expect(flushed).toBeGreaterThanOrEqual(3);

      const libQuery = buildSearchFtsQuery('宇治抹茶');
      const libHits = db
        .prepare('SELECT item_id FROM library_search_fts WHERE library_search_fts MATCH ?')
        .all(libQuery!) as Array<{ item_id: string }>;
      expect(libHits.map((r) => r.item_id)).toEqual(['lib_cn_1']);

      const wsQuery = buildSearchFtsQuery('硬件原型');
      const wsHits = db
        .prepare(
          'SELECT goal_id, path FROM workspace_search_fts WHERE workspace_search_fts MATCH ?',
        )
        .all(wsQuery!) as Array<{ goal_id: string; path: string }>;
      expect(wsHits).toEqual([{ goal_id: 'gol_perf', path: 'notes/plan.md' }]);

      // Missing file (`lib_missing`) was skipped cleanly without throwing and removed from pending.
      const remainingPending = (
        db.prepare('SELECT COUNT(*) AS cnt FROM search_index_pending').get() as { cnt: number }
      ).cnt;
      expect(remainingPending).toBe(0);

      // Concurrent soft-delete between pre-read and BEGIN IMMEDIATE must NOT commit stale FTS text.
      const doc2Abs = join(libDir, 'ephemeral.md');
      const doc2Body = '即将被删除的临时备忘：紫砂壶收藏。';
      writeFileSync(doc2Abs, doc2Body, 'utf8');
      const doc2Hash = createHash('sha256').update(doc2Body, 'utf8').digest('hex');
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, storage_path, content_hash, bytes,
             tags_json, created_at
           ) VALUES ('lib_ephemeral', '临时备忘.md', 'markdown', 'text/markdown', 'library/ephemeral.md', ?, ?, '[]', ?)`,
        ).run(doc2Hash, Buffer.byteLength(doc2Body, 'utf8'), nowIso);
      });
      let softDeletedBeforeCommit = false;
      const concurrentSpy = createExecSpyDb(db, (sql) => {
        if (sql === 'BEGIN IMMEDIATE' && !softDeletedBeforeCommit) {
          softDeletedBeforeCommit = true;
          db.prepare("UPDATE library_items SET deleted_at = ? WHERE id = 'lib_ephemeral'").run(
            nowIso,
          );
        }
      });
      flushSearchIndex(concurrentSpy.db, dataDir);
      expect(softDeletedBeforeCommit).toBe(true);
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM library_search_fts WHERE item_id = 'lib_ephemeral'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('flushes only lightweight messages/claims on hot recallClaims without triggering library/workspace indexing', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b4-scoped-flush-'));
    try {
      runMigrations(db);
      const libDir = join(dataDir, 'library');
      mkdirSync(libDir, { recursive: true });
      const docBody = '收藏文档：杭州龙井茶产地指南。';
      writeFileSync(join(libDir, 'tea.md'), docBody, 'utf8');
      const docHash = createHash('sha256').update(docBody, 'utf8').digest('hex');

      const nowIso = '2026-12-31T01:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, storage_path, content_hash, bytes,
             tags_json, created_at
           ) VALUES ('lib_tea', '龙井茶指南.md', 'markdown', 'text/markdown', 'library/tea.md', ?, ?, '[]', ?)`,
        ).run(docHash, Buffer.byteLength(docBody, 'utf8'), nowIso);
      });

      const steward = new MemorySteward(db);
      const claim = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '对花生过敏',
        sourceQuote: '对花生过敏',
        salience: 0.7,
        nowIso,
      });

      // Both `claim` and `library_item` are pending prior to recallClaims.
      const pendingBefore = db
        .prepare('SELECT entity_kind, entity_id FROM search_index_pending ORDER BY entity_kind ASC')
        .all() as Array<{ entity_kind: string; entity_id: string }>;
      expect(pendingBefore.map((r) => r.entity_kind)).toEqual(['claim', 'library_item']);

      // Hot chat recallClaims drains messages/claims ONLY and leaves library_item queued.
      const hits = steward.recallClaims({
        query: '我上次说我对什么过敏来着',
        allowFallback: false,
      });
      expect(hits.map((h) => h.claim.id)).toEqual([claim.id]);

      const pendingAfterRecall = db
        .prepare('SELECT entity_kind, entity_id FROM search_index_pending')
        .all() as Array<{ entity_kind: string; entity_id: string }>;
      expect(pendingAfterRecall).toEqual([{ entity_kind: 'library_item', entity_id: 'lib_tea' }]);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_search_fts').get() as { cnt: number }).cnt,
      ).toBe(0);

      // Subsequent recallClaims when only library_item is pending opens ZERO BEGIN IMMEDIATE txs.
      const spy = createExecSpyDb(db);
      const secondHits = new MemorySteward(spy.db).recallClaims({
        query: '花生过敏',
        allowFallback: false,
      });
      expect(secondHits.map((h) => h.claim.id)).toEqual([claim.id]);
      expect(spy.execCalls.filter((sql) => sql === 'BEGIN IMMEDIATE')).toHaveLength(0);

      // Full flush (used by /api/search per ADR-0079) drains and indexes the queued library item.
      const docFlushed = flushSearchIndex(db, dataDir);
      expect(docFlushed).toBe(1);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM search_index_pending').get() as { cnt: number })
          .cnt,
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_search_fts').get() as { cnt: number }).cnt,
      ).toBe(1);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
