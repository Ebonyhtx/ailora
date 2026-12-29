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
  loadContextRawMessages,
  loadPinnedFacts,
  syncPinnedFactsForThread,
} from '../steward/index.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  buildLiveWorkspaceSnapshot,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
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

  it('K5-Sidecar + K2-Main: acceptance presentation calls gateway with scenario quick and MainTurnRouter forwards prefixSha256', async () => {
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
    expect(capturedCalls[0]?.['scenario']).toBe('quick');
    expect(capturedCalls[0]?.['usageScope']).toBe('sidecar');

    // MainTurnRouter passes deterministic prefixSha256 and thread-scoped cacheKey on main_turn calls.
    const db = createTestDb();
    const dir = makeTempDir('ailora-router-prefix-');
    try {
      const streamCalls: Array<Record<string, unknown>> = [];
      const routerGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          inferred: {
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
});
