import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { recallMessages } from '../interaction/message-recall.js';
import {
  projectEventPayloadForRead,
  projectMessageContentForWrite,
  projectMessageContentJsonForRole,
  projectStoredSummaryText,
} from '../interaction/message-projection.js';
import {
  createReplyTextProjector,
  projectReplyText,
  stripReplyTimestamps,
} from '../interaction/reply-projection.js';
import {
  ModelGateway,
  createModelTextProjector,
  projectModelText,
  projectTransportText,
  type TierCatalog,
} from '../llm/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function feedChunks(
  chunks: readonly string[],
  factory: () => { push(chunk: string): string; flush(): string },
): string {
  const projector = factory();
  let out = '';
  for (const chunk of chunks) out += projector.push(chunk);
  out += projector.flush();
  return out;
}

describe('ADR-0041 Phase 4 canonical text projection', () => {
  it('strips provider control markup, reasoning blocks, and wrapper XML while preserving ordinary prose', () => {
    const cases: Array<[string, string]> = [
      ['<think>隐藏推理</think>可见回复', '可见回复'],
      ['开头<think>a < b</think>可见回复', '开头可见回复'],
      [
        '「三篇短文」已经做好。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]',
        '「三篇短文」已经做好。',
      ],
      ['摘要</summary>', '摘要'],
      ['<summary>摘要</summary>', '<summary>摘要'],
      ['a <|x|> b', 'a  b'],
      [
        '<details><summary>展开</summary><p>正文</p></details>',
        '<details><summary>展开</summary><p>正文</p></details>',
      ],
      ['<div data-dsml="1">hello</div>', '<div data-dsml="1">hello</div>'],
      ['我们可以用 < b 说明 dsml > 这个词', '我们可以用 < b 说明 dsml > 这个词'],
      ['第一段\n  \n第二段', '第一段\n\n第二段'],
    ];
    for (const [raw, expected] of cases) {
      expect(projectModelText(raw)).toBe(expected);
      expect(feedChunks([raw], () => createModelTextProjector())).toBe(expected);
      expect(feedChunks(Array.from(raw), () => createModelTextProjector())).toBe(expected);
    }
    expect(projectModelText('<summary>摘要</summary>', { stripXmlTags: true })).toBe('摘要');
    expect(
      projectModelText('<tool_calls></tool_calls><summary>摘要</summary>正文', {
        stripXmlTags: true,
      }),
    ).toBe('摘要正文');
  });

  it('handles UTF-16 surrogate splits and U+FFFD relay noise consistently across stream and generate projection', () => {
    const raw = 'Hello \uD83D\uDE00 东\uFFFD西';
    expect(projectTransportText('那个端口上开着的东\uFFFD西')).toBe('那个端口上开着的东西');
    expect(projectTransportText('这是测试 \\uFFFD 字符串: \uFFFD', true)).toContain('\uFFFD');
    expect(projectModelText(raw)).toBe('Hello 😀 东西');
    expect(projectModelText(raw, { allowReplacementChar: true })).toBe('Hello 😀 东\uFFFD西');
    expect(
      feedChunks(['Hello \uD83D', '\uDE00 东\uFFFD西'], () => createModelTextProjector()),
    ).toBe('Hello 😀 东西');
    const reply = feedChunks(['Hello \uD83D', '\uDE00 东\uFFFD西'], () =>
      createReplyTextProjector(),
    );
    expect(reply).toBe('Hello 😀 东西');
  });

  it('keeps reply stream and final projection byte-identical while timestamps remain a display formatter', () => {
    expect(
      stripReplyTimestamps('[2026-12-14 23:09] 「小萝」——好。\n[2026-12-14 23:12] 当然可以。'),
    ).toBe('「小萝」——好。\n当然可以。');
    expect(stripReplyTimestamps('今天是 2026-12-14，[2026-12-14 23:12]记下了。')).toBe(
      '今天是 2026-12-14，记下了。',
    );

    const cases: Array<[string, string]> = [
      ['[2026-12-17 10:00] 早上好<think>x</think></summary>\n<｜｜DSML｜｜x', '早上好'],
      ['开头\n  [2026-12-17 10:00] 事件', '开头\n  事件'],
      ['事件 [2026-12-17 10:00]\n下一行', '事件 下一行'],
      ['事件 [2026-12-17 10:00]\n  \n下一行', '事件 下一行'],
      ['x [2026-12-17 10:00] [2026-12-17 11:00] y', 'x y'],
      ['[[2026-12-17 10:00] y', '[y'],
      ['a\n  [2026-12-17 10:00]\n  \t<div>', 'a\n\n  \t<div>'],
      ['\u3000[2026-12-17] 事件', '事件'],
      ['已经做好。｜｜DSML｜｜ parameter name="x">["a"]', '已经做好。'],
      ['a <summary>b</summary>', 'a <summary>b'],
      [
        '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
        '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
      ],
    ];
    for (const [raw, expected] of cases) {
      expect(projectReplyText(raw)).toBe(expected);
      expect(feedChunks(Array.from(raw), () => createReplyTextProjector())).toBe(expected);
    }
  });

  it('is idempotent and stream/final-identical when a later filter exposes trailing wrappers', () => {
    const modelCases = [
      '正文。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]',
      '正文。</summary>  ',
      '<summary>摘要</summary>',
      '第一段\n\n</summary>\n<｜｜DSML｜｜x',
    ];
    for (const raw of modelCases) {
      const once = projectModelText(raw);
      expect(projectModelText(once)).toBe(once);
      expect(feedChunks(Array.from(raw), () => createModelTextProjector())).toBe(once);
    }
    for (const raw of ['<summary>摘要</summary>', '正文</summary>']) {
      const once = projectModelText(raw, { stripXmlTags: true });
      expect(projectModelText(once, { stripXmlTags: true })).toBe(once);
      expect(
        feedChunks(Array.from(raw), () => createModelTextProjector({ stripXmlTags: true })),
      ).toBe(once);
    }

    const replyCases: Array<[string, string]> = [
      ['答复。</summary>[2026-12-17 10:00]', '答复。'],
      ['正文。</summary>\n｜｜DSML｜｜ parameter name="x">["a"]', '正文。'],
      ['答复。[2026-12-17 10:00]</summary>', '答复。'],
      ['[2026-12-17 10:00] 答复。</summary>\n<｜｜DSML｜｜x', '答复。'],
    ];
    for (const [raw, expected] of replyCases) {
      expect(projectReplyText(raw)).toBe(expected);
      expect(projectReplyText(projectReplyText(raw))).toBe(expected);
      expect(feedChunks([raw], () => createReplyTextProjector())).toBe(expected);
      expect(feedChunks(Array.from(raw), () => createReplyTextProjector())).toBe(expected);
      const chunks = raw.match(/.{1,2}/gu) ?? [];
      expect(feedChunks(chunks, () => createReplyTextProjector())).toBe(expected);
    }
  });

  it('projects message writes and legacy stored message reads through one role-aware adapter', () => {
    const legacyAilora = JSON.stringify({
      text: '[2026-12-17 10:00] 旧答复。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]',
    });
    expect(projectMessageContentJsonForRole('ailora', legacyAilora)).toBe(
      JSON.stringify({ text: '旧答复。' }),
    );
    expect(projectMessageContentJsonForRole('user', legacyAilora)).toBe(legacyAilora);
    expect(projectMessageContentJsonForRole('ailora', '{not json')).toBe('{not json');

    const write = projectMessageContentForWrite('ailora', {
      text: '<think>hidden</think>整理好了。</summary>\n<｜｜DSML｜｜x',
      blocks: [{ type: 'text' }],
    });
    expect(write).toEqual({ text: '整理好了。', blocks: [{ type: 'text' }] });
    const userContent = { text: '<summary>用户原文</summary>' };
    expect(projectMessageContentForWrite('user', userContent)).toBe(userContent);
    expect(projectStoredSummaryText('摘要。</summary>\n<｜｜DSML｜｜x')).toBe('摘要。');

    expect(projectMessageContentForWrite('ailora', { text: '东\uFFFD西' })).toEqual({
      text: '东西',
    });
    const markedWrite = projectMessageContentForWrite(
      'ailora',
      { text: '字符 \uFFFD 保留。' },
      { allowReplacementChar: true },
    );
    expect(markedWrite).toEqual({
      text: '字符 \uFFFD 保留。',
      preserve_replacement_char: true,
    });
    expect(
      JSON.parse(projectMessageContentJsonForRole('ailora', JSON.stringify(markedWrite))),
    ).toEqual({ text: '字符 \uFFFD 保留。' });
    expect(
      projectEventPayloadForRead({
        role: 'ailora',
        content: { text: '字符 \uFFFD 保留。', preserve_replacement_char: true },
      }),
    ).toEqual({ role: 'ailora', content: { text: '字符 \uFFFD 保留。' } });
    expect(
      projectEventPayloadForRead({
        role: 'ailora',
        content: { text: '事件旧答复。</summary>\n<｜｜DSML｜｜x' },
      }),
    ).toEqual({ role: 'ailora', content: { text: '事件旧答复。' } });
    const userEvent = { role: 'user', content: { text: '<summary>原文</summary>' } };
    expect(projectEventPayloadForRead(userEvent)).toBe(userEvent);

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_legacy_projection', 'thread_main', 'ailora', ?, '2026-12-17T01:00:00.000Z')`,
        ).run(legacyAilora);
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_user_projection', 'thread_main', 'user', ?, '2026-12-17T01:01:00.000Z')`,
        ).run(JSON.stringify({ text: '<summary>用户原文</summary>' }));
      });
      const recalled = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'UTC',
        limit: 12,
      });
      expect(recalled.find((row) => row.id === 'msg_legacy_projection')?.text).toBe('旧答复。');
      expect(recalled.find((row) => row.id === 'msg_user_projection')?.text).toBe(
        '<summary>用户原文</summary>',
      );
      const rawStored = db
        .prepare("SELECT content_json FROM messages WHERE id = 'msg_legacy_projection'")
        .get() as { content_json: string };
      expect(rawStored.content_json).toBe(legacyAilora);
    } finally {
      db.close();
    }
  });

  it('applies canonical projection in ModelGateway generateText and streamText', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-projection-gw-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('projection-test-master-key');
    vault.setSecret('cred://openai', 'sk-projection-test');
    const raw =
      '开头<think>内部推理</think>可见回复</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: raw }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }),
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'proj1' },
            { type: 'text-delta', id: 'proj1', delta: '开头<thi' },
            { type: 'text-delta', id: 'proj1', delta: 'nk>内部推理</think>可' },
            { type: 'text-delta', id: 'proj1', delta: '见回复</summary>\n<｜｜DS' },
            { type: 'text-delta', id: 'proj1', delta: 'ML｜｜ parameter name="x">["a"]' },
            { type: 'text-end', id: 'proj1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });
    const catalog: TierCatalog = {
      balanced: [
        {
          provider: 'openai',
          modelId: 'projection-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    };
    const gateway = new ModelGateway({
      db,
      vault,
      catalog,
      resolveLanguageModel: () => model,
    });
    try {
      const generated = await gateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr-projection-generate',
        prompt: 'hello',
      });
      expect(generated.text).toBe('开头可见回复');

      const handle = await gateway.streamText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr-projection-stream',
        prompt: 'hello',
      });
      let streamed = '';
      for await (const delta of handle.textStream) streamed += delta;
      const finalized = await handle.finalize();
      expect(streamed).toBe('开头可见回复');
      expect(finalized.text).toBe('开头可见回复');
    } finally {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
