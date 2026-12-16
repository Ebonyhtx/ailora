import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  AttentionTriageEngine,
  IdentityAndMarkdownProjector,
  MemorySteward,
  ThreadCompactor,
  estimateTextTokens,
  runMemoryDreaming,
  runNightlyHousekeeping,
  updateCharacterState,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

describe('apps/server MemorySteward, Bi-Temporal Claims, Markdown Projector & Housekeeping', () => {
  it('enforces provenance, bi-temporal validity, FTS forget isolation, rollback, and 3-file reconciliation', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-steward-'));
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dataDir, 'vault.enc'));
      vault.create('steward-test-master-key-1234');

      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'mini',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.1,
              outputCostPer1M: 0.2,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify([
                    {
                      topic: 'preference',
                      tier: 'core',
                      text: 'User prefers dark ink-slate theme after 21:00',
                      source_quote: 'I prefer dark ink-slate theme after 21:00',
                    },
                    {
                      topic: 'fact',
                      tier: 'archival',
                      text: 'Hallucinated unsupported fact',
                      source_quote: 'Quote not present in turn',
                    },
                  ]),
                },
              ],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
              warnings: [],
            }),
          }),
      });

      const steward = new MemorySteward(db, gateway);

      // Missing provenance fails closed
      expect(() =>
        steward.upsertClaim({
          topic: 'fact',
          text: 'Unsupported fact',
          sourceQuote: '   ',
        }),
      ).toThrowError(AiloraError);

      // Seed a conversation message to verify Delete Chat != Forget Memory semantics
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg-1', 'thread_main', 'user', '{"text":"Remember cats"}', '2026-12-12T09:00:00Z')`,
        ).run();
      });

      const postTurn = await steward.processTurnAsync({
        traceId: 'tr-post-1',
        threadId: 'thread_main',
        messageId: 'msg-1',
        userText: '记一下买猫砂，另外 I prefer dark ink-slate theme after 21:00',
        nowIso: '2026-12-12T09:05:00Z',
      });
      expect(postTurn.capturedSpark?.content).toContain('买猫砂');
      // Only verified quote enters claims; hallucinated claim is dropped
      expect(postTurn.extractedClaims).toHaveLength(1);
      const claim1 = postTurn.extractedClaims[0]!;
      expect(claim1.text).toContain('ink-slate');

      // Update & rollback test
      steward.upsertClaim({
        id: claim1.id,
        topic: 'preference',
        tier: 'core',
        text: 'User switched to celadon-mist theme',
        sourceQuote: 'Switch to celadon-mist',
        nowIso: '2026-12-12T10:00:00Z',
      });
      const rolled = steward.rollbackClaimToVersion(claim1.id, 1);
      expect(rolled.text).toContain('ink-slate');
      expect(rolled.version).toBe(3);

      // Bi-temporal supersede & recall
      const nextClaim = steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: 'User prefers midnight-study theme exclusively',
        sourceQuote: 'midnight-study theme exclusively',
        supersedesClaimId: claim1.id,
        validAt: '2026-12-12T12:00:00Z',
        nowIso: '2026-12-12T12:00:00Z',
      });
      const recalled = steward.recallClaims({
        query: 'midnight-study theme',
        activeAtIso: '2026-12-12T12:05:00Z',
        vectorSimilarityById: { [nextClaim.id]: 0.95 },
      });
      expect(recalled.map((r) => r.claim.id)).toEqual([nextClaim.id]);

      // Forget removes from FTS without erasing messages
      steward.forgetClaim(nextClaim.id);
      const afterForget = steward.recallClaims({ query: 'midnight-study' });
      expect(afterForget).toEqual([]);
      const msgCount = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
      expect(msgCount.cnt).toBe(1);

      // 1-way Markdown export & isolated reflections
      steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: 'Lin: Fellow bookbinder in Kyoto',
        sourceQuote: 'Lin is a bookbinder in Kyoto',
        nowIso: '2026-12-12T12:10:00Z',
      });
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const exported = projector.exportMarkdownFiles(dataDir, '2026-12-12T12:10:00Z');
      expect(exported.length).toBeGreaterThanOrEqual(2);
      expect(readFileSync(join(dataDir, 'memory', 'MEMORY.md'), 'utf8')).toContain('bookbinder');

      const reflPath = projector.writeInferredReflection(
        dataDir,
        'focus-rhythm',
        'Seems energized in quiet morning blocks.',
        '2026-12-12T12:15:00Z',
      );
      expect(readFileSync(reflPath, 'utf8')).toMatch(/^---\ninferred: true/m);

      // 3-file living identity sync + user edit bidirectional reconciliation
      const docs = projector.syncThreeIdentityDocs();
      expect(docs.map((d) => d.doc_key)).toEqual([
        'IDENTITY.md',
        'SOUL.md',
        'USER.md',
        'MEMORY.md',
      ]);
      // A later default identity sync (e.g. debounced claim export) must preserve the
      // user's chosen companion display name instead of resetting it to Ailora.
      updateCharacterState(db, { display_name: '小艾', nowIso: '2026-12-12T12:16:00.000Z' });
      let identitySyncCompleted = 0;
      const unsubscribeIdentitySync = steward.onClaimsChanged(() => {
        projector.syncIdentityDocs();
        identitySyncCompleted += 1;
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户在傍晚整理了旧书签',
        sourceQuote: '傍晚把旧书签整理了一下',
        nowIso: '2026-12-12T12:17:00.000Z',
      });
      unsubscribeIdentitySync();
      expect(identitySyncCompleted).toBe(1);
      expect(
        projector.getIdentityDocs().find((d) => d.doc_key === 'IDENTITY.md')?.content_md,
      ).toContain('称呼：小艾');
      const editResult = projector.reconcileUserEdit(
        'MEMORY.md',
        '# Core Memory\n\n- Keep Saturday mornings completely meeting-free\n',
      );
      expect(editResult.reconciledClaims).toBe(1);
      expect(steward.recallClaims({ query: 'Saturday mornings' }).length).toBe(1);

      // Nightly housekeeping cleans expired tasks/, preserves active runs, purges cache at >=80%
      const staleTaskDir = join(dataDir, 'tasks', 'run_old_done');
      const activeTaskDir = join(dataDir, 'tasks', 'run_active_live');
      const cacheDir = join(dataDir, 'cache', 'web-fetch');
      mkdirSync(staleTaskDir, { recursive: true });
      mkdirSync(activeTaskDir, { recursive: true });
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, 'tmp.json'), '{}', 'utf8');

      const oldEpochSec = Math.floor((Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000);
      utimesSync(staleTaskDir, oldEpochSec, oldEpochSec);
      utimesSync(activeTaskDir, oldEpochSec, oldEpochSec);

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, mode, title, status, durability,
             max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
           ) VALUES ('run_active_live', 'thread_main', 'react', 'Live Run', 'running', 'async', 6, 1.0, 60000, 'idem-live', 'tr-live', '2026-12-01T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run();
      });

      const hk = runNightlyHousekeeping({
        db,
        dataDir,
        diskUsedRatioFn: () => 0.92,
      });
      expect(hk.deletedTaskDirs).toBe(1);
      expect(existsSync(staleTaskDir)).toBe(false);
      expect(existsSync(activeTaskDir)).toBe(true);
      expect(hk.clearedCacheEntries).toBe(1);
      expect(hk.writeProtected).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      db.close();
    }
  });

  it('routes AttentionTriageEngine items by Focus Mode and enforces daily interruption budget', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const triage = new AttentionTriageEngine(db);

      // Deep Focus suppresses medium-urgency digest updates out of capsule
      withImmediateTx(db, () => {
        db.prepare("UPDATE user_state SET focus_mode = 'deep_focus' WHERE id = 1").run();
      });
      const demoted = triage.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'dig-1',
        title: 'Routine repo summary',
        urgency: 0.6,
        actionability: 0.7,
        nowIso: '2026-12-12T10:00:00Z',
      });
      expect(demoted.surface_target).toBe('digest');

      // Explicit high-urgency approval surfaces cleanly in capsule even under deep_focus
      const urgent = triage.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr-1',
        title: 'Confirm email send',
        urgency: 0.9,
        actionability: 1.0,
        requiresExplicitApproval: true,
        nowIso: '2026-12-12T10:05:00Z',
      });
      expect(urgent.surface_target).toBe('capsule');
      expect(triage.getCapsuleItems().length).toBe(1);
    } finally {
      db.close();
    }
  });

  it('assesses thread budget and appends incremental summaries in ThreadCompactor without deleting messages', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-compact-'));
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('compact-test-master-key-123');

      const insertMsg = db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES (?, 'thread_main', ?, ?, ?)`,
      );
      withImmediateTx(db, () => {
        for (let i = 1; i <= 16; i += 1) {
          const role = i % 2 === 1 ? 'user' : 'ailora';
          const explicitReplacement = i === 5;
          const text = explicitReplacement
            ? `第 ${i} 轮：显式提及 \uFFFD 保留 ${'长期记录与茶席安排细节 '.repeat(36)}`
            : `第 ${i} 轮：${'长期记录与茶席安排细节 '.repeat(36)}`;
          insertMsg.run(
            `m_c_${String(i).padStart(2, '0')}`,
            role,
            JSON.stringify(
              explicitReplacement ? { text, preserve_replacement_char: true } : { text },
            ),
            `2026-12-12T10:${String(i).padStart(2, '0')}:00.000Z`,
          );
        }
      });

      expect(estimateTextTokens('你好 world')).toBeGreaterThan(2);

      let capturedCompactPrompt = '';
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'gpt-4o-mini',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.15,
              outputCostPer1M: 0.6,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (options) => {
              capturedCompactPrompt = JSON.stringify(options.prompt);
              return {
                content: [
                  {
                    type: 'text',
                    text: '### 对话摘要\n- 确认保留全部历史消息\n- 茶席日程已对齐</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]',
                  },
                ],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 30, text: 30, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const compactor = new ThreadCompactor(db, gateway);
      const budgetBefore = compactor.assessThreadBudget('thread_main', 8_192);
      expect(budgetBefore.uncompactedCount).toBe(16);
      expect(budgetBefore.shouldCompactSoft).toBe(true);
      expect(budgetBefore.shouldCompactHard).toBe(true);

      const res1 = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_compact_1',
        contextWindow: 8_192,
        keepRecentCount: 6,
        nowIso: '2026-12-12T11:00:00.000Z',
      });
      expect(res1.compacted).toBe(true);
      expect(res1.compactedMessageCount).toBe(10);
      expect(res1.upToMessageId).toBe('m_c_10');
      // The LLM sees each folded turn's absolute UTC time, not a bare role transcript.
      expect(capturedCompactPrompt).toContain('[2026-12-12 10:01 UTC]');
      expect(capturedCompactPrompt).toContain('显式提及 \uFFFD 保留');

      const totalMessages = (
        db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE thread_id = 'thread_main'`).get() as {
          c: number;
        }
      ).c;
      expect(totalMessages).toBe(16);

      const budgetAfter = compactor.assessThreadBudget('thread_main', 8_192);
      expect(budgetAfter.uncompactedCount).toBe(6);

      const firstStoredSummary = db
        .prepare(
          "SELECT summary_md FROM thread_summaries WHERE thread_id = 'thread_main' ORDER BY rowid ASC LIMIT 1",
        )
        .get() as { summary_md: string };
      expect(firstStoredSummary.summary_md).toContain('确认保留全部历史消息');
      expect(firstStoredSummary.summary_md).not.toContain('</summary>');
      expect(firstStoredSummary.summary_md).not.toContain('DSML');

      // Simulate a legacy persisted summary carrying provider markup; the next compaction must
      // project it before merging and persist only canonical text.
      withImmediateTx(db, () => {
        db.prepare(
          `UPDATE thread_summaries
           SET summary_md = ?
           WHERE thread_id = 'thread_main'`,
        ).run(
          '### 对话摘要\n- 确认保留全部历史消息\n- 茶席日程已对齐</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]',
        );
      });

      // Offline extractive fallback without gateway appends a second folded summary
      withImmediateTx(db, () => {
        for (let i = 17; i <= 40; i += 1) {
          insertMsg.run(
            `m_c_${String(i).padStart(2, '0')}`,
            i % 2 === 1 ? 'user' : 'ailora',
            JSON.stringify({ text: `后续补充内容 #${i}` }),
            `2026-12-12T12:${String(i).padStart(2, '0')}:00.000Z`,
          );
        }
      });

      const offlineCompactor = new ThreadCompactor(db);
      const res2 = await offlineCompactor.maybeCompactThreadAsync({
        threadId: 'thread_main',
        traceId: 'tr_compact_2',
        contextWindow: 128_000,
      });
      expect(res2.compacted).toBe(true);

      const summaries = db
        .prepare(
          `SELECT id, up_to_message_id, summary_md FROM thread_summaries WHERE thread_id = 'thread_main' ORDER BY rowid ASC`,
        )
        .all() as Array<{ id: string; up_to_message_id: string; summary_md: string }>;
      expect(summaries).toHaveLength(2);
      expect(summaries[1]?.summary_md).toContain('确认保留全部历史消息');
      expect(summaries[1]?.summary_md).toContain('后续补充内容');
      expect(summaries[1]?.summary_md).not.toContain('</summary>');
      expect(summaries[1]?.summary_md).not.toContain('DSML');
      // Extractive fallback keeps the covered time range plus per-turn dates.
      expect(summaries[1]?.summary_md).toContain('覆盖时间');
      expect(summaries[1]?.summary_md).toContain('2026-12-12');
      // Legacy first-row markup is projected for budget/merge reads but never rewritten in place.
      expect(summaries[0]?.summary_md).toContain('DSML');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes low-signal noise claims during housekeeping and structures MEMORY.md into 3 sections', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-steward-proj-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '先不设提醒',
        sourceQuote: '先不设提醒',
        salience: 0.9,
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户在杭州开发个人工具',
        sourceQuote: '我在杭州写工具',
        salience: 0.9,
      });
      steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '喜欢素笺纸墨与柔和动画',
        sourceQuote: '喜欢素笺纸墨',
        salience: 0.9,
      });

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO goals (id, kind, title, status, created_at, updated_at)
           VALUES ('goal_1', 'goal', '每日读书笔记', 'active', '2026-12-12T08:00:00Z', '2026-12-12T08:00:00Z')`,
        ).run();
      });

      const hk = runNightlyHousekeeping({ db, dataDir });
      expect(hk.prunedNoiseClaims).toBeGreaterThanOrEqual(1);

      const projector = new IdentityAndMarkdownProjector(db, steward);
      projector.syncThreeIdentityDocs({ displayName: '清和' });
      const memRow = db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'MEMORY.md'")
        .get() as { content_md: string };
      expect(memRow.content_md).toContain('## 已知事实');
      expect(memRow.content_md).toContain('## 偏好与习惯');
      expect(memRow.content_md).toContain('## 长期约定');
      expect(memRow.content_md).toContain('用户在杭州开发个人工具');
      expect(memRow.content_md).toContain('喜欢素笺纸墨与柔和动画');
      expect(memRow.content_md).toContain('每日读书笔记');
      expect(memRow.content_md).not.toContain('先不设提醒');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('enforces 6-gate secret filter, progressive compaction shrink, dreaming stages, quiet-hours NO_REPLY & clean Day-0 MEMORY.md', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-m3-steward-'));
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dataDir, 'vault.enc'));
      vault.create('m3-steward-master-key-1234');

      // 1. Clean Day-0 MEMORY.md has no fabricated default preference
      const blankSteward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, blankSteward);
      projector.syncThreeIdentityDocs({ displayName: 'Ailora' }, '2026-12-12T08:00:00.000Z');
      const day0Mem = db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'MEMORY.md'")
        .get() as { content_md: string };
      expect(day0Mem.content_md).toContain('暂无固定偏好');
      expect(day0Mem.content_md).not.toContain('以中文为主');

      // 2. 6-gate claim extractor rejects secret leaks and transient noise
      let compactAttempt = 0;
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'mini',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (opts) => {
              const promptStr = JSON.stringify(opts.prompt);
              if (promptStr.includes('Newer turns to fold in')) {
                compactAttempt += 1;
                if (compactAttempt === 1) {
                  throw new Error('Request exceeds context token limit');
                }
                return {
                  content: [{ type: 'text', text: '### 渐进压缩摘要\n- 保留近期决定与习惯。' }],
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 20, text: 20, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify([
                      {
                        topic: 'fact',
                        tier: 'core',
                        text: '用户的备用密钥是 sk-liveSecretToken9988776655',
                        source_quote: 'sk-liveSecretToken9988776655',
                      },
                      {
                        topic: 'rule',
                        tier: 'archival',
                        text: '先不设提醒',
                        source_quote: '先不设提醒',
                      },
                      {
                        topic: 'preference',
                        tier: 'archival',
                        text: '用户喜欢在清晨喝一杯手冲美式咖啡并写晨记',
                        source_quote: '清晨喝一杯手冲美式咖啡',
                      },
                    ]),
                  },
                ],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 20, text: 20, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const steward = new MemorySteward(db, gateway);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_sec_1', 'thread_main', 'user', '{"text":"turn"}', '2026-12-12T08:10:00.000Z')`,
        ).run();
      });

      const ext = await steward.processTurnAsync({
        traceId: 'tr_6gate',
        threadId: 'thread_main',
        messageId: 'msg_sec_1',
        userText:
          '我习惯清晨喝一杯手冲美式咖啡，顺便记下密钥 sk-liveSecretToken9988776655，今天先不设提醒',
      });
      expect(ext.extractedClaims).toHaveLength(1);
      expect(ext.extractedClaims[0]?.text).toContain('手冲美式咖啡');

      // 3. Progressive compaction shrink on simulated overflow
      withImmediateTx(db, () => {
        const ins = db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        );
        for (let i = 1; i <= 32; i += 1) {
          ins.run(
            `mc_prog_${i}`,
            i % 2 === 1 ? 'user' : 'ailora',
            JSON.stringify({ text: `Long technical discussion message item #${i} `.repeat(4) }),
            `2026-12-12T09:${String(i).padStart(2, '0')}:00.000Z`,
          );
        }
      });
      const compactor = new ThreadCompactor(db, gateway);
      const compactRes = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_shrink',
        force: true,
      });
      expect(compactRes.compacted).toBe(true);
      expect(compactAttempt).toBe(2);

      // 4. Dreaming stages (deep promotion + rem reflection file)
      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户在周末偏爱整理书桌与摄影胶片',
        sourceQuote: '周末偏爱整理书桌',
        salience: 0.92,
      });
      const remRes = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'rem',
        nowIso: '2026-12-12T22:00:00.000Z',
      });
      expect(remRes.status).toBe('completed');
      expect(remRes.promotedCount).toBeGreaterThanOrEqual(1);
      expect(remRes.reflectionsWritten).toBe(1);
      expect(remRes.reflectionPath && existsSync(remRes.reflectionPath)).toBe(true);
      expect(readFileSync(remRes.reflectionPath!, 'utf8')).toContain(
        '<!-- provenance: inferred -->',
      );
      // 23:30 and 00:30 local belong to the same night: same nightly key and reflection file.
      const nightBeforeMidnight = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'rem',
        nowIso: '2026-12-13T15:30:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      const nightAfterMidnight = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'rem',
        nowIso: '2026-12-13T16:30:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(nightBeforeMidnight.reflectionPath).toBe(nightAfterMidnight.reflectionPath);
      expect(nightBeforeMidnight.reflectionPath).toContain('2026-12-13-dream.md');
      const dreamRows = db.prepare('SELECT stage, status FROM memory_dream_runs').all() as Array<{
        stage: string;
        status: string;
      }>;
      expect(dreamRows.some((r) => r.stage === 'rem' && r.status === 'completed')).toBe(true);

      // 5. Quiet-hours NO_REPLY suppression + reconcileRunCompletion
      withImmediateTx(db, () => {
        db.prepare("UPDATE user_state SET timezone = 'Asia/Shanghai' WHERE id = 1").run();
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(
          JSON.stringify({
            font_scale: 'comfortable',
            quiet_hours_enabled: true,
            quiet_hours_start: '23:00',
            quiet_hours_end: '07:30',
            proactive_reminders_enabled: true,
            max_proactive_per_day: 25,
          }),
          '2026-12-12T22:00:00.000Z',
        );
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title, mode, status,
             max_rounds, max_cost_usd, timeout_ms, durability, created_at, updated_at
           ) VALUES ('run_att_1', 'thread_main', 'ik_att_1', 'tr_att_1', '晨报整理完成', 'react',
                     'completed', 4, 1.0, 60000, 'async', '2026-12-12T10:00:00.000Z', '2026-12-12T10:00:00.000Z')`,
        ).run();
        db.prepare(
          `INSERT INTO router_signals (
             id, lane, source_layer, signal_type, thread_id, run_id, payload_json,
             status, available_at, created_at, updated_at
           ) VALUES ('sig_att_done', 'background', 'worker', 'attention.run_completed',
                     'thread_main', 'run_att_1', '{"title":"晨报整理完成","status":"completed"}',
                     'pending', '2026-12-12T15:30:00.000Z', '2026-12-12T15:30:00.000Z', '2026-12-12T15:30:00.000Z')`,
        ).run();
      });

      const triage = new AttentionTriageEngine(db);
      // 15:30 UTC == 23:30 Asia/Shanghai (inside 23:00-07:30 quiet hours) -> NO_REPLY archive
      const quietSuppressed = triage.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_quiet',
        title: '夜间不紧急提醒',
        urgency: 0.72,
        actionability: 0.9,
        nowIso: '2026-12-12T15:30:00.000Z',
      });
      expect(quietSuppressed.surface_target).toBe('archive');

      // Daytime (10:00 Asia/Shanghai == 02:00 UTC) consumes pending run completion signal
      const reconciled = triage.reconcileRunCompletion('run_att_1', '2026-12-12T02:00:00.000Z');
      expect(reconciled).toHaveLength(1);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects U+FFFD mojibake, repairs damaged claims from source quotes, and keeps cron routines out of MEMORY.md', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-hygiene-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);

      // 1. Direct upsertClaim rejects replacement rune \uFFFD
      expect(() =>
        steward.upsertClaim({
          topic: 'preference',
          tier: 'core',
          text: '用户希望每天早\uFFFD\uFFFD七点收到早安问候。',
          sourceQuote: '你能每天早上七点给我发早安吗',
          actor: 'steward',
        }),
      ).toThrow();

      // 2. Housekeeping repairs legacy \uFFFD claim using clean source_quote
      db.prepare(
        `INSERT INTO claims (id, topic, tier, text, salience, source_quote, version, status, last_accessed_at, created_at, updated_at)
         VALUES ('clm_corrupt_1', 'preference', 'core', ?, 0.9, ?, 1, 'active', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z')`,
      ).run('用户希望每天早\uFFFD\uFFFD七点收到早安问候。', '你能每天早上七点给我发早安吗');

      // Also seed an enabled @once routine + a standing rule claim
      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
         VALUES ('rtn_once_drink', '喝水提醒', '@once', 'sop.reminder.deliver', '{"intent":"喝水"}', 'run_once', 1, '2026-12-14T06:00:00.000Z', '2026-12-14T05:00:00.000Z')`,
      ).run();
      steward.upsertClaim({
        topic: 'rule',
        tier: 'core',
        text: '生成的完整文档产物直接挂到收藏，不再每次额外询问。',
        sourceQuote: '以后我要的产物直接挂到收藏里不用问我',
        actor: 'steward',
      });

      runNightlyHousekeeping({ db, dataDir });
      const repairedRow = db
        .prepare('SELECT text, status FROM claims WHERE id = ?')
        .get('clm_corrupt_1') as { text: string; status: string };
      expect(repairedRow.status).toBe('active');
      expect(repairedRow.text).toBe('用户希望每天早上七点收到早安问候。');

      const projector = new IdentityAndMarkdownProjector(db, steward);
      projector.syncThreeIdentityDocs({ displayName: 'Ailora' });
      const memDoc = db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'MEMORY.md'")
        .get() as { content_md: string };
      expect(memDoc.content_md).not.toContain('\uFFFD');
      expect(memDoc.content_md).not.toContain('@once');
      expect(memDoc.content_md).not.toContain('喝水提醒');
      expect(memDoc.content_md).toContain('生成的完整文档产物直接挂到收藏');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('purges 30-day expired trash items/boards, scrubs legacy U+FFFD messages, and writes REM alignment synthesis', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-trash-rem-'));
    try {
      runMigrations(db);
      mkdirSync(join(dataDir, 'library'), { recursive: true });
      writeFileSync(join(dataDir, 'library', 'old_trash.txt'), 'old payload', 'utf8');
      writeFileSync(join(dataDir, 'library', 'recent_trash.txt'), 'recent payload', 'utf8');

      const oldIso = new Date(Date.now() - 32 * 24 * 60 * 60 * 1000).toISOString();
      const recentIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, tags_json, created_at, deleted_at)
           VALUES
             ('lib_old', 'old.txt', 'file', 'text/plain', 'library/old_trash.txt', 'h1', 11, '[]', ?, ?),
             ('lib_new', 'recent.txt', 'file', 'text/plain', 'library/recent_trash.txt', 'h2', 14, '[]', ?, ?)`,
        ).run(oldIso, oldIso, recentIso, recentIso);

        db.prepare(
          `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at, deleted_at)
           VALUES ('brd_old', 'old-app', '旧画板', 'layout-grid', 'html_app', 0, 1, NULL, '{}', ?, ?, ?)`,
        ).run(oldIso, oldIso, oldIso);

        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, unread, created_at)
           VALUES ('msg_legacy_fffd', 'thread_main', 'ailora', ?, 0, ?)`,
        ).run(JSON.stringify({ text: '端口上的东\uFFFD西要查一下' }), recentIso);
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, unread, created_at)
           VALUES ('msg_explicit_fffd', 'thread_main', 'ailora', ?, 0, ?)`,
        ).run(
          JSON.stringify({
            text: '端口上的东\uFFFD西要保留',
            preserve_replacement_char: true,
          }),
          recentIso,
        );
      });

      const steward = new MemorySteward(db);
      steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户偏爱素笺纸墨与安静阅读排版',
        sourceQuote: '我喜欢素笺纸墨这样安静的阅读排版',
        salience: 0.9,
      });

      const hk = runNightlyHousekeeping({ db, dataDir });
      expect(hk.purgedTrashItems).toBeGreaterThanOrEqual(2);
      expect(hk.scrubbedLegacyMessages).toBe(1);
      expect(existsSync(join(dataDir, 'library', 'old_trash.txt'))).toBe(false);
      expect(existsSync(join(dataDir, 'library', 'recent_trash.txt'))).toBe(true);
      expect(db.prepare('SELECT id FROM boards WHERE id = ?').get('brd_old')).toBeUndefined();

      const cleanedMsg = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get('msg_legacy_fffd') as { content_json: string };
      expect(JSON.parse(cleanedMsg.content_json).text).toBe('端口上的东西要查一下');
      const explicitMsg = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get('msg_explicit_fffd') as { content_json: string };
      expect(JSON.parse(explicitMsg.content_json)).toEqual({
        text: '端口上的东\uFFFD西要保留',
        preserve_replacement_char: true,
      });

      const rem = await runMemoryDreaming({ db, dataDir, mode: 'rem' });
      expect(rem.status).toBe('completed');
      expect(rem.alignmentWritten).toBe(true);
      expect(existsSync(join(dataDir, 'memory', 'reflections', 'alignment.md'))).toBe(true);
      const meta = db
        .prepare("SELECT value FROM system_meta WHERE key = 'alignment_synthesis_v1'")
        .get() as { value: string } | undefined;
      expect(meta?.value).toBeTruthy();
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('notifies claim-change listeners for writes and stays silent after unsubscribe', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      let notified = 0;
      const unsubscribe = steward.onClaimsChanged(() => {
        notified += 1;
      });

      const claim = steward.upsertClaim({
        topic: 'fact',
        tier: 'pending',
        text: '用户计划周末整理旧照片',
        sourceQuote: '周末想把旧照片整理一下',
        nowIso: '2026-12-12T16:00:00.000Z',
      });
      expect(notified).toBe(1);

      const confirmed = steward.confirmInboxClaim(claim.id, '2026-12-12T16:05:00.000Z');
      expect(confirmed.tier).toBe('archival');
      expect(notified).toBe(2);

      steward.forgetClaim(claim.id, 'user_forgot', '2026-12-12T16:10:00.000Z');
      expect(notified).toBe(3);

      unsubscribe();
      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户喜欢在雨天读书',
        sourceQuote: '下雨天最适合读书',
        nowIso: '2026-12-12T16:15:00.000Z',
      });
      expect(notified).toBe(3);
    } finally {
      db.close();
    }
  });

  it('cuts daily Markdown notes and claim facts by the user local timezone instead of UTC', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-projector-tz-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        ).run(
          'msg_tz_before_midnight',
          'user',
          JSON.stringify({ text: '上班前把书桌收一下' }),
          '2026-12-12T15:30:00.000Z',
        );
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        ).run(
          'msg_tz_after_midnight',
          'user',
          JSON.stringify({ text: '凌晨想起还有摄影胶片没有归档' }),
          '2026-12-12T16:30:00.000Z',
        );
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        ).run(
          'msg_tz_ailora_explicit',
          'ailora',
          JSON.stringify({
            text: '显式提及 \uFFFD 保留',
            preserve_replacement_char: true,
          }),
          '2026-12-12T16:20:00.000Z',
        );
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        ).run(
          'msg_tz_ailora_noise',
          'ailora',
          JSON.stringify({ text: '旧噪声东\uFFFD西' }),
          '2026-12-12T16:25:00.000Z',
        );
      });

      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户凌晨整理摄影胶片',
        sourceQuote: '凌晨想起还有摄影胶片没有归档',
        nowIso: '2026-12-12T16:10:00.000Z',
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户上班前会收书桌',
        sourceQuote: '上班前把书桌收一下',
        nowIso: '2026-12-12T15:50:00.000Z',
      });

      projector.exportMarkdownFiles(dataDir, '2026-12-12T16:45:00.000Z', 'Asia/Shanghai');
      const localDayPath = join(dataDir, 'memory', '2026-12-13.md');
      expect(existsSync(localDayPath)).toBe(true);
      const daily = readFileSync(localDayPath, 'utf8');
      expect(daily).toContain('# 2026-12-13');
      expect(daily).toContain('凌晨想起还有摄影胶片没有归档');
      expect(daily).toContain('用户凌晨整理摄影胶片');
      expect(daily).toContain('显式提及 \uFFFD 保留');
      expect(daily).toContain('旧噪声东西');
      expect(daily).not.toContain('旧噪声东\uFFFD西');
      expect(daily).toContain('00:30');
      expect(daily).not.toContain('上班前把书桌收一下');
      expect(daily).not.toContain('用户上班前会收书桌');

      projector.exportMarkdownFiles(dataDir, '2026-12-12T15:55:00.000Z', 'Asia/Shanghai');
      const priorDay = readFileSync(join(dataDir, 'memory', '2026-12-12.md'), 'utf8');
      expect(priorDay).toContain('23:30');
      expect(priorDay).toContain('上班前把书桌收一下');
      expect(priorDay).toContain('用户上班前会收书桌');
      expect(priorDay).not.toContain('凌晨想起还有摄影胶片没有归档');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('handles DST day length and millisecond boundaries when cutting local daily notes', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-projector-dst-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const insertMessage = (id: string, text: string, createdAt: string) => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', 'user', ?, ?)`,
        ).run(id, JSON.stringify({ text }), createdAt);
      };
      // 2026-03-08 in America/New_York is a 23-hour DST day:
      // [2026-03-08T05:00:00.000Z, 2026-03-09T04:00:00.000Z).
      insertMessage('msg_dst_prev', 'previous-day-ms', '2026-03-08T04:59:59.999Z');
      insertMessage('msg_dst_start', 'first-second', '2026-03-08T05:00:00.000Z');
      insertMessage('msg_dst_last', 'last-before-end', '2026-03-09T03:59:59.999Z');
      insertMessage('msg_dst_end', 'after-dst-end', '2026-03-09T04:00:00.000Z');
      projector.exportMarkdownFiles(dataDir, '2026-03-08T20:00:00.000Z', 'America/New_York');
      const daily = readFileSync(join(dataDir, 'memory', '2026-03-08.md'), 'utf8');
      expect(daily).toContain('first-second');
      expect(daily).toContain('last-before-end');
      expect(daily).not.toContain('previous-day-ms');
      expect(daily).not.toContain('after-dst-end');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
