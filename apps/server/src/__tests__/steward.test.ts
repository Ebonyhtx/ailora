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
  runNightlyHousekeeping,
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
      expect(docs.map((d) => d.doc_key)).toEqual(['IDENTITY.md', 'SOUL.md', 'MEMORY.md']);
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
          const text = `第 ${i} 轮：${'长期记录与茶席安排细节 '.repeat(36)}`;
          insertMsg.run(
            `m_c_${String(i).padStart(2, '0')}`,
            role,
            JSON.stringify({ text }),
            `2026-12-12T10:${String(i).padStart(2, '0')}:00.000Z`,
          );
        }
      });

      expect(estimateTextTokens('你好 world')).toBeGreaterThan(2);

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
            doGenerate: async () => ({
              content: [
                {
                  type: 'text',
                  text: '### 对话摘要\n- 确认保留全部历史消息\n- 茶席日程已对齐',
                },
              ],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 30, text: 30, reasoning: 0 },
              },
              warnings: [],
            }),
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

      const totalMessages = (
        db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE thread_id = 'thread_main'`).get() as {
          c: number;
        }
      ).c;
      expect(totalMessages).toBe(16);

      const budgetAfter = compactor.assessThreadBudget('thread_main', 8_192);
      expect(budgetAfter.uncompactedCount).toBe(6);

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
});
