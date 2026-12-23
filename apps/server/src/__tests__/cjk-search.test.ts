import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildSearchFtsQuery,
  buildSearchIndexColumns,
  flushSearchIndex,
  openAiloraDatabase,
  rebuildSearchIndex,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { recallMessages } from '../interaction/message-recall.js';
import { MemorySteward } from '../steward/index.js';

const sourceMigrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));

function insertDialogueMessage(
  db: DatabaseSync,
  input: {
    readonly id: string;
    readonly role?: 'user' | 'ailora';
    readonly text: string;
    readonly createdAt?: string;
  },
): void {
  db.prepare(
    `INSERT INTO messages (id, thread_id, role, content_json, created_at)
     VALUES (?, 'thread_main', ?, ?, ?)`,
  ).run(
    input.id,
    input.role ?? 'user',
    JSON.stringify({ text: input.text }),
    input.createdAt ?? '2026-12-20T00:00:00.000Z',
  );
}

function spyPreparedSql(db: DatabaseSync): {
  readonly db: DatabaseSync;
  readonly statements: string[];
} {
  const statements: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;
  return { db: proxy, statements };
}

describe('ADR-0077 CJK bigram FTS search projections', () => {
  it('projects Han runs into overlapping bigrams and exposes single-character unigrams', () => {
    const columns = buildSearchIndexColumns('去京都三日游 TypeScript2026，AI。');
    expect(columns.bodyText).toContain('京都 都三 三日');
    expect(columns.unigrams).toContain('京');
    expect(columns.bodyText).toContain('typescript2026');
    expect(buildSearchFtsQuery('京都三日')).toBe('({body_text} : "京都 都三 三日")');
    expect(buildSearchFtsQuery('京都 abc')).toBe('({body_text} : "京都") OR ({body_text} : "abc")');
    expect(buildSearchFtsQuery('京')).toBe('({unigrams} : "京")');
    expect(buildSearchFtsQuery('%%%')).toBeNull();
  });

  it('recalls Chinese continuous phrases, multi-word queries, single chars, and mixed text in messages', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        insertDialogueMessage(db, {
          id: 'm_kyoto',
          text: '我打算去京都三日游，用 TypeScript2026 记录行程。',
          createdAt: '2026-12-20T01:00:00.000Z',
        });
        insertDialogueMessage(db, {
          id: 'm_split',
          text: '京都和三日是两段分开的文字。',
          createdAt: '2026-12-20T01:01:00.000Z',
        });
        insertDialogueMessage(db, {
          id: 'm_else',
          text: '今天整理书桌。',
          createdAt: '2026-12-20T01:02:00.000Z',
        });
      });

      const phrase = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '京都三日',
      });
      expect(phrase.map((m) => m.id)).toEqual(['m_kyoto']);

      const multi = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '京都 书桌',
      });
      expect(multi.map((m) => m.id).sort()).toEqual(['m_else', 'm_kyoto', 'm_split']);

      const single = recallMessages({ db, threadId: 'thread_main', timeZone: 'UTC', query: '京' });
      expect(single.map((m) => m.id)).toEqual(['m_kyoto', 'm_split']);

      const mixed = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: 'TYPESCRIPT2026',
      });
      expect(mixed.map((m) => m.id)).toEqual(['m_kyoto']);

      const empty = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '完全不存在的词组',
      });
      expect(empty).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('recalls Chinese phrases in active claims, respects phrase relevance and tier/scope filters', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const kyoto = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户计划春天去京都三日游，用 TypeScript 记录攻略',
        sourceQuote: '春天去京都三日游',
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '京都和三日是两条独立备忘',
        sourceQuote: '独立备忘',
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'pending',
        text: '用户计划春天去京都三日游',
        sourceQuote: '待确认的京都计划',
      });

      const recalled = steward.recallClaims({ query: '京都三日' });
      expect(recalled.map((entry) => entry.claim.id)).toEqual([kyoto.id]);

      const single = steward.recallClaims({ query: '游' });
      expect(single.some((entry) => entry.claim.id === kyoto.id)).toBe(true);

      const mixed = steward.recallClaims({ query: 'TYPESCRIPT' });
      expect(mixed.some((entry) => entry.claim.id === kyoto.id)).toBe(true);

      // Pending claims stay out of normal recall.
      const pending = steward.recallClaims({ query: '京都三日', includePending: true });
      expect(pending.length).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  it('indexes deliverable-only message block titles like the legacy projection', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('m_deliverable', 'thread_main', 'ailora', ?, ?)`,
        ).run(
          JSON.stringify({
            text: '',
            blocks: [
              {
                type: 'delivery_group',
                items: [{ title: '京都旅行手册' }, { title: '三日行程清单' }],
              },
            ],
          }),
          '2026-12-20T04:00:00.000Z',
        );
      });

      flushSearchIndex(db);
      const projected = db
        .prepare('SELECT body_text, unigrams FROM messages_search_fts WHERE message_id = ?')
        .get('m_deliverable') as { body_text: string; unigrams: string } | undefined;
      expect(projected?.body_text).toContain('京都 都旅 旅行 行手 手册');
      expect(projected?.unigrams).toContain('京');

      const ftsQuery = buildSearchFtsQuery('京都旅行手册');
      expect(ftsQuery).toBeTruthy();
      const matches = db
        .prepare('SELECT message_id FROM messages_search_fts WHERE messages_search_fts MATCH ?')
        .all(ftsQuery!) as Array<{ message_id: string }>;
      expect(matches.map((row) => row.message_id)).toEqual(['m_deliverable']);
    } finally {
      db.close();
    }
  });

  it('executes the new FTS MATCH path for Chinese queries instead of relying only on LIKE', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      insertDialogueMessage(db, { id: 'm_spy', text: '去京都三日游。' });
      const steward = new MemorySteward(db);
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '去京都三日游',
        sourceQuote: '去京都三日游',
      });

      const messageSpy = spyPreparedSql(db);
      const messages = recallMessages({
        db: messageSpy.db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '京都三日',
      });
      expect(messages.map((m) => m.id)).toEqual(['m_spy']);
      expect(
        messageSpy.statements.some(
          (sql) => sql.includes('messages_search_fts') && sql.includes('MATCH ?'),
        ),
      ).toBe(true);

      const claimSpy = spyPreparedSql(db);
      const claims = new MemorySteward(claimSpy.db).recallClaims({ query: '京都三日' });
      expect(claims).toHaveLength(1);
      expect(
        claimSpy.statements.some(
          (sql) => sql.includes('claims_search_fts') && sql.includes('MATCH ?'),
        ),
      ).toBe(true);

      // Legacy unicode61 tables were never populated by the direct message insert, proving the
      // projection tables (not legacy FTS or LIKE alone) produced the match.
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM messages_fts').get() as { cnt: number }).cnt,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('keeps projections synchronized across insert, update, delete, supersede and forget paths', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      expect(steward.recallClaims({ query: '京都' })).toEqual([]);

      withImmediateTx(db, () => {
        insertDialogueMessage(db, {
          id: 'm_sync',
          text: '旧内容：清晨散步。',
          createdAt: '2026-12-20T02:00:00.000Z',
        });
      });
      expect(
        recallMessages({ db, threadId: 'thread_main', timeZone: 'UTC', query: '清晨散步' }).map(
          (m) => m.id,
        ),
      ).toEqual(['m_sync']);

      db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify({ text: '新内容：夜间读诗。' }),
        'm_sync',
      );
      expect(
        recallMessages({ db, threadId: 'thread_main', timeZone: 'UTC', query: '夜间读诗' }).map(
          (m) => m.id,
        ),
      ).toEqual(['m_sync']);
      expect(
        recallMessages({ db, threadId: 'thread_main', timeZone: 'UTC', query: '清晨散步' }),
      ).toEqual([]);

      db.prepare('DELETE FROM messages WHERE id = ?').run('m_sync');
      expect(
        recallMessages({ db, threadId: 'thread_main', timeZone: 'UTC', query: '夜间读诗' }),
      ).toEqual([]);

      const claim = steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户喜欢龙井茶',
        sourceQuote: '喜欢龙井茶',
      });
      expect(steward.recallClaims({ query: '龙井' }).map((entry) => entry.claim.id)).toEqual([
        claim.id,
      ]);

      steward.upsertClaim({
        id: claim.id,
        topic: 'preference',
        tier: 'core',
        text: '用户喜欢武夷岩茶',
        sourceQuote: '喜欢武夷岩茶',
      });
      expect(steward.recallClaims({ query: '武夷' }).map((entry) => entry.claim.id)).toEqual([
        claim.id,
      ]);
      const row = db
        .prepare('SELECT body_text, unigrams FROM claims_search_fts WHERE claim_id = ?')
        .get(claim.id) as { body_text: string; unigrams: string } | undefined;
      expect(row?.body_text).toContain('武夷');
      expect(row?.body_text).not.toContain('龙井');
      expect(row?.unigrams).toContain('武');
      expect(row?.unigrams).not.toContain('龙');

      const replacement = steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户改喝乌龙茶',
        sourceQuote: '改喝乌龙茶',
        supersedesClaimId: claim.id,
      });
      expect(steward.recallClaims({ query: '乌龙' }).map((entry) => entry.claim.id)).toEqual([
        replacement.id,
      ]);
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM claims_search_fts WHERE claim_id = ?')
            .get(claim.id) as { cnt: number }
        ).cnt,
      ).toBe(0);

      steward.forgetClaim(replacement.id);
      expect(steward.recallClaims({ query: '乌龙' })).toEqual([]);
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM claims_search_fts WHERE claim_id = ?')
            .get(replacement.id) as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('escapes LIKE wildcards and handles punctuation-only or hostile query strings', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        insertDialogueMessage(db, {
          id: 'm_percent',
          text: '进度 100% 完成',
          createdAt: '2026-12-20T03:00:00.000Z',
        });
        insertDialogueMessage(db, {
          id: 'm_underscore',
          text: '字段 draft_id 已保存',
          createdAt: '2026-12-20T03:01:00.000Z',
        });
        insertDialogueMessage(db, {
          id: 'm_plain',
          text: '普通记录',
          createdAt: '2026-12-20T03:02:00.000Z',
        });
      });

      // Punctuation-only queries fall back to escaped LIKE, never wildcard-match everything.
      const percent = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '%',
      });
      expect(percent.map((m) => m.id)).toEqual(['m_percent']);

      const underscore = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '_',
      });
      expect(underscore.map((m) => m.id)).toEqual(['m_underscore']);

      const hostile = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: `%" OR 1=1 -- '`,
      });
      expect(hostile).toEqual([]);

      const impossible = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '%%%___',
      });
      expect(impossible).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('upgrades a legacy 0042 database, backfills existing rows, and restores projections from backup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-cjk-search-'));
    const legacyMigrations = join(root, 'legacy-migrations');
    mkdirSync(legacyMigrations, { recursive: true });
    for (const name of readdirSync(sourceMigrationsDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (Number.parseInt(name.slice(0, 4), 10) >= 43) continue;
      copyFileSync(join(sourceMigrationsDir, name), join(legacyMigrations, name));
    }

    const sourceDb = openAiloraDatabase({ dbPath: ':memory:' });
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    const srcDir = join(root, 'src');
    const targetDir = join(root, 'target');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    try {
      runMigrations(sourceDb, legacyMigrations);
      expect(
        (
          sourceDb.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0042');

      insertDialogueMessage(sourceDb, {
        id: 'm_legacy_cn',
        text: '旧库里的京都三日行程。',
        createdAt: '2026-12-19T00:00:00.000Z',
      });
      sourceDb
        .prepare(
          `INSERT INTO claims (
             id, topic, tier, text, salience, sensitivity, source_quote, status,
             version, last_accessed_at, created_at, updated_at
           ) VALUES ('clm_legacy_cn', 'fact', 'core', '用户计划春天去京都三日游', 0.8,
                     'normal', '春天去京都三日游', 'active', 1, ?, ?, ?)`,
        )
        .run('2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z');

      const applied = runMigrations(sourceDb);
      expect(applied.map((m) => m.version)).toContain('0043');
      expect(
        (
          sourceDb.prepare('SELECT COUNT(*) AS cnt FROM search_index_pending').get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(
        (
          sourceDb.prepare('SELECT COUNT(*) AS cnt FROM messages_search_fts').get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(1);

      expect(
        recallMessages({
          db: sourceDb,
          threadId: 'thread_main',
          timeZone: 'UTC',
          query: '京都三日',
        }).map((m) => m.id),
      ).toEqual(['m_legacy_cn']);
      expect(
        new MemorySteward(sourceDb)
          .recallClaims({ query: '京都三日' })
          .map((entry) => entry.claim.id),
      ).toEqual(['clm_legacy_cn']);

      runMigrations(targetDb);
      const backup = exportBackupZip(sourceDb, srcDir, ['conversations', 'memories']);
      const restored = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: backup.buffer },
        false,
      );
      expect(restored.ok).toBe(true);

      expect(
        recallMessages({
          db: targetDb,
          threadId: 'thread_main',
          timeZone: 'UTC',
          query: '京都三日',
        }).map((m) => m.id),
      ).toEqual(['m_legacy_cn']);
      expect(
        new MemorySteward(targetDb)
          .recallClaims({ query: '京都三日' })
          .map((entry) => entry.claim.id),
      ).toEqual(['clm_legacy_cn']);
      expect(
        (
          targetDb.prepare('SELECT COUNT(*) AS cnt FROM search_index_pending').get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);

      // Full rebuild recovers projections even if the derived tables are emptied.
      targetDb.exec('DELETE FROM messages_search_fts; DELETE FROM claims_search_fts;');
      rebuildSearchIndex(targetDb);
      expect(
        recallMessages({
          db: targetDb,
          threadId: 'thread_main',
          timeZone: 'UTC',
          query: '京都三日',
        }).map((m) => m.id),
      ).toEqual(['m_legacy_cn']);
      expect(
        (targetDb.prepare('SELECT COUNT(*) AS cnt FROM claims_search_fts').get() as { cnt: number })
          .cnt,
      ).toBe(1);
    } finally {
      sourceDb.close();
      targetDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
