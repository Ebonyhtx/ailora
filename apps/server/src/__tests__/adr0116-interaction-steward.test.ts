import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DelegateWorkerInputSchema, type SubagentHandoff } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import {
  IdentityAndMarkdownProjector,
  MemorySteward,
  ThreadCompactor,
  buildThreadContextStatus,
  loadContextRawMessages,
  loadPinnedFacts,
  syncPinnedFactsForThread,
} from '../steward/index.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  buildLiveWorkspaceSnapshot,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
import { serializeToolDefinitionsForBudget } from '../interaction/tool-budget.js';
import { AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { presentMainAcceptance } from '../interaction/acceptance-presentation.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { RunStore } from '../orchestrator/checkpointer.js';

function createTestDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  return db;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function insertMessage(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly threadId?: string;
    readonly role: 'user' | 'ailora' | 'card';
    readonly content: Record<string, unknown>;
    readonly createdAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO messages (id, thread_id, role, content_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.threadId ?? 'thread_main',
    input.role,
    JSON.stringify(input.content),
    input.createdAt,
  );
}

const BASE_CAPS = {
  vision: false,
  pdf: false,
  audio: false,
  video: false,
  tools: true,
  reasoning: false,
  imageGen: false,
  videoGen: false,
  promptCaching: true,
  structuredOutput: true,
  nativeWebSearch: false,
  midConversationSystem: false,
};

describe('ADR-0116 Stage 1 Worker B: Steward compaction, memory dedupe, KV prefix stability & sidecar quick binding', () => {
  it('C2: serializes concurrent async soft compaction and sync compaction per thread without UNIQUE(thread_id, seq) errors', async () => {
    const db = createTestDb();
    try {
      const baseMs = Date.parse('2026-12-30T08:00:00.000Z');
      withImmediateTx(db, () => {
        for (let i = 0; i < 12; i += 1) {
          insertMessage(db, {
            id: `msg_race_${String(i).padStart(2, '0')}`,
            role: i % 2 === 0 ? 'user' : 'ailora',
            content: {
              text: `Turn ${i}: ${'alpha beta gamma delta epsilon '.repeat(45)}`,
            },
            createdAt: new Date(baseMs + i * 1000).toISOString(),
          });
        }
      });

      let releaseFirstGenerate!: () => void;
      let notifyStarted!: () => void;
      const startedGate = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      const unblockFirst = new Promise<void>((resolve) => {
        releaseFirstGenerate = resolve;
      });

      let generateCalls = 0;
      const gateway = {
        isTierReady: () => true,
        generateText: vi.fn(async () => {
          generateCalls += 1;
          if (generateCalls === 1) {
            notifyStarted();
            await unblockFirst;
          }
          return {
            text: JSON.stringify({
              constraints: '- Keep deterministic order',
              decisions: '- Serialized compaction',
              facts: `- Summary pass ${generateCalls}`,
              timeline: '- [2026-12-30 08:00 UTC] Discussed timeline',
            }),
            costUsd: 0.0001,
          };
        }),
      } as unknown as ModelGateway;

      const compactor = new ThreadCompactor(db, gateway);
      const contextWindow = 10_000;
      const baseTokens = 4_800;

      // Start proactive async soft compaction first; it pauses mid-flight inside generateText.
      const asyncPromise = compactor.maybeCompactThreadAsync({
        threadId: 'thread_main',
        traceId: 'tr_async_race',
        contextWindow,
        baseTokens,
      });
      await startedGate;

      // Launch sync compaction on the same thread while async compaction is still in-flight.
      const syncPromise = compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_sync_race',
        contextWindow,
        baseTokens,
      });

      releaseFirstGenerate();
      const [asyncRes, syncRes] = await Promise.all([asyncPromise, syncPromise]);

      expect(asyncRes.compacted).toBe(true);
      expect(asyncRes.seq).toBe(0);
      // Sync compaction waited for async, re-checked the updated ledger (now below 75%), and skipped cleanly.
      expect(syncRes.compacted).toBe(false);
      expect(generateCalls).toBe(1);

      const episodesAfterFirst = db
        .prepare("SELECT seq FROM thread_episodes WHERE thread_id = 'thread_main' ORDER BY seq ASC")
        .all() as Array<{ seq: number }>;
      expect(episodesAfterFirst.map((e) => e.seq)).toEqual([0]);

      // Even when two forced compactions fire concurrently on the same thread, seq increments monotonically without UNIQUE collisions.
      withImmediateTx(db, () => {
        for (let i = 12; i < 20; i += 1) {
          insertMessage(db, {
            id: `msg_race_${String(i).padStart(2, '0')}`,
            role: i % 2 === 0 ? 'user' : 'ailora',
            content: { text: `More turn ${i}: ${'omega theta '.repeat(40)}` },
            createdAt: new Date(baseMs + i * 1000).toISOString(),
          });
        }
      });

      const [forcedA, forcedB] = await Promise.all([
        compactor.compactThread({
          threadId: 'thread_main',
          traceId: 'tr_force_a',
          contextWindow: 128_000,
          baseTokens: 0,
          keepRecentCount: 6,
          force: true,
        }),
        compactor.compactThread({
          threadId: 'thread_main',
          traceId: 'tr_force_b',
          contextWindow: 128_000,
          baseTokens: 0,
          keepRecentCount: 2,
          force: true,
        }),
      ]);
      expect(forcedA.compacted).toBe(true);
      expect(forcedB.compacted).toBe(true);
      expect(forcedA.seq).toBe(1);
      expect(forcedB.seq).toBe(2);
    } finally {
      db.close();
    }
  });

  it('C2: excludes unreplied trailing and queued user messages from post-turn async soft compaction', async () => {
    const db = createTestDb();
    try {
      const baseMs = Date.parse('2026-12-30T09:00:00.000Z');
      withImmediateTx(db, () => {
        // Two completed turns + a queued unreplied user message inserted before reply of turn 2 + trailing queued user message.
        insertMessage(db, {
          id: 'm_u0',
          role: 'user',
          content: { text: `Turn 0 user ${'细节记录 '.repeat(120)}` },
          createdAt: new Date(baseMs + 1000).toISOString(),
        });
        insertMessage(db, {
          id: 'm_a0',
          role: 'ailora',
          content: { text: `Turn 0 reply ${'回复内容 '.repeat(120)}` },
          createdAt: new Date(baseMs + 2000).toISOString(),
        });
        insertMessage(db, {
          id: 'm_u1',
          role: 'user',
          content: { text: `Turn 1 user ${'补充内容 '.repeat(120)}` },
          createdAt: new Date(baseMs + 3000).toISOString(),
        });
        insertMessage(db, {
          id: 'm_u_queued_mid',
          role: 'user',
          content: { text: 'Queued turn 2 arriving while turn 1 streams' },
          createdAt: new Date(baseMs + 3500).toISOString(),
        });
        insertMessage(db, {
          id: 'm_a1',
          role: 'ailora',
          content: { text: `Turn 1 reply ${'总结内容 '.repeat(120)}` },
          createdAt: new Date(baseMs + 4000).toISOString(),
        });
        insertMessage(db, {
          id: 'm_u_trailing',
          role: 'user',
          content: { text: 'Trailing unreplied user message' },
          createdAt: new Date(baseMs + 5000).toISOString(),
        });
      });

      const compactor = new ThreadCompactor(db);
      const res = await compactor.maybeCompactThreadAsync({
        threadId: 'thread_main',
        traceId: 'tr_exclude_queued',
        contextWindow: 10_000,
        baseTokens: 5_000,
        completedUpToMessageId: 'm_a1',
        excludeMessageIds: ['m_u_queued_mid'],
      });
      expect(res.compacted).toBe(true);
      expect(res.upToMessageId).toBe('m_a0');

      const latest = db
        .prepare(
          "SELECT * FROM thread_episodes WHERE thread_id = 'thread_main' ORDER BY seq DESC LIMIT 1",
        )
        .get() as { to_message_id: string; to_rowid: number };
      expect(latest.to_message_id).toBe('m_a0');

      const remainingIds = loadContextRawMessages(
        db,
        'thread_main',
        latest as unknown as Parameters<typeof loadContextRawMessages>[2],
      ).map((r) => r.id);
      expect(remainingIds).toContain('m_u1');
      expect(remainingIds).toContain('m_u_queued_mid');
      expect(remainingIds).toContain('m_a1');
      expect(remainingIds).toContain('m_u_trailing');
    } finally {
      db.close();
    }
  });

  it('C2: preserves workspaceSnapshotTokens and declarativeAnswersTokens when post-turn compaction zeroes currentUserTokens', () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-c2-budget-');
    try {
      const nowIso = '2026-12-30T10:00:00.000Z';
      withImmediateTx(db, () => {
        for (let i = 0; i < 6; i += 1) {
          db.prepare(
            `INSERT INTO goals (id, kind, title, subtitle, status, created_at, updated_at, thread_id)
             VALUES (?, 'goal', ?, ?, 'active', ?, ?, 'thread_main')`,
          ).run(
            `gol_snap_${i}`,
            `长期关注目标 ${i}`,
            `详细描述内容 ${'目标说明'.repeat(8)}`,
            nowIso,
            nowIso,
          );
        }
        insertMessage(db, {
          id: 'msg_decl_1',
          role: 'ailora',
          content: {
            text: '请选择方案',
            blocks: [
              {
                schema_version: '1.1',
                id: 'blk_slider_1',
                type: 'slider',
                title: '节奏偏好',
                min: 1,
                max: 10,
                step: 1,
              },
            ],
            block_answers: {
              blk_slider_1: {
                schema_version: '1.1',
                block_id: 'blk_slider_1',
                type: 'slider',
                value: 7,
                submitted_at: nowIso,
                submitted_by_device_id: 'dev_test',
                receipt_id: 'drc_12345678',
              },
            },
          },
          createdAt: nowIso,
        });
      });

      const steward = new MemorySteward(db);
      const ctx = loadTurnAgentContext(
        db,
        steward,
        dir,
        '你好',
        'thread_main',
        '你好',
        '[]',
        BASE_CAPS,
        undefined,
        16_384,
      );

      const wsTokens = ctx.baseBudgetParts.workspaceSnapshotTokens ?? 0;
      const declTokens = ctx.baseBudgetParts.declarativeAnswersTokens ?? 0;
      expect(wsTokens).toBeGreaterThan(50);
      expect(declTokens).toBeGreaterThan(10);
      expect(ctx.baseBudgetParts.currentUserTokens).toBeLessThan(wsTokens);

      const compactor = new ThreadCompactor(db);
      const postTurnAssessment = compactor.assessThreadBudget('thread_main', {
        contextWindow: 16_384,
        baseParts: {
          ...ctx.baseBudgetParts,
          currentUserTokens: 0,
          attachmentTokens: 0,
        },
      });
      // Zeroing currentUserTokens must NOT zero out workspaceSnapshotTokens or declarativeAnswersTokens!
      expect(postTurnAssessment.breakdown.currentUserTokens).toBe(wsTokens + declTokens);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C3: aligns compaction splits strictly to role === user boundaries so (user, ailora, card) turn groups stay atomic', async () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-c3-align-');
    try {
      const baseMs = Date.parse('2026-12-30T11:00:00.000Z');
      withImmediateTx(db, () => {
        for (let turn = 0; turn < 4; turn += 1) {
          insertMessage(db, {
            id: `u_${turn}`,
            role: 'user',
            content: { text: `User turn ${turn}: ${'详细需求说明 '.repeat(140)}` },
            createdAt: new Date(baseMs + turn * 3000 + 1000).toISOString(),
          });
          insertMessage(db, {
            id: `a_${turn}`,
            role: 'ailora',
            content: { text: `Ailora reply ${turn}: ${'已完成处理与回复 '.repeat(140)}` },
            createdAt: new Date(baseMs + turn * 3000 + 2000).toISOString(),
          });
          insertMessage(db, {
            id: `c_${turn}`,
            role: 'card',
            content: {
              kind: 'approval',
              status: 'approved',
              connector: 'email',
              use_case: `send_${turn}`,
            },
            createdAt: new Date(baseMs + turn * 3000 + 2500).toISOString(),
          });
        }
      });

      // 12 rows total: keepRecentCount = 4 would naively split at index 8 (c_2, a card row!),
      // or keepRecentCount = 5 would split at index 7 (a_2, an ailora row!).
      const compactor = new ThreadCompactor(db);
      const res = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_c3_align',
        contextWindow: 12_000,
        keepRecentCount: 5,
        force: true,
      });
      expect(res.compacted).toBe(true);

      const latest = db
        .prepare(
          "SELECT * FROM thread_episodes WHERE thread_id = 'thread_main' ORDER BY seq DESC LIMIT 1",
        )
        .get() as { to_message_id: string };
      const remaining = loadContextRawMessages(
        db,
        'thread_main',
        latest as unknown as Parameters<typeof loadContextRawMessages>[2],
      );
      expect(remaining.length).toBeGreaterThan(0);
      // First remaining raw message MUST be a `user` row — never an orphaned `ailora` or `card` row.
      expect(remaining[0]?.role).toBe('user');
      // Compacted tail MUST end on the card closing the previous turn group.
      expect(res.upToMessageId).toMatch(/^c_\d$/);

      // Replaying into loadTurnAgentContext retains every remaining turn group intact (zero silently dropped leading rows).
      const steward = new MemorySteward(db);
      const ctx = loadTurnAgentContext(
        db,
        steward,
        dir,
        '继续',
        'thread_main',
        '继续',
        '[]',
        BASE_CAPS,
        'msg_not_persisted',
      );
      expect(ctx.modelMessages[0]?.role).toBe('user');
      expect(String(ctx.modelMessages[0]?.content)).toContain(
        (JSON.parse(remaining[0]!.content_json) as { text: string }).text.slice(0, 20),
      );
      const assistantMsgs = ctx.modelMessages.filter((m) => m.role === 'assistant');
      expect(assistantMsgs.length).toBeGreaterThanOrEqual(1);
      expect(String(assistantMsgs[0]?.content)).toContain('connector=email');

      // All-non-user thread never splits onto an assistant row.
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_no_user', 'branch', 'No User', '2026-12-30T11:00:00.000Z', '2026-12-30T11:00:00.000Z')`,
      ).run();
      for (let i = 0; i < 4; i += 1) {
        insertMessage(db, {
          id: `nu_${i}`,
          threadId: 'thr_no_user',
          role: 'ailora',
          content: { text: `Orphan ${i}` },
          createdAt: new Date(baseMs + i * 1000).toISOString(),
        });
      }
      const noUserRes = await compactor.compactThread({
        threadId: 'thr_no_user',
        traceId: 'tr_no_user',
        contextWindow: 8_192,
        force: true,
      });
      expect(noUserRes.compacted).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C7 + K2-Main: deduplicates USER.md/MEMORY.md/pinned_facts, freezes self_manifest, stops 3x deltas, and keeps user_N byte-identical across turns', () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-c7-k2-');
    try {
      const steward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const nowIso = '2026-12-30T12:00:00.000Z';

      steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户喜欢深夜泡乌龙茶',
        sourceQuote: '我喜欢深夜泡乌龙茶',
        nowIso,
      });
      steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: '周舟：常一起爬山的朋友',
        sourceQuote: '周舟常和我去爬山',
        nowIso,
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户在苏州工作室做独立产品',
        sourceQuote: '我在苏州工作室做独立产品',
        nowIso,
      });
      steward.upsertClaim({
        topic: 'rule',
        tier: 'core',
        text: '所有文档输出保持简洁克制',
        sourceQuote: '文档输出保持简洁克制',
        nowIso,
      });

      projector.syncIdentityDocs({}, nowIso);
      const docs = projector.getIdentityDocs();
      const userMd = docs.find((d) => d.doc_key === 'USER.md')!.content_md;
      const memoryMd = docs.find((d) => d.doc_key === 'MEMORY.md')!.content_md;

      // USER.md holds preferences + people; MEMORY.md holds facts + rules without duplicating USER.md entries.
      expect(userMd).toContain('你喜欢深夜泡乌龙茶');
      expect(userMd).toContain('周舟：常一起爬山的朋友');
      expect(memoryMd).toContain('用户在苏州工作室做独立产品');
      expect(memoryMd).toContain('所有文档输出保持简洁克制');
      expect(memoryMd).not.toContain('深夜泡乌龙茶');
      expect(memoryMd).not.toContain('周舟');

      // Global core claims already covered by MEMORY.md/USER.md are NOT re-injected into thread_pinned_facts.
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, created_at, thread_id, source_text
           ) VALUES ('rtn_local_1', '晚间读书', '0 21 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每晚九点提醒读书半小时')`,
        ).run(nowIso, nowIso);
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);
      const pinned = loadPinnedFacts(db, 'thread_main', nowIso);
      expect(pinned.map((f) => f.entityId)).toEqual(['rtn_local_1']);

      // <self_manifest> is frozen in immutablePrefix and absent from volatile buildLiveWorkspaceSnapshot / dynamicSuffix.
      const snapshot = buildLiveWorkspaceSnapshot(db);
      expect(snapshot).not.toContain('<self_manifest');

      const midSysCaps = { ...BASE_CAPS, midConversationSystem: true };
      const turn1 = loadTurnAgentContext(
        db,
        steward,
        dir,
        '第一句问候',
        'thread_main',
        '第一句问候',
        '["delegate_worker"]',
        midSysCaps,
        'msg_t1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'openai_responses',
      );
      expect(turn1.promptParts.immutablePrefix).toContain('<self_manifest');
      expect(turn1.promptParts.dynamicSuffix).not.toContain('<self_manifest');
      // With midConversationSystem: user_0 is clean text and dynamicSuffix is a trailing ephemeral system message.
      expect(turn1.modelMessages).toHaveLength(2);
      expect(turn1.modelMessages[0]).toEqual({ role: 'user', content: '第一句问候' });
      expect(turn1.modelMessages[1]?.role).toBe('system');
      expect(String(turn1.modelMessages[1]?.content)).toContain('<active_run_delta>');

      // Add 1 new fact claim + 1 new preference claim after baseline freeze -> zero `Core memory changes` 3x duplication!
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '项目代号为清溪',
        sourceQuote: '项目代号清溪',
        nowIso: '2026-12-30T12:05:00.000Z',
      });
      steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户偏爱手绘插画风',
        sourceQuote: '偏爱手绘插画风',
        nowIso: '2026-12-30T12:05:01.000Z',
      });
      projector.syncIdentityDocs({}, '2026-12-30T12:05:02.000Z');

      // Persist Turn 1 user+assistant messages and assemble Turn 2.
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_t1',
          role: 'user',
          content: { text: '第一句问候' },
          createdAt: '2026-12-30T12:01:00.000Z',
        });
        insertMessage(db, {
          id: 'msg_t1_a',
          role: 'ailora',
          content: { text: '你好呀，今天过得如何？' },
          createdAt: '2026-12-30T12:01:05.000Z',
        });
      });

      const turn2 = loadTurnAgentContext(
        db,
        steward,
        dir,
        '第二句追问',
        'thread_main',
        '第二句追问',
        '["delegate_worker"]',
        midSysCaps,
        'msg_t2',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'openai_responses',
      );
      expect(turn2.prefixSha256).toBe(turn1.prefixSha256);
      // Turn 1's user_0 is byte-identical in Turn 2!
      expect(turn2.modelMessages[0]).toEqual(turn1.modelMessages[0]);
      expect(turn2.modelMessages[1]).toEqual({
        role: 'assistant',
        content: '你好呀，今天过得如何？',
      });
      expect(turn2.modelMessages[2]).toEqual({ role: 'user', content: '第二句追问' });
      expect(turn2.modelMessages[3]?.role).toBe('system');
      // Delta does NOT duplicate into `### Core memory changes`.
      expect(turn2.promptParts.dynamicSuffix).toContain('<memory_update');
      expect(turn2.promptParts.dynamicSuffix).not.toContain('### Core memory changes');
      expect((turn2.promptParts.dynamicSuffix.match(/清溪/g) ?? []).length).toBe(1);
      expect((turn2.promptParts.dynamicSuffix.match(/手绘插画风/g) ?? []).length).toBe(1);

      // Without midConversationSystem: user_N starts with verbatim user text (no `<current_user_message>` prefix mutation)
      // and prior user_0..user_{N-1} stay completely immutable.
      const noMidSysTurn2 = loadTurnAgentContext(
        db,
        steward,
        dir,
        '第二句追问',
        'thread_main',
        '第二句追问',
        '["delegate_worker"]',
        BASE_CAPS,
        'msg_t2',
      );
      expect(noMidSysTurn2.modelMessages[0]).toEqual({ role: 'user', content: '第一句问候' });
      expect(noMidSysTurn2.modelMessages[2]?.role).toBe('user');
      expect(String(noMidSysTurn2.modelMessages[2]?.content).startsWith('第二句追问\n\n')).toBe(
        true,
      );
      expect(String(noMidSysTurn2.modelMessages[2]?.content)).not.toContain(
        '<current_user_message>',
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C6.4 + C8.1 + E3: delegate_worker keeps acceptance_criteria once, omits app path_hint, forwards style_notes, and updates prompt guidance', async () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-delegate-clean-');
    try {
      // Schema checks: check_criteria is retired; style_notes and source_code are accepted.
      expect(
        DelegateWorkerInputSchema.safeParse({
          goal: '写一个模块',
          artifact_kind: 'source_code',
          style_notes: ['命名清晰简洁'],
        }).success,
      ).toBe(true);
      expect(
        DelegateWorkerInputSchema.safeParse({
          goal: '写一个文档',
          check_criteria: [{ check_id: 'doc.file_exists' }],
        }).success,
      ).toBe(false);

      const tools = createInteractionAgentTools({
        db,
        runStore: new RunStore(db),
        threadId: 'thread_main',
        traceId: 'tr_delegate_c64_c81',
        dataDir: dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          opts: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id?: string }>;
      };

      const appRes = await delegate.execute(
        {
          goal: '创建一个专注计时器离线微应用',
          acceptance_criteria: ['支持 25 分钟倒计时开始、暂停和重置'],
          style_notes: ['使用温润棉纸配色与清晰衬线数字'],
          deliverables: [
            {
              kind: 'app',
              description: '专注计时器小应用',
              path_hint: 'focus-timer.html',
              artifact_kind: 'static_html',
            },
          ],
        },
        { toolCallId: 'tc_app_clean', messages: [] },
      );
      expect(appRes.ok).toBe(true);
      const appRun = db
        .prepare('SELECT acceptance_criteria_json, verification_brief_json FROM runs WHERE id = ?')
        .get(appRes.run_id!) as {
        acceptance_criteria_json: string;
        verification_brief_json: string;
      };
      const appMeta = JSON.parse(
        (
          db
            .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
            .get(appRes.run_id!) as { value_json: string }
        ).value_json,
      ) as { intent: string; delegate: { style_notes?: string[]; acceptance_criteria: string[] } };

      // C6.4: Acceptance criteria are NOT duplicated inside spec.intent.
      expect(appMeta.intent).not.toContain('Acceptance criteria:');
      expect(JSON.parse(appRun.acceptance_criteria_json)).toEqual([
        '支持 25 分钟倒计时开始、暂停和重置',
      ]);
      // C8.1: Conflicting app path_hint is omitted from Deliverables in spec.intent.
      expect(appMeta.intent).not.toContain('focus-timer.html');
      expect(appMeta.intent).toContain('- [app] 专注计时器小应用');
      // E3: style_notes forwarded to worker intent and verificationBrief without blocking human gate.
      expect(appMeta.intent).toContain('Style & craft notes (non-blocking guidance):');
      expect(appMeta.intent).toContain('使用温润棉纸配色与清晰衬线数字');
      expect(appMeta.delegate.style_notes).toEqual(['使用温润棉纸配色与清晰衬线数字']);
      const brief = JSON.parse(appRun.verification_brief_json) as { style_notes?: string[] };
      expect(brief.style_notes).toEqual(['使用温润棉纸配色与清晰衬线数字']);

      // Non-app report deliverable still keeps its path_hint.
      const reportRes = await delegate.execute(
        {
          goal: '整理季度调研简报',
          deliverables: [
            {
              kind: 'report',
              description: '季度调研简报',
              path_hint: 'notes/q4-brief.md',
              artifact_kind: 'markdown_document',
            },
          ],
        },
        { toolCallId: 'tc_report_hint', messages: [] },
      );
      expect(reportRes.ok).toBe(true);
      const reportMeta = JSON.parse(
        (
          db
            .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
            .get(reportRes.run_id!) as { value_json: string }
        ).value_json,
      ) as { intent: string };
      expect(reportMeta.intent).toContain('(path hint: notes/q4-brief.md)');

      // Guidance alignment in contract & self-handbook.
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('style_notes');
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('human_checkpoints');
      expect(AILORA_SELF_HANDBOOK).toContain('style_notes');
      expect(AILORA_SELF_HANDBOOK).toContain('source_code');
      expect(AILORA_SELF_HANDBOOK).not.toContain('structured `check_criteria`');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('K5-Presentation + K2-Main: acceptance presentation calls gateway on dialogue scenario with observer sidecar admission and MainTurnRouter forwards prefixSha256', async () => {
    const capturedCalls: Array<Record<string, unknown>> = [];
    const mockGateway = {
      isTierReady: () => true,
      generateText: vi.fn(async (req: Record<string, unknown>) => {
        capturedCalls.push(req);
        return { text: '已经帮你做好，放进收藏里了。', costUsd: 0.0001 };
      }),
    } as unknown as ModelGateway;

    const handoff: SubagentHandoff = {
      handoff_id: 'ho_k5_1',
      run_id: 'run_k5_1',
      role: 'worker',
      status: 'completed',
      brief: {
        goal: '整理阅读笔记',
        constraints: [],
        expected_deliverables: ['阅读笔记'],
        acceptance_criteria: [],
        workspace_ref: 'tasks/run_k5_1',
        verification_route: 'surface_only',
        trigger_reasons: ['single_surface_only_artifact'],
      },
      artifacts: [
        {
          artifact_id: 'art_1',
          title: '阅读笔记.md',
          kind: 'markdown_document',
          library_item_id: 'lib_k5_1',
        },
      ],
      acceptance_evidence: [],
      unresolved: [],
      retry: { attempt: 0, max_attempts: 1, cost_usd: 0.01, idempotency_keys: [] },
      resume_state: { completed_steps: [], artifacts_so_far: [] },
      presentation_context: {
        title: '阅读笔记',
        deliverable_titles: ['阅读笔记.md'],
        has_deliverables: true,
        is_interactive_app: false,
        user_safe_notes: [],
      },
    };

    const presented = await presentMainAcceptance({
      gateway: mockGateway,
      traceId: 'tr_k5_sidecar',
      runId: 'run_k5_1',
      route: 'surface_only',
      handoff,
      runtimeAction: 'deliver',
      runtimeSafeSummaryKey: 'delivered',
    });
    expect(presented.errorState).toBeUndefined();
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.['tier']).toBe('balanced');
    expect(capturedCalls[0]?.['scenario']).toBe('dialogue');
    expect(capturedCalls[0]?.['usageScope']).toBe('sidecar');
    expect(capturedCalls[0]?.['observer']).toBe(true);
    expect(capturedCalls[0]?.['maxOutputTokens']).toBe(4096);

    // MainTurnRouter passes deterministic prefixSha256 and thread-scoped cacheKey on main_turn calls.
    const db = createTestDb();
    const dir = makeTempDir('ailora-router-prefix-');
    try {
      const streamCalls: Array<Record<string, unknown>> = [];
      const routerGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          route: {
            provider: 'openai',
            apiProtocol: 'openai_responses',
            modelId: 'gpt-5',
            credentialHandle: 'cred://test',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          inferred: {
            protocol: 'openai_responses',
            contextWindow: 128_000,
            capabilities: { ...BASE_CAPS, midConversationSystem: true },
          },
        }),
        streamText: vi.fn(async (req: Record<string, unknown>) => {
          streamCalls.push(req);
          async function* textStream() {
            yield '你好，我在桌前。';
          }
          return {
            textStream: textStream(),
            finalize: async () => ({ text: '你好，我在桌前。' }),
          };
        }),
      } as unknown as ModelGateway;

      const steward = new MemorySteward(db);
      const router = new MainTurnRouter(
        db,
        new RunStore(db),
        steward,
        routerGateway,
        undefined,
        undefined,
        {
          dataDir: dir,
        },
      );

      const out1 = await router.handleUserTurn({ threadId: 'thread_main', text: '早上好' });
      const out2 = await router.handleUserTurn({ threadId: 'thread_main', text: '今天天气不错' });
      expect(out1.kind).toBe('direct_reply');
      expect(out2.kind).toBe('direct_reply');
      expect(streamCalls).toHaveLength(2);
      expect(typeof streamCalls[0]?.['prefixSha256']).toBe('string');
      expect(String(streamCalls[0]?.['prefixSha256'])).toMatch(/^[a-f0-9]{64}$/);
      expect(streamCalls[1]?.['prefixSha256']).toBe(streamCalls[0]?.['prefixSha256']);
      expect(streamCalls[0]?.['cacheKey']).toBe('ailora:thread_main');
      const turn1Msgs = streamCalls[0]?.['messages'] as Array<{ role: string; content: unknown }>;
      const turn2Msgs = streamCalls[1]?.['messages'] as Array<{ role: string; content: unknown }>;
      expect(turn1Msgs[0]).toEqual({ role: 'user', content: '早上好' });
      expect(turn2Msgs[0]).toEqual(turn1Msgs[0]);
      expect(turn2Msgs[2]).toEqual({ role: 'user', content: '今天天气不错' });
      expect(turn2Msgs[3]?.role).toBe('system');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MAJOR #2: enforces openai_responses-only guard for mid-conversation system messages and locks 4-turn KV cache prefix monotonically on openai_chat', async () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-major2-4turn-');
    try {
      const steward = new MemorySteward(db);
      const nowIso = '2026-12-30T14:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, created_at, thread_id, source_text
           ) VALUES ('rtn_4t_1', '晨间梳理', '0 8 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每天早上八点梳理待办')`,
        ).run(nowIso, nowIso);
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);

      // Even if capabilities.midConversationSystem is true, non-openai_responses protocols MUST NOT emit trailing system messages.
      const forcedMidCaps = { ...BASE_CAPS, midConversationSystem: true };
      for (const proto of [
        'openai_chat',
        'anthropic_messages',
        'google_genai',
        undefined,
      ] as const) {
        const guarded = loadTurnAgentContext(
          db,
          steward,
          dir,
          '测试协议护栏',
          'thread_main',
          '测试协议护栏',
          '["delegate_worker"]',
          forcedMidCaps,
          'msg_guard',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          proto,
        );
        expect(
          guarded.modelMessages.some((m) => m.role === 'system'),
          `protocol=${String(proto)}`,
        ).toBe(false);
        expect(guarded.modelMessages).toHaveLength(1);
        expect(String(guarded.modelMessages[0]?.content).startsWith('测试协议护栏\n\n')).toBe(true);
      }

      // 4-turn monotonic cross-turn KV cache prefix test on openai_chat (even when catalog/user sets midConversationSystem: true).
      const streamCalls: Array<{
        readonly system: string;
        readonly systemBlocks: ReadonlyArray<{
          readonly text: string;
          readonly cacheControl?: boolean;
        }>;
        readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
        readonly prefixSha256: string;
      }> = [];
      let replyIndex = 0;
      const routerGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          route: {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'deepseek-v4.1-flash-1214',
            credentialHandle: 'cred://test',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          inferred: {
            protocol: 'openai_chat',
            contextWindow: 1_000_000,
            capabilities: { ...BASE_CAPS, midConversationSystem: true },
          },
        }),
        streamText: vi.fn(async (req: Record<string, unknown>) => {
          replyIndex += 1;
          const reply = `第 ${replyIndex} 轮答复内容。`;
          streamCalls.push({
            system: String(req['system'] ?? ''),
            systemBlocks: (req['systemBlocks'] ?? []) as Array<{
              text: string;
              cacheControl?: boolean;
            }>,
            messages: (req['messages'] ?? []) as Array<{ role: string; content: unknown }>,
            prefixSha256: String(req['prefixSha256'] ?? ''),
          });
          async function* textStream() {
            yield reply;
          }
          return {
            textStream: textStream(),
            finalize: async () => ({ text: reply }),
          };
        }),
      } as unknown as ModelGateway;

      const router = new MainTurnRouter(
        db,
        new RunStore(db),
        steward,
        routerGateway,
        undefined,
        undefined,
        { dataDir: dir },
      );

      const prompts = [
        '第一轮：我们来规划下周的摄影行程。',
        '第二轮：把路线调整成两天一夜，优先清晨光线。',
        '第三轮：加上器材清单和备用雨天方案。',
        '第四轮：最后整理成简洁出发前检查项。',
      ];
      for (let i = 0; i < prompts.length; i += 1) {
        if (i === 2) {
          // Mutate live workspace state mid-conversation to verify volatile <active_run_delta>
          // changes without mutating systemBlocks or prior user_0..assistant_{N-1}.
          withImmediateTx(db, () => {
            db.prepare(
              `INSERT INTO goals (id, kind, title, subtitle, status, created_at, updated_at, thread_id)
               VALUES ('gol_4turn_mid', 'goal', '秋季摄影行', '两天一夜路线', 'active', ?, ?, 'thread_main')`,
            ).run(nowIso, nowIso);
          });
        }
        const out = await router.handleUserTurn({ threadId: 'thread_main', text: prompts[i]! });
        expect(out.kind).toBe('direct_reply');
      }

      expect(streamCalls).toHaveLength(4);
      const baseSystem = streamCalls[0]!.system;
      const baseBlocks = streamCalls[0]!.systemBlocks;
      const baseSha = streamCalls[0]!.prefixSha256;

      for (let t = 0; t < 4; t += 1) {
        const call = streamCalls[t]!;
        // System prompt + systemBlocks (immutablePrefix + semiStaticAnchor) stay 100% byte-identical across all 4 turns.
        expect(call.prefixSha256).toBe(baseSha);
        expect(call.system).toBe(baseSystem);
        expect(call.systemBlocks).toEqual(baseBlocks);
        // Zero mid-conversation role:'system' messages on openai_chat.
        expect(call.messages.some((m) => m.role === 'system')).toBe(false);
        expect(call.messages).toHaveLength(2 * t + 1);

        // Trailing user_N starts with verbatim user text followed by `\n\n` and dynamicSuffix.
        const lastMsg = call.messages[call.messages.length - 1]!;
        expect(lastMsg.role).toBe('user');
        expect(String(lastMsg.content).startsWith(`${prompts[t]!}\n\n`)).toBe(true);

        if (t >= 1) {
          const prev = streamCalls[t - 1]!;
          // Locked prefix `[user_0, assistant_0, ..., user_{t-2}, assistant_{t-2}]` is 100% byte-identical to Turn t-1!
          const lockedPrefixCount = 2 * (t - 1);
          expect(call.messages.slice(0, lockedPrefixCount)).toEqual(
            prev.messages.slice(0, lockedPrefixCount),
          );
          // Replayed `user_{t-1}` is an exact byte prefix of Turn t-1's trailing user message.
          const replayedPrevUser = call.messages[lockedPrefixCount]!;
          expect(replayedPrevUser).toEqual({ role: 'user', content: prompts[t - 1]! });
          expect(
            String(prev.messages[prev.messages.length - 1]!.content).startsWith(
              `${String(replayedPrevUser.content)}\n\n`,
            ),
          ).toBe(true);
        }
      }
      // Volatile goal added before Turn 3 arrives inside Turn 3's dynamicSuffix (tail of user_2), never in systemBlocks.
      expect(String(streamCalls[2]!.messages[4]!.content)).toContain('秋季摄影行');
      expect(streamCalls[2]!.system).not.toContain('秋季摄影行');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MAJOR #3: freezes pinned_facts_md into TurnPromptBaseline, migrates legacy v3 snapshots cleanly, delivers mid-session routine/claim deltas via <memory_update>, and refreshes baseline over budget', async () => {
    const db = createTestDb();
    const dir = makeTempDir('ailora-major3-pinned-');
    try {
      const steward = new MemorySteward(db);
      const nowIso = '2026-12-30T15:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, created_at, thread_id, source_text
           ) VALUES ('rtn_base_1', '晚间读书', '0 21 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每晚九点读书半小时')`,
        ).run(nowIso, nowIso);
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);

      const turn1 = loadTurnAgentContext(
        db,
        steward,
        dir,
        '开始聊聊今天计划',
        'thread_main',
        '开始聊聊今天计划',
        '["delegate_worker"]',
        BASE_CAPS,
        'msg_m3_1',
        128_000,
      );
      expect(turn1.promptParts.semiStaticAnchor).toContain('每晚九点读书半小时');
      expect(turn1.promptParts.dynamicSuffix).not.toContain('<memory_update');
      const snapAfterT1 = JSON.parse(
        (
          db
            .prepare(
              "SELECT value FROM system_meta WHERE key = 'turn_prompt_snapshot_v3:thread_main'",
            )
            .get() as { value: string }
        ).value,
      ) as { version: number; baseline: { pinned_facts_md?: string } };
      expect(snapAfterT1.version).toBe(3);
      expect(snapAfterT1.baseline.pinned_facts_md).toContain('每晚九点读书半小时');

      // Mid-session: add a new routine, edit the original routine, and add a thread-local pinned claim.
      withImmediateTx(db, () => {
        db.prepare(
          "UPDATE routines SET title = '晚间精读', source_text = '每晚九点精读半小时' WHERE id = 'rtn_base_1'",
        ).run();
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, created_at, thread_id, source_text
           ) VALUES ('rtn_mid_2', '周五周报复盘', '0 17 * * 5', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每周五下午五点写周报复盘')`,
        ).run(nowIso, nowIso);
        insertMessage(db, {
          id: 'msg_m3_src',
          role: 'user',
          content: { text: '这个线程的发布窗口锁定在周四上午十点' },
          createdAt: '2026-12-30T15:01:00.000Z',
        });
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '发布窗口锁定在周四上午十点',
        sourceQuote: '这个线程的发布窗口锁定在周四上午十点',
        sourceMessageId: 'msg_m3_src',
        nowIso: '2026-12-30T15:01:01.000Z',
      });
      syncPinnedFactsForThread(db, 'thread_main', '2026-12-30T15:01:02.000Z');

      const turn2 = loadTurnAgentContext(
        db,
        steward,
        dir,
        '周四发布窗口怎么安排',
        'thread_main',
        '周四发布窗口怎么安排',
        '["delegate_worker"]',
        BASE_CAPS,
        'msg_m3_2',
        128_000,
      );
      // Both immutablePrefix and semiStaticAnchor (i.e. all systemBlocks) stay 100% byte-identical!
      expect(turn2.prefixSha256).toBe(turn1.prefixSha256);
      expect(turn2.promptParts.immutablePrefix).toBe(turn1.promptParts.immutablePrefix);
      expect(turn2.promptParts.semiStaticAnchor).toBe(turn1.promptParts.semiStaticAnchor);
      expect(turn2.promptParts.semiStaticAnchor).not.toContain('每周五下午五点写周报复盘');
      expect(turn2.promptParts.semiStaticAnchor).not.toContain('发布窗口锁定在周四上午十点');

      // Mid-session changes arrive cleanly in <memory_update> without stray <pinned_facts> wrapper tags.
      expect(turn2.promptParts.dynamicSuffix).toContain('<memory_update');
      expect(turn2.promptParts.dynamicSuffix).toContain(
        '### Pinned thread facts & commitments changes',
      );
      expect(turn2.promptParts.dynamicSuffix).toContain('每晚九点精读半小时');
      expect(turn2.promptParts.dynamicSuffix).toContain('每周五下午五点写周报复盘');
      expect(turn2.promptParts.dynamicSuffix).toContain('发布窗口锁定在周四上午十点');
      expect(turn2.promptParts.dynamicSuffix).not.toContain('<pinned_facts');
      // Deduped out of <recalled_claims> because it is already injected via <memory_update>.
      expect(turn2.promptParts.dynamicSuffix).not.toContain('<recalled_claims>');
      // Budget pinnedFactTokens stays consistent with the frozen semiStaticAnchor block.
      expect(turn2.contextBudget.pinnedFactTokens).toBe(turn1.contextBudget.pinnedFactTokens);

      // Smooth legacy v3 snapshot migration: snapshot lacking `pinned_facts_md` backfills without churn.
      const legacySnap = JSON.parse(
        (
          db
            .prepare(
              "SELECT value FROM system_meta WHERE key = 'turn_prompt_snapshot_v3:thread_main'",
            )
            .get() as { value: string }
        ).value,
      ) as { version: number; baseline: Record<string, unknown>; updated_at: string };
      delete legacySnap.baseline['pinned_facts_md'];
      db.prepare(
        `UPDATE system_meta SET value = ? WHERE key = 'turn_prompt_snapshot_v3:thread_main'`,
      ).run(JSON.stringify(legacySnap));

      const migrated = loadTurnAgentContext(
        db,
        steward,
        dir,
        '继续',
        'thread_main',
        '继续',
        '["delegate_worker"]',
        BASE_CAPS,
        'msg_m3_3',
        128_000,
      );
      expect(migrated.promptParts.semiStaticAnchor).toContain('每周五下午五点写周报复盘');
      expect(migrated.promptParts.dynamicSuffix).not.toContain(
        '### Pinned thread facts & commitments changes',
      );
      const migratedStored = JSON.parse(
        (
          db
            .prepare(
              "SELECT value FROM system_meta WHERE key = 'turn_prompt_snapshot_v3:thread_main'",
            )
            .get() as { value: string }
        ).value,
      ) as { baseline: { pinned_facts_md?: string } };
      expect(typeof migratedStored.baseline.pinned_facts_md).toBe('string');
      expect(migratedStored.baseline.pinned_facts_md).toContain('每周五下午五点写周报复盘');

      // When pinned-facts delta exceeds MAX_MEMORY_DELTA_CHANGES / MAX_MEMORY_DELTA_CHARS,
      // baseline refreshes cleanly instead of truncating the delta.
      withImmediateTx(db, () => {
        for (let i = 0; i < 28; i += 1) {
          db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, source_text
             ) VALUES (?, ?, '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', ?)`,
          ).run(
            `rtn_burst_${String(i).padStart(2, '0')}`,
            `专项例行检查事项 ${String(i).padStart(2, '0')} 详述`,
            nowIso,
            nowIso,
            `定时检查事项 ${String(i).padStart(2, '0')} 的完整说明与验收步骤`,
          );
        }
      });
      syncPinnedFactsForThread(db, 'thread_main', '2026-12-30T15:05:00.000Z');

      const refreshed = loadTurnAgentContext(
        db,
        steward,
        dir,
        '看看最新安排',
        'thread_main',
        '看看最新安排',
        '["delegate_worker"]',
        BASE_CAPS,
        'msg_m3_4',
        128_000,
      );
      expect(refreshed.promptParts.semiStaticAnchor).not.toBe(
        migrated.promptParts.semiStaticAnchor,
      );
      expect(refreshed.promptParts.semiStaticAnchor).toContain('定时检查事项 00');
      expect(refreshed.promptParts.dynamicSuffix).not.toContain(
        '### Pinned thread facts & commitments changes',
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aligns ThreadCompactor budget accounting 1:1 with frozen pinned_facts_md across mid-session adds, deletions, empty baselines, and near-hard-limit compaction', async () => {
    // Part A: Mid-session add & delete 1:1 parity + zero double-counting + explicit 0 frozen baseline.
    {
      const db = createTestDb();
      const dir = makeTempDir('ailora-budget-parity-a-');
      try {
        const steward = new MemorySteward(db);
        const compactor = new ThreadCompactor(db);
        const nowIso = '2026-12-30T16:00:00.000Z';

        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, source_text
             ) VALUES ('rtn_par_1', '晨间记录', '0 8 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每天早上八点整理当日核心目标与日程安排')`,
          ).run(nowIso, nowIso);
        });
        syncPinnedFactsForThread(db, 'thread_main', nowIso);

        const turn1 = loadTurnAgentContext(
          db,
          steward,
          dir,
          '开启今天对话',
          'thread_main',
          '开启今天对话',
          '["delegate_worker"]',
          BASE_CAPS,
          'msg_unpersisted_t1',
          128_000,
        );
        expect(turn1.contextBudget.pinnedFactTokens).toBeGreaterThan(0);
        expect(turn1.baseBudgetParts.frozenPinnedFactTokens).toBe(
          turn1.contextBudget.pinnedFactTokens,
        );

        // Mid-session addition: insert a new routine AND a thread-local core claim.
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, source_text
             ) VALUES ('rtn_par_2', '晚间复盘', '0 22 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', '每晚十点记录三件值得保留的进展与明日待办')`,
          ).run('2026-12-30T16:01:00.000Z', '2026-12-30T16:01:00.000Z');
          insertMessage(db, {
            id: 'msg_par_claim_src',
            role: 'user',
            content: { text: '本线程的季度归档截止日定在下周三晚上六点' },
            createdAt: '2026-12-30T16:01:05.000Z',
          });
        });
        steward.upsertClaim({
          topic: 'fact',
          tier: 'core',
          text: '季度归档截止日定在下周三晚上六点',
          sourceQuote: '本线程的季度归档截止日定在下周三晚上六点',
          sourceMessageId: 'msg_par_claim_src',
          nowIso: '2026-12-30T16:01:06.000Z',
        });
        syncPinnedFactsForThread(db, 'thread_main', '2026-12-30T16:01:07.000Z');

        const turnAdd = loadTurnAgentContext(
          db,
          steward,
          dir,
          '查看当前安排',
          'thread_main',
          '查看当前安排',
          '["delegate_worker"]',
          BASE_CAPS,
          'msg_unpersisted_add',
          128_000,
        );
        expect(turnAdd.contextBudget.memoryUpdateTokens).toBeGreaterThan(0);
        expect(turnAdd.contextBudget.pinnedFactTokens).toBe(turn1.contextBudget.pinnedFactTokens);

        const liveStatusAdd = buildThreadContextStatus({
          db,
          threadId: 'thread_main',
          contextWindow: 128_000,
        });
        expect(liveStatusAdd.budget.pinnedFactTokens).toBeGreaterThan(
          turn1.contextBudget.pinnedFactTokens,
        );

        const assessAdd = compactor.assessThreadBudget('thread_main', {
          contextWindow: 128_000,
          baseParts: turnAdd.baseBudgetParts,
          excludeMessageId: 'msg_unpersisted_add',
        });
        expect(assessAdd.breakdown.pinnedFactTokens).toBe(turnAdd.contextBudget.pinnedFactTokens);
        expect(assessAdd.breakdown.pinnedFactTokens).toBe(turn1.contextBudget.pinnedFactTokens);
        expect(assessAdd.breakdown.pinnedFactTokens).not.toBe(
          liveStatusAdd.budget.pinnedFactTokens,
        );
        expect(assessAdd.breakdown.totalTokens).toBe(turnAdd.contextBudget.totalTokens);
        expect(assessAdd.estimatedTokens).toBe(turnAdd.contextBudget.totalTokens);
        expect(assessAdd.breakdown).toEqual(turnAdd.contextBudget);

        // Mid-session deletion: remove all routines and the thread-local claim so live pinnedFacts is empty.
        withImmediateTx(db, () => {
          db.prepare("DELETE FROM routines WHERE thread_id = 'thread_main'").run();
          db.prepare("DELETE FROM claims WHERE source_message_id = 'msg_par_claim_src'").run();
        });
        syncPinnedFactsForThread(db, 'thread_main', '2026-12-30T16:02:00.000Z');
        expect(loadPinnedFacts(db, 'thread_main', '2026-12-30T16:02:01.000Z')).toHaveLength(0);

        const turnDel = loadTurnAgentContext(
          db,
          steward,
          dir,
          '刚刚清空了定时安排',
          'thread_main',
          '刚刚清空了定时安排',
          '["delegate_worker"]',
          BASE_CAPS,
          'msg_unpersisted_del',
          128_000,
        );
        expect(turnDel.contextBudget.pinnedFactTokens).toBe(turn1.contextBudget.pinnedFactTokens);
        expect(turnDel.contextBudget.pinnedFactTokens).toBeGreaterThan(0);

        const assessDel = compactor.assessThreadBudget('thread_main', {
          contextWindow: 128_000,
          baseParts: turnDel.baseBudgetParts,
          excludeMessageId: 'msg_unpersisted_del',
        });
        expect(assessDel.breakdown.pinnedFactTokens).toBe(turnDel.contextBudget.pinnedFactTokens);
        expect(assessDel.breakdown.pinnedFactTokens).toBeGreaterThan(0);
        expect(assessDel.breakdown.totalTokens).toBe(turnDel.contextBudget.totalTokens);
        expect(assessDel.estimatedTokens).toBe(turnDel.contextBudget.totalTokens);
        expect(assessDel.breakdown).toEqual(turnDel.contextBudget);

        // Read-only status omitting frozenPinnedFactTokens continues reporting live pinnedFactTokens === 0.
        const liveStatusDel = buildThreadContextStatus({
          db,
          threadId: 'thread_main',
          contextWindow: 128_000,
        });
        expect(liveStatusDel.budget.pinnedFactTokens).toBe(0);

        // Explicit 0 frozen baseline: starting with zero pinned facts and adding a routine mid-session
        // must keep frozenPinnedFactTokens === 0 (!== undefined) and never fall back to live ledger tokens.
        db.prepare(
          `INSERT INTO threads (id, kind, title, created_at, updated_at)
           VALUES ('thr_empty_frozen', 'branch', 'Empty Frozen', ?, ?)`,
        ).run(nowIso, nowIso);
        const emptyT1 = loadTurnAgentContext(
          db,
          steward,
          dir,
          '空基线开场',
          'thr_empty_frozen',
          '空基线开场',
          '["delegate_worker"]',
          BASE_CAPS,
          'msg_unpersisted_empty_1',
          128_000,
        );
        expect(emptyT1.baseBudgetParts.frozenPinnedFactTokens).toBe(0);
        expect(emptyT1.contextBudget.pinnedFactTokens).toBe(0);

        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, created_at, thread_id, source_text
             ) VALUES ('rtn_empty_add', '午间散步', '0 13 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thr_empty_frozen', '每天下午一点提醒起身散步十五分钟并补充温水')`,
          ).run('2026-12-30T16:03:00.000Z', '2026-12-30T16:03:00.000Z');
        });
        syncPinnedFactsForThread(db, 'thr_empty_frozen', '2026-12-30T16:03:01.000Z');

        const emptyT2 = loadTurnAgentContext(
          db,
          steward,
          dir,
          '加上午间提醒了',
          'thr_empty_frozen',
          '加上午间提醒了',
          '["delegate_worker"]',
          BASE_CAPS,
          'msg_unpersisted_empty_2',
          128_000,
        );
        expect(emptyT2.baseBudgetParts.frozenPinnedFactTokens).toBe(0);
        expect(emptyT2.contextBudget.pinnedFactTokens).toBe(0);
        expect(emptyT2.contextBudget.memoryUpdateTokens).toBeGreaterThan(0);

        const liveStatusEmpty = buildThreadContextStatus({
          db,
          threadId: 'thr_empty_frozen',
          contextWindow: 128_000,
        });
        expect(liveStatusEmpty.budget.pinnedFactTokens).toBeGreaterThan(0);

        const assessEmpty = compactor.assessThreadBudget('thr_empty_frozen', {
          contextWindow: 128_000,
          baseParts: emptyT2.baseBudgetParts,
          excludeMessageId: 'msg_unpersisted_empty_2',
        });
        expect(assessEmpty.breakdown.pinnedFactTokens).toBe(0);
        expect(assessEmpty.breakdown.totalTokens).toBe(emptyT2.contextBudget.totalTokens);
        expect(assessEmpty.estimatedTokens).toBe(emptyT2.contextBudget.totalTokens);
        expect(assessEmpty.breakdown).toEqual(emptyT2.contextBudget);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Part B: Near-hard-limit deletion compacts cleanly instead of false ERR_LLM_INVALID: context_overflow.
    {
      const db = createTestDb();
      const dir = makeTempDir('ailora-budget-parity-b-');
      try {
        const steward = new MemorySteward(db);
        const runStore = new RunStore(db);
        const compactor = new ThreadCompactor(db);
        const baseMs = Date.parse('2026-12-30T17:00:00.000Z');
        const t0Iso = new Date(baseMs).toISOString();

        // Seed 10 routines (1,540 CJK chars total) so frozenPinnedFactTokens is ~1,840 while
        // deleting all 10 produces a removal delta (1,736 chars < MAX_MEMORY_DELTA_CHARS 1800,
        // 10 changes < MAX_MEMORY_DELTA_CHANGES 24) that keeps TurnPromptBaseline frozen.
        const routineLabels = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
        const cjkBody =
          '定时整理工作室日常手记与书桌物料清点核对确认档案编号并同步归类当日完成事项确保每项跟进清晰有序不遗漏任何细节顺带核查备忘清单与后续节奏安排复核长期目标进度记录每周灵感摘抄与资料整理情况归档核心笔记内容保持工作台整洁高效'
            .repeat(2)
            .slice(0, 148);
        withImmediateTx(db, () => {
          for (let i = 0; i < 10; i += 1) {
            const text = `例行事项${routineLabels[i]}：${cjkBody}`;
            db.prepare(
              `INSERT INTO routines (
                 id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
                 next_run_at, created_at, thread_id, source_text
               ) VALUES (?, ?, '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?, 'thread_main', ?)`,
            ).run(`rtn_hard_${i}`, `例行事项${routineLabels[i]}`, t0Iso, t0Iso, text);
          }
        });
        syncPinnedFactsForThread(db, 'thread_main', t0Iso);

        // Build exact Main tool schemas + definitions matching MainTurnRouter.
        const mainTools = createInteractionAgentTools({
          db,
          runStore,
          threadId: 'thread_main',
          traceId: 'tr_budget_probe',
          dataDir: dir,
          flushEvents: () => undefined,
        });
        const toolSchemasJson = JSON.stringify(Object.keys(mainTools));
        const toolDefinitionsText = serializeToolDefinitionsForBudget(mainTools);

        // Turn 1 freezes TurnPromptBaseline.pinned_facts_md (~1,780 tokens).
        const freezeTurn = loadTurnAgentContext(
          db,
          steward,
          dir,
          '先冻结基线',
          'thread_main',
          '先冻结基线',
          toolSchemasJson,
          BASE_CAPS,
          'msg_freeze_probe',
          128_000,
          toolDefinitionsText,
        );
        expect(freezeTurn.contextBudget.pinnedFactTokens).toBeGreaterThan(1_600);

        // Persist 2 large compactable older (user, ailora) turns + 1 short recent turn so extractive
        // compaction frees ~800 history tokens while keeping totalBefore < 6 * frozenPinnedFactTokens
        // (the exact regime where totalBefore >= 0.90*W and totalBefore - frozenPinned < 0.75*W).
        const fillerUnit = 'autumn breeze cedar lantern pebble harbor meadow willow ';
        withImmediateTx(db, () => {
          for (let turn = 0; turn < 2; turn += 1) {
            insertMessage(db, {
              id: `msg_old_u_${turn}`,
              role: 'user',
              content: { text: `older discussion topic ${fillerUnit.repeat(20)}` },
              createdAt: new Date(baseMs + (turn * 2 + 1) * 1000).toISOString(),
            });
            insertMessage(db, {
              id: `msg_old_a_${turn}`,
              role: 'ailora',
              content: { text: `older response summary ${fillerUnit.repeat(20)}` },
              createdAt: new Date(baseMs + (turn * 2 + 2) * 1000).toISOString(),
            });
          }
          insertMessage(db, {
            id: 'msg_recent_u',
            role: 'user',
            content: { text: '好的，继续下一步。' },
            createdAt: new Date(baseMs + 9_000).toISOString(),
          });
          insertMessage(db, {
            id: 'msg_recent_a',
            role: 'ailora',
            content: { text: '明白，随时可以开始。' },
            createdAt: new Date(baseMs + 10_000).toISOString(),
          });
        });

        // Delete all 10 routines and re-sync: live pinnedFactTokens becomes 0 while frozen
        // pinned_facts_md remains frozen in semiStaticAnchor.
        withImmediateTx(db, () => {
          db.prepare("DELETE FROM routines WHERE thread_id = 'thread_main'").run();
        });
        syncPinnedFactsForThread(db, 'thread_main', new Date(baseMs + 11_000).toISOString());
        expect(loadPinnedFacts(db, 'thread_main', new Date(baseMs + 12_000).toISOString())).toEqual(
          [],
        );

        const nextPromptText = '帮我梳理接下来的工作重点';
        const probeWide = loadTurnAgentContext(
          db,
          steward,
          dir,
          nextPromptText,
          'thread_main',
          nextPromptText,
          toolSchemasJson,
          BASE_CAPS,
          'msg_probe',
          128_000,
          toolDefinitionsText,
        );
        // Confirm baseline stayed frozen (did NOT refresh) and live pinned facts are 0.
        expect(probeWide.contextBudget.pinnedFactTokens).toBe(
          freezeTurn.contextBudget.pinnedFactTokens,
        );
        expect(
          buildThreadContextStatus({ db, threadId: 'thread_main', contextWindow: 128_000 }).budget
            .pinnedFactTokens,
        ).toBe(0);

        // Calibrate contextWindow W >= 8_192 inside the exact bug regime:
        //   totalTokens >= hardLimitTokens (0.90 * W)
        //   AND totalTokens - pinnedFactTokens < highWaterTokens (0.75 * W)
        const totalBefore = probeWide.contextBudget.totalTokens;
        const frozenPinned = probeWide.contextBudget.pinnedFactTokens;
        const nonPinnedTotal = totalBefore - frozenPinned;
        const minWindowForBugRegime = Math.floor(nonPinnedTotal / 0.75) + 2;
        const maxWindowForHardLimit = Math.floor(totalBefore / 0.9);
        expect(maxWindowForHardLimit).toBeGreaterThanOrEqual(minWindowForBugRegime);
        const calibratedWindow = Math.max(
          8_192,
          Math.floor((minWindowForBugRegime + maxWindowForHardLimit) / 2),
        );

        const turnBefore = loadTurnAgentContext(
          db,
          steward,
          dir,
          nextPromptText,
          'thread_main',
          nextPromptText,
          toolSchemasJson,
          BASE_CAPS,
          'msg_probe',
          calibratedWindow,
          toolDefinitionsText,
        );
        expect(turnBefore.contextBudget.shouldCompactHard).toBe(true);
        expect(
          turnBefore.contextBudget.totalTokens - turnBefore.contextBudget.pinnedFactTokens,
        ).toBeLessThan(turnBefore.contextBudget.highWaterTokens);

        const assessBefore = compactor.assessThreadBudget('thread_main', {
          contextWindow: calibratedWindow,
          baseParts: turnBefore.baseBudgetParts,
          excludeMessageId: 'msg_probe',
        });
        expect(assessBefore.shouldCompactSoft).toBe(true);
        expect(assessBefore.shouldCompactHard).toBe(true);
        expect(assessBefore.breakdown.pinnedFactTokens).toBe(
          turnBefore.contextBudget.pinnedFactTokens,
        );
        expect(assessBefore.breakdown.totalTokens).toBe(turnBefore.contextBudget.totalTokens);
        expect(assessBefore.estimatedTokens).toBe(turnBefore.contextBudget.totalTokens);

        // Run a real MainTurnRouter.handleUserTurn configured with new ThreadCompactor(db) and
        // contextWindow: calibratedWindow. Previously this skipped compaction and threw
        // ERR_LLM_INVALID (context_overflow); now it compacts older turns and replies cleanly.
        let episodesAtStreamTime = 0;
        const routerGateway = {
          isTierReady: () => true,
          getPrimaryRouteMeta: () => ({
            route: {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'test-window-model',
              credentialHandle: 'cred://test',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
            inferred: {
              protocol: 'openai_chat',
              contextWindow: calibratedWindow,
              capabilities: { ...BASE_CAPS },
            },
          }),
          streamText: vi.fn(async () => {
            episodesAtStreamTime = (
              db
                .prepare(
                  "SELECT COUNT(*) AS cnt FROM thread_episodes WHERE thread_id = 'thread_main'",
                )
                .get() as { cnt: number }
            ).cnt;
            async function* textStream() {
              yield '已经帮你整理好接下来的重点安排。';
            }
            return {
              textStream: textStream(),
              finalize: async () => ({ text: '已经帮你整理好接下来的重点安排。' }),
            };
          }),
        } as unknown as ModelGateway;

        const router = new MainTurnRouter(
          db,
          runStore,
          steward,
          routerGateway,
          undefined,
          undefined,
          {
            dataDir: dir,
            compactor: new ThreadCompactor(db),
          },
        );

        const result = await router.handleUserTurn({
          threadId: 'thread_main',
          text: nextPromptText,
        });
        expect(result.kind).toBe('direct_reply');
        expect(episodesAtStreamTime).toBeGreaterThanOrEqual(1);
        const episodeCount = (
          db
            .prepare("SELECT COUNT(*) AS cnt FROM thread_episodes WHERE thread_id = 'thread_main'")
            .get() as { cnt: number }
        ).cnt;
        expect(episodeCount).toBeGreaterThanOrEqual(1);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
