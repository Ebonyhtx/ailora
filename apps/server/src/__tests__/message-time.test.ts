import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { recallMessages } from '../interaction/message-recall.js';
import { formatMessageLocalTime } from '../interaction/message-time.js';
import {
  createReplyStreamSanitizer,
  stripReplyTimestamps,
  sanitizeReplyText,
} from '../interaction/reply-hygiene.js';
import { stripModelControlMarkup } from '../llm/index.js';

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

  it('strips malformed DSML control markup and stray summary wrappers from model prose', () => {
    const leaked =
      '「三篇短文」已经做好，打开就能读。</summary>\n<｜｜DSML｜｜ parameter name="deliverable_paths" string="false">["apps/app/index.html"]';
    expect(stripModelControlMarkup(leaked)).toBe('「三篇短文」已经做好，打开就能读。');
    expect(sanitizeReplyText(leaked)).toBe('「三篇短文」已经做好，打开就能读。');
    expect(stripModelControlMarkup('摘要</summary>')).toBe('摘要');
    expect(stripModelControlMarkup('<summary>摘要</summary>', { stripXmlTags: true })).toBe('摘要');
    expect(stripModelControlMarkup('<details><summary>展开</summary><p>正文</p></details>')).toBe(
      '<details><summary>展开</summary><p>正文</p></details>',
    );
    expect(stripModelControlMarkup('<div data-dsml="1">hello</div>')).toBe(
      '<div data-dsml="1">hello</div>',
    );
    expect(stripModelControlMarkup('我们可以用 < b 说明 dsml > 这个词')).toBe(
      '我们可以用 < b 说明 dsml > 这个词',
    );
  });

  it('suppresses split DSML fragments and trailing summary tags in streamed replies', () => {
    const sanitizer = createReplyStreamSanitizer();
    const chunks = [
      '「三篇短文」已经做好。</summ',
      'ary>\n<｜｜DS',
      'ML｜｜ parameter name="deliverable_paths" string="false">["apps/app/index.html"]',
    ];
    const streamed = chunks.map((chunk) => sanitizer.push(chunk)).join('') + sanitizer.flush();
    expect(streamed).toBe('「三篇短文」已经做好。');

    const trailing = createReplyStreamSanitizer();
    expect(trailing.push('已经做好。') + trailing.push('</summary>') + trailing.flush()).toBe(
      '已经做好。',
    );

    const html = createReplyStreamSanitizer();
    const normal = '<details><summary>展开</summary><p>正文</p></details>';
    expect(html.push(normal.slice(0, 18)) + html.push(normal.slice(18)) + html.flush()).toBe(
      normal,
    );

    const paired = createReplyStreamSanitizer();
    const pairedRaw = '<summary>展开</summary>';
    expect(paired.push(pairedRaw) + paired.flush()).toBe(sanitizeReplyText(pairedRaw));

    for (const plain of ['<div data-dsml="1">hello</div>', '我们可以用 < b 说明 dsml > 这个词']) {
      const safe = createReplyStreamSanitizer();
      expect(safe.push(plain.slice(0, 9)) + safe.push(plain.slice(9)) + safe.flush()).toBe(plain);
    }
  });

  it('keeps streamed sanitization byte-identical to final sanitizeReplyText across edge cases', () => {
    const cases: Array<[string, string]> = [
      ['第一段\n  \n第二段', '第一段\n\n第二段'],
      ['第一段\n\t\n第二段', '第一段\n\n第二段'],
      ['第一段\r\n  \r\n第二段', '第一段\r\n  \r\n第二段'],
      ['开头\n  [2026-12-17 10:00] 事件', '开头\n  事件'],
      ['开头\n  [2026-12-17 10:00]  [2026-12-17 11:00] 事件', '开头\n  事件'],
      ['今天是 [2026-12-17]。', '今天是 [2026-12-17]。'],
      ['[2026-12-17] 事件', '事件'],
      ['事件 [2026-12-17 10:00]\n下一行', '事件 下一行'],
      ['事件 [2026-12-17 10:00]\n  \n下一行', '事件 下一行'],
      ['x [2026-12-17 10:00] [2026-12-17 11:00] y', 'x y'],
      ['x [2026-12-17 10:00][2026-12-17 11:00] y', 'x y'],
      ['[[2026-12-17 10:00] y', '[y'],
      ['a\n  [2026-12-17 10:00]\n  \t<div>', 'a\n\n  \t<div>'],
      ['\u3000[2026-12-17] 事件', '事件'],
      ['a\n[2026-12-17 10:00]\u3000x', 'a\nx'],
      ['x [2026-12-17 10:00]\u3000[2026-12-17 11:00]\u3000y', 'x y'],
      ['已经做好。｜｜DSML｜｜ parameter name="x">["a"]', '已经做好。'],
      ['a < b ｜｜DSML｜｜ y', 'a < b'],
      ['a <foo <｜｜DSML｜｜x> b', 'a <foo'],
      ['a <foo <|x|> b', 'a <foo  b'],
      ['a <summary>b</summary>', 'a <summary>b'],
      ['a <summary>b</summary> <summary>c</summary>', 'a <summary>b</summary> <summary>c'],
      [
        '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
        '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
      ],
    ];
    for (const [raw, expected] of cases) {
      expect(sanitizeReplyText(raw)).toBe(expected);
      const whole = createReplyStreamSanitizer();
      expect(whole.push(raw) + whole.flush()).toBe(expected);
      const charByChar = createReplyStreamSanitizer();
      let streamed = '';
      for (const ch of raw) streamed += charByChar.push(ch);
      streamed += charByChar.flush();
      expect(streamed).toBe(expected);
    }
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
