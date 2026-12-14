import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { recallMessages } from '../interaction/message-recall.js';
import { formatMessageLocalTime } from '../interaction/message-time.js';
import { createReplyStreamSanitizer, stripReplyTimestamps } from '../interaction/reply-hygiene.js';

describe('interaction message timestamps and read-only recall', () => {
  it('formats fixed absolute local times for explicit recall across time zones', () => {
    expect(formatMessageLocalTime('2026-03-01T01:30:00.000Z', 'Asia/Shanghai')).toBe(
      '2026-03-01 09:30',
    );
    expect(formatMessageLocalTime('2026-03-01T01:30:00.000Z', 'UTC')).toBe('2026-03-01 01:30');
    expect(formatMessageLocalTime('not-a-date', 'UTC')).toBe('');
    expect(formatMessageLocalTime('2026-03-01T01:30:00.000Z', 'Not/AZone')).toBe(
      '2026-03-01 01:30',
    );
  });

  it('strips leaked bracketed timestamps from streamed replies without harming normal dates', () => {
    expect(
      stripReplyTimestamps('[2026-12-14 23:09] 「小萝」——好。\n[2026-12-14 23:12] 当然可以。'),
    ).toBe('「小萝」——好。\n当然可以。');
    expect(stripReplyTimestamps('今天是 2026-12-14，[2026-12-14 23:12]记下了。')).toBe(
      '今天是 2026-12-14，记下了。',
    );

    const sanitizer = createReplyStreamSanitizer();
    const chunks = [
      '[2026-12-14 23:09] 「小萝」',
      '——好。\n[2026-12',
      '-14 23:12] 当然可以。',
      '今天 [2026-12-14 23:12] 微风不错。',
    ];
    const streamed = chunks.map((chunk) => sanitizer.push(chunk)).join('') + sanitizer.flush();
    expect(streamed).toBe('「小萝」——好。\n当然可以。今天 微风不错。');
  });

  it('recalls only dialogue rows, respects branch scope, and filters by time or exact id', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const insert = db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const insertFts = db.prepare(
        'INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)',
      );
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
           VALUES ('thread_branch', 'branch', '旧事', 0, ?, ?)`,
        ).run('2025-12-31T22:00:00.000Z', '2025-12-31T22:00:00.000Z');
        insert.run(
          'm_old_1',
          'thread_main',
          'user',
          JSON.stringify({ text: 'Please draft the launch note.' }),
          '2026-01-01T08:00:00.000Z',
        );
        insertFts.run('m_old_1', 'thread_main', 'Please draft the launch note.');
        insert.run(
          'm_old_2',
          'thread_main',
          'ailora',
          JSON.stringify({ text: '好的，我先写提纲。' }),
          '2026-01-01T08:05:00.000Z',
        );
        insertFts.run('m_old_2', 'thread_main', '好的，我先写提纲。');
        insert.run(
          'm_other_thread',
          'thread_branch',
          'user',
          JSON.stringify({ text: '很久以前的安排。' }),
          '2025-12-31T23:00:00.000Z',
        );
        insertFts.run('m_other_thread', 'thread_branch', '很久以前的安排。');
        insert.run(
          'm_card',
          'thread_main',
          'card',
          JSON.stringify({ text: 'Please draft the launch note.' }),
          '2026-01-01T08:06:00.000Z',
        );
        insertFts.run('m_card', 'thread_main', 'Please draft the launch note.');
      });
      const before = (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number })
        .cnt;

      const branch = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'Asia/Shanghai',
      });
      expect(branch.map((m) => m.id)).toEqual(['m_old_1', 'm_old_2']);
      expect(branch[0]?.local_time).toBe('2026-01-01 16:00');
      expect(branch[0]?.role).toBe('user');

      const byQuery = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: 'launch',
      });
      expect(byQuery.map((m) => m.id)).toEqual(['m_old_1']);

      const byChineseQuery = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        query: '很久以前',
        scope: 'all',
      });
      expect(byChineseQuery.map((m) => m.id)).toEqual(['m_other_thread']);

      const byTime = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        after: '2026-01-01T08:04:00.000Z',
      });
      expect(byTime.map((m) => m.id)).toEqual(['m_old_2']);

      const byId = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        messageId: 'm_old_1',
      });
      expect(byId).toHaveLength(1);
      expect(byId[0]?.text).toContain('launch note');

      // Read-only: recall never adds, edits, or deletes message rows.
      const after = (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number })
        .cnt;
      expect(after).toBe(before);
    } finally {
      db.close();
    }
  });
});
