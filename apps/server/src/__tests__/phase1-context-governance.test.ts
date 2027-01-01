import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_REGISTRY } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  MAX_CONTEXT_EPISODES,
  THREAD_CONTEXT_HARD_WATER_RATIO,
  THREAD_CONTEXT_HIGH_WATER_RATIO,
  THREAD_CONTEXT_LOW_WATER_RATIO,
  buildContextBudgetBreakdown,
  buildContextRefsTextBlock,
  buildLegacyEpisodeFromSummary,
  MemorySteward,
  ThreadCompactor,
  buildThreadContextStatus,
  computeEpisodeHash,
  emptyContextBudgetParts,
  estimateTextTokens,
  getLatestEpisode,
  insertEpisode,
  listThreadEpisodes,
  loadContextRawMessages,
  runMemoryDreaming,
  loadPinnedFacts,
  loadRawMessagesAfterBoundary,
  parseEpisodeSummaryJson,
  pinThreadFact,
  pruneInvalidPinnedFacts,
  resolveEpisodeCutoff,
  syncPinnedFactsForThread,
  unpinThreadFact,
} from '../steward/index.js';
import {
  buildAttachmentObservationStub,
  buildLargeTextObservationStub,
  projectHistoryForModel,
} from '../interaction/context-masking.js';
import { MAX_RECALL_MESSAGE_CHARS, recallMessages } from '../interaction/message-recall.js';
import {
  buildUserContentParts,
  estimateThreadBaseBudgetParts,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
import { runStewardDreamingStage } from '../main.js';
import { toolsForProfile } from '../interaction/tool-metadata.js';
import {
  serializeMainToolDefinitionsForBudget,
  serializeToolDefinitionsForBudget,
} from '../interaction/tool-budget.js';
import { createInteractionAgentTools, type InteractionToolsContext } from '../interaction/tools.js';

function insertClaim(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly tier: 'core' | 'archival' | 'pending';
    readonly text: string;
    readonly salience?: number;
    readonly status?: 'active' | 'superseded' | 'forgotten';
    readonly topic?: string;
    readonly nowIso?: string;
    readonly validAt?: string | null;
    readonly invalidAt?: string | null;
    readonly sourceMessageId?: string | null;
  },
): void {
  const nowIso = input.nowIso ?? '2026-12-19T10:00:00.000Z';
  db.prepare(
    `INSERT INTO claims (
       id, topic, tier, text, salience, sensitivity, source_message_id, source_quote,
       source_uri, supersedes_claim_id, version, status, valid_at, invalid_at,
       last_accessed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.topic ?? 'fact',
    input.tier,
    input.text,
    input.salience ?? 0.5,
    input.sourceMessageId ?? null,
    input.text,
    input.status ?? 'active',
    input.validAt === undefined ? nowIso : input.validAt,
    input.invalidAt ?? null,
    nowIso,
    nowIso,
    nowIso,
  );
}

function insertRoutine(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly title: string;
    readonly sourceText?: string | null;
    readonly config?: Record<string, unknown>;
    readonly enabled?: number;
    readonly pausedBy?: string | null;
    readonly goalId?: string | null;
    readonly threadId?: string;
  },
): void {
  const nowIso = '2026-12-19T10:00:00.000Z';
  db.prepare(
    `INSERT INTO routines (
       id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
       next_run_at, last_run_at, last_status, created_at, thread_id, goal_id,
       paused_by, resume_enabled, source_text, source_message_id
     ) VALUES (?, ?, '0 8 * * *', NULL, ?, 'run_once', ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, ?, NULL)`,
  ).run(
    input.id,
    input.title,
    JSON.stringify(input.config ?? { kind: 'agent', intent: `${input.title} intent` }),
    input.enabled ?? 1,
    nowIso,
    nowIso,
    input.threadId ?? 'thread_main',
    input.goalId ?? null,
    input.pausedBy ?? null,
    input.sourceText ?? null,
  );
}

function insertGoal(
  db: ReturnType<typeof openAiloraDatabase>,
  input: { readonly id: string; readonly status: string; readonly threadId?: string },
): void {
  const nowIso = '2026-12-19T10:00:00.000Z';
  db.prepare(
    `INSERT INTO goals (
       id, kind, parent_id, title, subtitle, status, created_at, updated_at,
       notes_md, thread_id
     ) VALUES (?, 'goal', NULL, ?, NULL, ?, ?, ?, NULL, ?)`,
  ).run(input.id, input.id, input.status, nowIso, nowIso, input.threadId ?? 'thread_main');
}

function insertMessage(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly threadId?: string;
    readonly role?: 'user' | 'ailora';
    readonly text: string;
    readonly createdAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO messages (id, thread_id, role, content_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.threadId ?? 'thread_main',
    input.role ?? 'user',
    JSON.stringify({ text: input.text }),
    input.createdAt,
  );
}

describe('ADR-0070 Tier 2 baseline thread_episodes & pinned facts invariants', () => {
  it('enforces UTF-8 byte-exact episode hashes, immutable triggers, and cascade cleanup', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      const applied = runMigrations(db);
      expect(applied.map((migration) => migration.version)).toEqual([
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
      ]);
      expect(runMigrations(db)).toEqual([]);

      const summaryMd = '约束：保留 "引号" 与换行\n第二行 — 中文摘要 ✨';
      const createdAt = '2026-12-19T10:05:00.000Z';
      const firstMessageAt = '2026-12-19T10:00:00.000Z';
      const lastMessageAt = '2026-12-19T10:04:59.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO threads (id, kind, title, created_at, updated_at)
           VALUES ('thr_mig', 'branch', '迁移测试', ?, ?)`,
        ).run(firstMessageAt, createdAt);
        db.prepare(
          `INSERT INTO threads (id, kind, title, created_at, updated_at)
           VALUES ('thr_zero', 'branch', '已删消息', ?, ?)`,
        ).run(firstMessageAt, createdAt);
        insertMessage(db, {
          id: 'msg_mig_1',
          threadId: 'thr_mig',
          role: 'user',
          text: '第一句话',
          createdAt: firstMessageAt,
        });
        insertMessage(db, {
          id: 'msg_mig_2',
          threadId: 'thr_mig',
          role: 'ailora',
          text: '最后一句',
          createdAt: lastMessageAt,
        });
        insertEpisode(
          db,
          buildLegacyEpisodeFromSummary({
            summaryId: 'sum_new',
            threadId: 'thr_mig',
            upToMessageId: 'msg_mig_2',
            toRowid: 2,
            summaryMd,
            createdAt,
            fromCreatedAt: firstMessageAt,
            toCreatedAt: lastMessageAt,
          }),
        );
        insertEpisode(
          db,
          buildLegacyEpisodeFromSummary({
            summaryId: 'sum_zero',
            threadId: 'thr_zero',
            upToMessageId: 'msg_deleted',
            toRowid: 0,
            summaryMd: '缺失消息摘要',
            createdAt,
            fromCreatedAt: null,
            toCreatedAt: null,
          }),
        );
      });

      const rows = db
        .prepare('SELECT * FROM thread_episodes ORDER BY thread_id ASC, seq ASC')
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      const byThread = new Map(rows.map((row) => [String(row['thread_id']), row]));
      const main = byThread.get('thr_mig');
      expect(main).toBeDefined();
      expect(main).toMatchObject({
        id: 'eps_legacy_sum_new',
        thread_id: 'thr_mig',
        seq: 0,
        from_message_id: null,
        from_rowid: null,
        to_message_id: 'msg_mig_2',
        to_rowid: 2,
        summary_md: summaryMd,
        source: 'legacy_import',
        created_at: createdAt,
      });
      // Hash golden assertion: TS preimage uses Buffer.byteLength(utf8) (multiline CJK + quotes
      // catch UTF-16 .length mismatches).
      expect(main?.['episode_hash']).toBe(
        computeEpisodeHash({
          id: String(main?.['id']),
          thread_id: String(main?.['thread_id']),
          seq: Number(main?.['seq']),
          from_message_id: null,
          to_message_id: String(main?.['to_message_id']),
          from_rowid: null,
          to_rowid: Number(main?.['to_rowid']),
          summary_md: String(main?.['summary_md']),
          summary_json: String(main?.['summary_json']),
          entities_json: String(main?.['entities_json']),
          source: 'legacy_import',
          created_at: String(main?.['created_at']),
        }),
      );
      const parsedSummary = parseEpisodeSummaryJson(String(main?.['summary_json']));
      expect(parsedSummary).toMatchObject({
        schema_version: 1,
        structured: false,
        legacy_summary_id: 'sum_new',
        sections: { constraints: '', decisions: '', facts: '', timeline: '' },
        coverage: {
          from_message_id: null,
          to_message_id: 'msg_mig_2',
          from_rowid: null,
          to_rowid: 2,
          from_created_at: firstMessageAt,
          to_created_at: lastMessageAt,
        },
      });
      expect(JSON.parse(String(main?.['entities_json']))).toEqual({
        schema_version: 1,
        status: 'legacy_unverified',
        entities: [],
      });

      const zero = byThread.get('thr_zero');
      expect(zero).toMatchObject({
        id: 'eps_legacy_sum_zero',
        to_message_id: 'msg_deleted',
        to_rowid: 0,
        source: 'legacy_import',
      });
      expect(
        parseEpisodeSummaryJson(String(zero?.['summary_json']))?.coverage.to_created_at,
      ).toBeNull();
      expect(zero?.['episode_hash']).toBe(
        computeEpisodeHash({
          id: String(zero?.['id']),
          thread_id: String(zero?.['thread_id']),
          seq: Number(zero?.['seq']),
          from_message_id: null,
          to_message_id: String(zero?.['to_message_id']),
          from_rowid: null,
          to_rowid: Number(zero?.['to_rowid']),
          summary_md: String(zero?.['summary_md']),
          summary_json: String(zero?.['summary_json']),
          entities_json: String(zero?.['entities_json']),
          source: 'legacy_import',
          created_at: String(zero?.['created_at']),
        }),
      );

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const pinnedColumns = (
        db.prepare('PRAGMA table_info(thread_pinned_facts)').all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(pinnedColumns).toEqual(['thread_id', 'entity_kind', 'entity_id', 'created_at']);

      // Immutability and append-only guards.
      expect(() =>
        db
          .prepare(
            "UPDATE thread_episodes SET summary_md = 'tampered' WHERE id = 'eps_legacy_sum_new'",
          )
          .run(),
      ).toThrow(/append-only/i);
      expect(() =>
        db.prepare("DELETE FROM thread_episodes WHERE id = 'eps_legacy_sum_new'").run(),
      ).toThrow(/append-only/i);
      expect(() =>
        db
          .prepare(
            "INSERT INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at) VALUES ('thr_mig', 'bogus', 'x', ?)",
          )
          .run(createdAt),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            "INSERT INTO thread_episodes (id, thread_id, seq, to_message_id, to_rowid, summary_md, summary_json, entities_json, source, episode_hash, created_at) VALUES ('bad_hash', 'thr_mig', 9, 'msg', 1, 'x', '{}', '{}', 'extractive', 'ABC', ?)",
          )
          .run(createdAt),
      ).toThrow();

      // Parent thread deletion cascades through episodes + pinned facts without tripping the guard.
      db.prepare(
        "INSERT INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at) VALUES ('thr_mig', 'claim', 'clm_x', ?)",
      ).run(createdAt);
      db.prepare("DELETE FROM threads WHERE id = 'thr_mig'").run();
      expect(
        db.prepare("SELECT COUNT(*) AS cnt FROM thread_episodes WHERE thread_id = 'thr_mig'").get(),
      ).toEqual({ cnt: 0 });
      expect(
        db
          .prepare("SELECT COUNT(*) AS cnt FROM thread_pinned_facts WHERE thread_id = 'thr_mig'")
          .get(),
      ).toEqual({ cnt: 0 });
    } finally {
      db.close();
    }
  });
});

describe('ADR-0070 Tier 0 context budget and hysteresis', () => {
  it('uses full context accounting with 70-75% soft and 90% hard thresholds (no count trigger)', () => {
    expect(THREAD_CONTEXT_HIGH_WATER_RATIO).toBe(0.75);
    expect(THREAD_CONTEXT_LOW_WATER_RATIO).toBe(0.4);
    expect(THREAD_CONTEXT_HARD_WATER_RATIO).toBe(0.9);
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('中文')).toBeGreaterThan(estimateTextTokens('ab'));

    const parts = {
      ...emptyContextBudgetParts(),
      frozenPrefixTokens: 30_000,
      historyMessageTokens: 39_999,
      currentUserTokens: 1,
    };
    const below = buildContextBudgetBreakdown(parts, 100_000);
    expect(below).toMatchObject({
      contextWindowTokens: 100_000,
      highWaterTokens: 75_000,
      lowWaterTokens: 40_000,
      hardLimitTokens: 90_000,
      totalTokens: 70_000,
      pressureRatio: 0.7,
      level: 'normal',
      shouldCompactSoft: false,
      shouldCompactHard: false,
    });
    const soft = buildContextBudgetBreakdown(
      { ...parts, historyMessageTokens: 44_999, currentUserTokens: 1 },
      100_000,
    );
    expect(soft).toMatchObject({
      totalTokens: 75_000,
      pressureRatio: 0.75,
      level: 'crowded',
      shouldCompactSoft: true,
      shouldCompactHard: false,
    });
    const hard = buildContextBudgetBreakdown(
      { ...parts, historyMessageTokens: 59_999, currentUserTokens: 1 },
      100_000,
    );
    expect(hard).toMatchObject({
      totalTokens: 90_000,
      level: 'crowded',
      shouldCompactSoft: true,
      shouldCompactHard: true,
    });
    const relaxed = buildContextBudgetBreakdown(
      { ...emptyContextBudgetParts(), frozenPrefixTokens: 39_000 },
      100_000,
    );
    expect(relaxed).toMatchObject({ level: 'relaxed', shouldCompactSoft: false });

    const minWindow = buildContextBudgetBreakdown(emptyContextBudgetParts(), 1_000);
    expect(minWindow.contextWindowTokens).toBe(8_192);
    expect(minWindow.highWaterTokens).toBe(6_144);
    expect(minWindow.hardLimitTokens).toBe(7_372);
  });
});

describe('ADR-0070 Tier 1 observation masking and recall', () => {
  it('masks only historical large text/attachments deterministically with recall handles', () => {
    const largeText = `开头线索${'很长的历史记录。'.repeat(600)}结尾线索`;
    const attachment = {
      library_item_id: 'lib_hist_1',
      title: '历史报表.html',
      mime_type: 'text/html',
      artifact_kind: 'file',
      bytes: 4096,
    };
    const entries = [
      { messageId: 'm0', role: 'user' as const, text: largeText },
      {
        messageId: 'm1',
        role: 'user' as const,
        text: '看下这份文件',
        attachments: [attachment],
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        messageId: `m${idx + 2}`,
        role: (idx % 2 === 0 ? 'ailora' : 'user') as 'user' | 'ailora',
        text: idx === 2 ? largeText : `近期消息 ${idx}`,
      })),
    ];
    const first = projectHistoryForModel(entries);
    const second = projectHistoryForModel(entries);
    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({ masked: true, maskedKinds: ['large_text'] });
    expect(first[0]?.text).toContain('<observation_stub kind="large_text"');
    expect(first[0]?.text).toContain('message_id="m0"');
    expect(first[0]?.text).toContain('recall(scope="messages", message_id="m0")');
    expect(first[0]?.text).toContain('sha256=');
    expect(first[0]?.text).toContain('preview_head: 开头线索');
    expect(first[0]?.text).toContain('结尾线索');
    expect(first[0]?.text.length).toBeLessThan(largeText.length);
    expect(first[1]).toMatchObject({ masked: true, maskedKinds: ['attachment'], attachments: [] });
    expect(first[1]?.text).toContain('<observation_stub kind="attachment"');
    expect(first[1]?.text).toContain('library_item_id="lib_hist_1"');
    expect(first[1]?.text).toContain('历史报表.html');
    // Recent window (last 8) is untouched even when large.
    expect(first[4]?.masked).toBe(false);
    expect(first[4]?.text).toBe(largeText);
    expect(first.slice(-8).every((entry) => !entry.masked)).toBe(true);

    // Stable helpers match projection output.
    expect(
      buildLargeTextObservationStub({ messageId: 'm0', role: 'user', text: largeText }),
    ).toContain('结尾线索');
    expect(buildAttachmentObservationStub({ messageId: 'm1', attachment })).toContain(
      'Historical attachment omitted from model context',
    );
  });

  it('recall reads long bodies with an explicit cap up to 32,000 chars without modifying stored rows', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-19T10:00:00.000Z';
      const fullText = `${'长'.repeat(5000)}`;
      const cappedText = `${'超'.repeat(40_000)}`;
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_full',
          text: fullText,
          createdAt: nowIso,
        });
        insertMessage(db, {
          id: 'msg_capped',
          text: cappedText,
          createdAt: nowIso,
        });
      });
      const truncated = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'Asia/Shanghai',
        messageId: 'msg_full',
      });
      expect(truncated[0]?.text.length).toBe(801);
      const full = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'Asia/Shanghai',
        messageId: 'msg_full',
        maxTextChars: 5000,
      });
      expect(full[0]?.text).toHaveLength(5000);
      const capped = recallMessages({
        db,
        threadId: 'thread_main',
        timeZone: 'Asia/Shanghai',
        messageId: 'msg_capped',
        maxTextChars: 100_000,
      });
      expect(capped[0]?.text.length).toBe(MAX_RECALL_MESSAGE_CHARS + 1);
      expect(capped[0]?.text.endsWith('…')).toBe(true);
      const stored = db
        .prepare("SELECT content_json FROM messages WHERE id = 'msg_full'")
        .get() as { content_json: string };
      expect(JSON.parse(stored.content_json).text).toBe(fullText);
      const storedCapped = db
        .prepare("SELECT content_json FROM messages WHERE id = 'msg_capped'")
        .get() as { content_json: string };
      expect(JSON.parse(storedCapped.content_json).text).toBe(cappedText);
    } finally {
      db.close();
    }
  });
});

describe('ADR-0070 Tier 2 episodes, pinned facts, and legacy boundary', () => {
  it('joins pinned facts live from claims/routines without copying text/status', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-19T10:00:00.000Z';
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_pin_src',
          text: '我在本对话里偏好清墨主题',
          createdAt: nowIso,
        });
        insertClaim(db, {
          id: 'clm_core',
          tier: 'core',
          text: '用户偏好清墨主题',
          salience: 0.9,
          nowIso,
          sourceMessageId: 'msg_pin_src',
        });
        insertClaim(db, {
          id: 'clm_pending',
          tier: 'pending',
          text: '待定偏好',
          salience: 0.8,
          nowIso,
          sourceMessageId: 'msg_pin_src',
        });
        insertClaim(db, {
          id: 'clm_forgotten',
          tier: 'core',
          text: '已遗忘偏好',
          status: 'forgotten',
          nowIso,
          sourceMessageId: 'msg_pin_src',
        });
        insertClaim(db, {
          id: 'clm_arch',
          tier: 'archival',
          text: '归档细节',
          nowIso,
          sourceMessageId: 'msg_pin_src',
        });
        // Global claim not originating from this thread is not auto-pinned by syncPinnedFactsForThread (ADR-0116 C7).
        insertClaim(db, {
          id: 'clm_global_unscoped',
          tier: 'core',
          text: '其他全局事实',
          salience: 0.95,
          nowIso,
        });
        insertGoal(db, { id: 'gol_active', status: 'active' });
        insertGoal(db, { id: 'gol_done', status: 'done' });
        insertRoutine(db, {
          id: 'rtn_live',
          title: '晨间整理',
          sourceText: '每天早上整理收藏',
          goalId: 'gol_active',
        });
        insertRoutine(db, { id: 'rtn_nogoal', title: '无目标约定' });
        insertRoutine(db, { id: 'rtn_paused', title: '暂停约定', pausedBy: 'goal_lifecycle' });
        insertRoutine(db, { id: 'rtn_disabled', title: '关闭约定', enabled: 0 });
        insertRoutine(db, { id: 'rtn_closedgoal', title: '完结目标约定', goalId: 'gol_done' });
      });

      expect(syncPinnedFactsForThread(db, 'thread_main', nowIso)).toBe(3);
      // sync only pins active core (non-pending) claims + live thread routines.
      const pinned = db
        .prepare(
          'SELECT thread_id, entity_kind, entity_id, created_at FROM thread_pinned_facts ORDER BY entity_kind, entity_id',
        )
        .all() as Array<Record<string, unknown>>;
      expect(pinned.map((row) => `${row['entity_kind']}:${row['entity_id']}`)).toEqual([
        'claim:clm_core',
        'routine:rtn_live',
        'routine:rtn_nogoal',
      ]);
      expect(Object.keys(pinned[0] ?? {})).toEqual([
        'thread_id',
        'entity_kind',
        'entity_id',
        'created_at',
      ]);
      let facts = loadPinnedFacts(db, 'thread_main', nowIso);
      expect(facts.map((fact) => fact.text)).toEqual([
        '用户偏好清墨主题',
        '每天早上整理收藏',
        '无目标约定 intent',
      ]);

      // Live single-source reflection: authoritative row edits show up immediately.
      db.prepare("UPDATE claims SET text = '用户偏好青瓷主题' WHERE id = 'clm_core'").run();
      db.prepare(
        "UPDATE routines SET source_text = '每天早上整理收藏与笔记' WHERE id = 'rtn_live'",
      ).run();
      facts = loadPinnedFacts(db, 'thread_main', nowIso);
      expect(facts.map((fact) => fact.text)).toEqual([
        '用户偏好青瓷主题',
        '每天早上整理收藏与笔记',
        '无目标约定 intent',
      ]);

      // Superseded/forgotten claim, paused/disabled/deleted routine stop hydrating immediately.
      db.prepare("UPDATE claims SET status = 'superseded' WHERE id = 'clm_core'").run();
      db.prepare("UPDATE routines SET paused_by = 'goal_lifecycle' WHERE id = 'rtn_live'").run();
      db.prepare("DELETE FROM routines WHERE id = 'rtn_nogoal'").run();
      expect(loadPinnedFacts(db, 'thread_main', nowIso)).toEqual([]);
      expect(pruneInvalidPinnedFacts(db, 'thread_main')).toBe(3);
      expect(loadPinnedFacts(db, 'thread_main', nowIso)).toEqual([]);

      // Bitemporal future / expired claims also fail closed.
      withImmediateTx(db, () => {
        insertClaim(db, {
          id: 'clm_future',
          tier: 'core',
          text: '未来生效',
          validAt: '2026-12-20T00:00:00.000Z',
          nowIso,
        });
        insertClaim(db, {
          id: 'clm_expired',
          tier: 'core',
          text: '已过期',
          invalidAt: '2026-12-19T09:00:00.000Z',
          nowIso,
        });
      });
      expect(pinThreadFact(db, 'thread_main', 'claim', 'clm_future', nowIso)).toBe(true);
      expect(pinThreadFact(db, 'thread_main', 'claim', 'clm_expired', nowIso)).toBe(true);
      expect(loadPinnedFacts(db, 'thread_main', nowIso)).toEqual([]);
      expect(unpinThreadFact(db, 'thread_main', 'claim', 'clm_future')).toBe(true);

      // Cap at 40 thread-local core claims by salience/recency/rowid.
      db.prepare('DELETE FROM thread_pinned_facts').run();
      withImmediateTx(db, () => {
        for (let i = 0; i < 45; i += 1) {
          insertClaim(db, {
            id: `clm_bulk_${String(i).padStart(2, '0')}`,
            tier: 'core',
            text: `核心事实 ${i}`,
            salience: i / 100,
            nowIso,
            sourceMessageId: 'msg_pin_src',
          });
        }
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);
      const bulk = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM thread_pinned_facts WHERE thread_id = 'thread_main' AND entity_kind = 'claim'",
        )
        .get() as { cnt: number };
      expect(bulk.cnt).toBe(40);
      const newest = db
        .prepare(
          "SELECT 1 FROM thread_pinned_facts WHERE thread_id = 'thread_main' AND entity_id = 'clm_bulk_44'",
        )
        .get();
      expect(newest).toBeDefined();
      const lowest = db
        .prepare(
          "SELECT 1 FROM thread_pinned_facts WHERE thread_id = 'thread_main' AND entity_id = 'clm_bulk_00'",
        )
        .get();
      expect(lowest).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('pins only validity-window core claims even when 40 higher-salience future/expired claims exist', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-19T10:00:00.000Z';
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_validity_src',
          text: '有效期测试消息',
          createdAt: nowIso,
        });
        for (let i = 0; i < 20; i += 1) {
          insertClaim(db, {
            id: `clm_future_${String(i).padStart(2, '0')}`,
            tier: 'core',
            text: `未来高显著事实 ${i}`,
            salience: 0.99,
            validAt: '2026-12-20T00:00:00.000Z',
            nowIso,
            sourceMessageId: 'msg_validity_src',
          });
          insertClaim(db, {
            id: `clm_expired_${String(i).padStart(2, '0')}`,
            tier: 'core',
            text: `过期高显著事实 ${i}`,
            salience: 0.99,
            invalidAt: '2026-12-19T09:00:00.000Z',
            nowIso,
            sourceMessageId: 'msg_validity_src',
          });
        }
        insertClaim(db, {
          id: 'clm_valid_low',
          tier: 'core',
          text: '当前有效但显著度较低的事实',
          salience: 0.01,
          validAt: nowIso,
          nowIso,
          sourceMessageId: 'msg_validity_src',
        });
      });
      expect(syncPinnedFactsForThread(db, 'thread_main', nowIso)).toBe(1);
      const pinned = db
        .prepare(
          "SELECT entity_id FROM thread_pinned_facts WHERE thread_id = 'thread_main' AND entity_kind = 'claim'",
        )
        .all() as Array<{ entity_id: string }>;
      expect(pinned.map((row) => row.entity_id)).toEqual(['clm_valid_low']);
      expect(loadPinnedFacts(db, 'thread_main', nowIso).map((fact) => fact.text)).toEqual([
        '当前有效但显著度较低的事实',
      ]);
    } finally {
      db.close();
    }
  });

  it('handles to_rowid === 0 legacy cutoffs without crashing or re-compacting covered rows', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-19T10:00:00.000Z';
      withImmediateTx(db, () => {
        insertMessage(db, { id: 'msg_1', text: '一', createdAt: '2026-12-19T10:00:00.000Z' });
        insertMessage(db, { id: 'msg_2', text: '二', createdAt: '2026-12-19T10:00:01.000Z' });
        insertMessage(db, { id: 'msg_3', text: '三', createdAt: '2026-12-19T10:00:02.000Z' });
        insertMessage(db, { id: 'msg_4', text: '四', createdAt: '2026-12-19T10:00:03.000Z' });
      });
      const legacyWithCoverage = buildLegacyEpisodeFromSummary({
        summaryId: 'sum_del_1',
        threadId: 'thread_main',
        upToMessageId: 'msg_deleted',
        toRowid: 0,
        summaryMd: '旧摘要',
        createdAt: '2026-12-19T10:00:05.000Z',
        fromCreatedAt: '2026-12-19T10:00:00.000Z',
        toCreatedAt: '2026-12-19T10:00:01.000Z',
      });
      const inserted = insertEpisode(db, legacyWithCoverage);
      expect(inserted.episode_hash).toBe(computeEpisodeHash(legacyWithCoverage));
      expect(() => insertEpisode(db, { ...legacyWithCoverage, id: 'eps_dup' })).toThrow();
      expect(() =>
        insertEpisode(
          db,
          { ...legacyWithCoverage, id: 'eps_bad_hash', episode_hash: '0'.repeat(64) },
          { preserveHash: true },
        ),
      ).toThrow(/hash mismatch/);

      expect(resolveEpisodeCutoff(db, 'thread_main', inserted)).toEqual({
        kind: 'created_at',
        createdAt: '2026-12-19T10:00:01.000Z',
      });
      expect(loadContextRawMessages(db, 'thread_main', inserted).map((row) => row.id)).toEqual([
        'msg_3',
        'msg_4',
      ]);

      // No coverage timestamp: re-read from origin rather than filtering by the legacy
      // summary creation time, which may postdate uncompressed recent messages.
      const legacyNoCoverage = buildLegacyEpisodeFromSummary({
        summaryId: 'sum_del_2',
        threadId: 'thread_main',
        upToMessageId: 'msg_deleted_2',
        toRowid: 0,
        summaryMd: '旧摘要二',
        createdAt: '2026-12-19T10:00:02.000Z',
        fromCreatedAt: null,
        toCreatedAt: null,
      });
      const second = insertEpisode(db, { ...legacyNoCoverage, seq: 1 });
      expect(resolveEpisodeCutoff(db, 'thread_main', second)).toEqual({ kind: 'start' });
      expect(loadContextRawMessages(db, 'thread_main', second).map((row) => row.id)).toEqual([
        'msg_1',
        'msg_2',
        'msg_3',
        'msg_4',
      ]);

      // Start boundary still returns all rows when explicitly requested.
      expect(
        loadRawMessagesAfterBoundary(db, 'thread_main', { kind: 'start' }).map((row) => row.id),
      ).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4']);

      const status = buildThreadContextStatus({
        db,
        threadId: 'thread_main',
        contextWindow: 128_000,
        nowIso,
      });
      expect(status).toMatchObject({
        thread_id: 'thread_main',
        episode_count: 2,
        pinned_count: 0,
        level: 'relaxed',
      });
      expect(status.recent_episodes.map((episode) => episode.seq)).toEqual([0, 1]);
      expect(listThreadEpisodes(db, 'thread_main', MAX_CONTEXT_EPISODES)).toHaveLength(2);
      expect(getLatestEpisode(db, 'thread_main')?.seq).toBe(1);

      // Remove legacy episode? Forbidden; thread cascade remains the only deletion path.
      expect(() =>
        db.prepare("DELETE FROM thread_episodes WHERE id = 'eps_legacy_sum_del_1'").run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('keeps recent uncompressed messages when a deleted legacy boundary has no coverage and an older summary timestamp', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_old',
          text: '很早以前的对话',
          createdAt: '2026-12-19T09:00:00.000Z',
        });
        insertMessage(db, {
          id: 'msg_recent_1',
          text: '压缩前保留的最近消息一',
          createdAt: '2026-12-19T10:00:00.000Z',
        });
        insertMessage(db, {
          id: 'msg_recent_2',
          text: '压缩前保留的最近消息二',
          createdAt: '2026-12-19T10:05:00.000Z',
        });
      });
      // Legacy compaction ran at 10:10 after keeping recent rows from 10:00/10:05 raw;
      // the up_to message was later deleted so migration records to_rowid=0 and no coverage.
      const legacy = buildLegacyEpisodeFromSummary({
        summaryId: 'sum_late',
        threadId: 'thread_main',
        upToMessageId: 'msg_deleted_up_to',
        toRowid: 0,
        summaryMd: '旧摘要：覆盖早期对话',
        createdAt: '2026-12-19T10:10:00.000Z',
        fromCreatedAt: '2026-12-19T09:00:00.000Z',
        toCreatedAt: null,
      });
      const episode = insertEpisode(db, legacy);
      expect(resolveEpisodeCutoff(db, 'thread_main', episode)).toEqual({ kind: 'start' });
      const rawIds = loadContextRawMessages(db, 'thread_main', episode).map((row) => row.id);
      expect(rawIds).toContain('msg_recent_1');
      expect(rawIds).toContain('msg_recent_2');
      expect(rawIds).toEqual(['msg_old', 'msg_recent_1', 'msg_recent_2']);
    } finally {
      db.close();
    }
  });
});

describe('ADR-0070 review fixes: shared ledger, hysteresis, scheduler', () => {
  const CAPS = {
    vision: false,
    pdf: false,
    audio: false,
    video: false,
    tools: true,
    reasoning: false,
    imageGen: false,
    videoGen: false,
    promptCaching: false,
    structuredOutput: true,
    nativeWebSearch: false,
    midConversationSystem: false,
  };

  it('shares one full ledger across prompt context, context-status, and compactor, including pinned facts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ledger-parity-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2020-01-01T00:00:00.000Z';
      withImmediateTx(db, () => {
        insertMessage(db, {
          id: 'msg_h1',
          text: '历史第一句：记住保留原始引用。',
          createdAt: '2026-12-19T09:00:00.000Z',
        });
        insertMessage(db, {
          id: 'msg_h2',
          role: 'ailora',
          text: '好的，会保留原始引用。',
          createdAt: '2026-12-19T09:00:01.000Z',
        });
        insertClaim(db, {
          id: 'clm_parity',
          tier: 'core',
          text: '用户偏好清墨主题',
          salience: 0.9,
          nowIso,
          validAt: nowIso,
          sourceMessageId: 'msg_h1',
        });
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);
      const steward = new MemorySteward(db);
      const toolSchemasJson = JSON.stringify(['manage_watch', 'recall_messages']);
      const contextWindow = 16_384;
      const context = loadTurnAgentContext(
        db,
        steward,
        dir,
        '下一页',
        'thread_main',
        '下一句问题',
        toolSchemasJson,
        CAPS,
        'msg_not_present',
        contextWindow,
      );
      const status = buildThreadContextStatus({
        db,
        threadId: 'thread_main',
        contextWindow,
        baseParts: context.baseBudgetParts,
      });
      const compactor = new ThreadCompactor(db);
      const assessment = compactor.assessThreadBudget('thread_main', {
        contextWindow,
        baseParts: context.baseBudgetParts,
      });
      expect(context.contextBudget.pinnedFactTokens).toBeGreaterThan(0);
      expect(context.contextBudget.historyMessageTokens).toBeGreaterThan(0);
      expect(status.budget).toMatchObject({
        episodeTokens: context.contextBudget.episodeTokens,
        pinnedFactTokens: context.contextBudget.pinnedFactTokens,
        historyMessageTokens: context.contextBudget.historyMessageTokens,
        attachmentTokens: context.contextBudget.attachmentTokens,
        totalTokens: context.contextBudget.totalTokens,
      });
      expect(assessment.estimatedTokens).toBe(context.contextBudget.totalTokens);
      expect(assessment.breakdown).toMatchObject({
        episodeTokens: context.contextBudget.episodeTokens,
        pinnedFactTokens: context.contextBudget.pinnedFactTokens,
        historyMessageTokens: context.contextBudget.historyMessageTokens,
        totalTokens: context.contextBudget.totalTokens,
      });
      // The read-only baseline estimator matches the prompt baseline parts for the same thread.
      const baseEstimate = estimateThreadBaseBudgetParts(db, dir, 'thread_main', toolSchemasJson);
      expect(baseEstimate).toEqual({
        frozenPrefixTokens: context.baseBudgetParts.frozenPrefixTokens,
        directContractTokens: context.baseBudgetParts.directContractTokens,
        toolSchemaTokens: context.baseBudgetParts.toolSchemaTokens,
      });

      // Pinned facts joining the live ledger can flip status across the high-water mark.
      const withoutPins = buildThreadContextStatus({
        db,
        threadId: 'thread_main',
        contextWindow,
        baseParts: { ...emptyContextBudgetParts(), frozenPrefixTokens: 7_000 },
      });
      expect(withoutPins.level).toBe('normal');
      withImmediateTx(db, () => {
        for (let i = 0; i < 40; i += 1) {
          insertClaim(db, {
            id: `clm_pin_${String(i).padStart(2, '0')}`,
            tier: 'core',
            text: `核心约束 ${String(i).padStart(2, '0')}：${'保留原始引用与来源标注'.repeat(20)}`,
            salience: 0.95 - i / 1000,
            nowIso,
            validAt: nowIso,
            sourceMessageId: 'msg_h1',
          });
        }
      });
      syncPinnedFactsForThread(db, 'thread_main', nowIso);
      const withPins = buildThreadContextStatus({
        db,
        threadId: 'thread_main',
        contextWindow,
        baseParts: { ...emptyContextBudgetParts(), frozenPrefixTokens: 7_000 },
      });
      expect(withPins.pinned_count).toBeGreaterThan(0);
      expect(withPins.budget.pinnedFactTokens).toBeGreaterThan(0);
      expect(withPins.level).toBe('crowded');
      expect(withPins.budget.shouldCompactSoft).toBe(true);
      const pinAssessment = compactor.assessThreadBudget('thread_main', {
        contextWindow,
        baseParts: { ...emptyContextBudgetParts(), frozenPrefixTokens: 7_000 },
      });
      expect(pinAssessment.breakdown.pinnedFactTokens).toBe(withPins.budget.pinnedFactTokens);
      expect(pinAssessment.shouldCompactSoft).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches the prompt ledger exactly when the persisted current user row has text and an attachment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-current-turn-parity-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      mkdirSync(join(dir, 'library'), { recursive: true });
      writeFileSync(
        join(dir, 'library', 'current.png'),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      const nowIso = '2026-12-19T10:00:00.000Z';
      const attachment = {
        library_item_id: 'lib_current_turn',
        title: '当前附图.png',
        mime_type: 'image/png',
        artifact_kind: 'file',
        bytes: 8,
      };
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash,
             storage_path, bytes, tags_json, deleted_at, created_at
           ) VALUES ('lib_current_turn', NULL, '当前附图.png', 'file', 'image/png', 'hash_current',
             'library/current.png', 8, '[]', NULL, ?)`,
        ).run(nowIso);
        insertMessage(db, {
          id: 'msg_hist',
          role: 'ailora',
          text: `历史回复：${'先前的讨论内容。'.repeat(300)}`,
          createdAt: '2026-12-19T09:59:00.000Z',
        });
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_current', 'thread_main', 'user', ?, ?)`,
        ).run(
          JSON.stringify({
            text: '当前用户消息：请结合附件继续分析。',
            attachments: [attachment],
          }),
          nowIso,
        );
      });
      const visionCapabilities = { ...CAPS, vision: true };
      const currentPromptContent = buildUserContentParts(
        db,
        dir,
        '当前用户消息：请结合附件继续分析。',
        [attachment],
        visionCapabilities,
      );
      expect(Array.isArray(currentPromptContent)).toBe(true);
      const steward = new MemorySteward(db);
      const contextWindow = 16_384;
      const context = loadTurnAgentContext(
        db,
        steward,
        dir,
        '继续分析',
        'thread_main',
        currentPromptContent,
        JSON.stringify(['recall_messages']),
        visionCapabilities,
        'msg_current',
        contextWindow,
      );
      expect(context.baseBudgetParts.currentUserTokens).toBeGreaterThan(0);
      expect(context.baseBudgetParts.attachmentTokens).toBeGreaterThan(0);
      const compactor = new ThreadCompactor(db);
      const assessment = compactor.assessThreadBudget('thread_main', {
        contextWindow,
        baseParts: context.baseBudgetParts,
        excludeMessageId: 'msg_current',
      });
      expect(assessment.estimatedTokens).toBe(context.contextBudget.totalTokens);
      expect(assessment.breakdown).toEqual(context.contextBudget);
      expect(assessment.breakdown).toMatchObject({
        currentUserTokens: context.contextBudget.currentUserTokens,
        attachmentTokens: context.contextBudget.attachmentTokens,
        historyMessageTokens: context.contextBudget.historyMessageTokens,
        totalTokens: context.contextBudget.totalTokens,
      });
      // Without the exclusion the same base parts plus the persisted row double-count it.
      const doubleCounted = compactor.assessThreadBudget('thread_main', {
        contextWindow,
        baseParts: context.baseBudgetParts,
      });
      expect(doubleCounted.breakdown.historyMessageTokens).toBeGreaterThan(
        context.contextBudget.historyMessageTokens,
      );
      expect(doubleCounted.breakdown.attachmentTokens).toBeGreaterThan(
        context.contextBudget.attachmentTokens,
      );
      expect(doubleCounted.estimatedTokens).toBeGreaterThan(context.contextBudget.totalTokens);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts history quote lines, context-ref content, and provider tool definitions in the full ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ledger-rich-history-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const refContent = `参考资料：${'段落内容。'.repeat(2000)}`;
      const refs = [
        {
          id: 'ref_history_long',
          kind: 'library' as const,
          title: '参考长文',
          content: refContent,
          library_item_id: 'lib_ref_long',
        },
      ];
      const quoteExcerpt = '早先的答复';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_rich_history', 'thread_main', 'user', ?, '2026-12-19T09:00:00.000Z')`,
        ).run(
          JSON.stringify({
            text: '请参考这段历史消息',
            quote: { role: 'ailora', excerpt: quoteExcerpt },
            refs,
          }),
        );
      });
      const expectedRendered = `${buildContextRefsTextBlock(refs)}\n\n[reply-to Ailora: ${quoteExcerpt}]\n请参考这段历史消息`;
      const expectedHistoryTokens = estimateTextTokens(expectedRendered) + 6;

      const actualTools = toolsForProfile(
        createInteractionAgentTools({
          db,
          threadId: 'thread_main',
          traceId: 'tr_budget_tools',
          dataDir: dir,
          flushEvents: () => undefined,
        } as unknown as InteractionToolsContext),
        'main',
      );
      const toolSchemasJson = JSON.stringify(Object.keys(actualTools));
      const toolDefinitionsText = serializeToolDefinitionsForBudget(actualTools);
      const registryDefinitionsText = serializeMainToolDefinitionsForBudget();
      // Registry definitions include all 20 main tools (10 interaction + 10 workspace/mcp),
      // while createInteractionAgentTools covers the interaction subset.
      for (const name of Object.keys(actualTools)) {
        expect(registryDefinitionsText).toContain(`"${name}"`);
      }
      expect(registryDefinitionsText).toContain('"recall"');
      expect(registryDefinitionsText).toContain(TOOL_REGISTRY.recall!.description);
      expect(registryDefinitionsText).toContain('"message_id"');

      const contextWindow = 16_384;
      const context = loadTurnAgentContext(
        db,
        new MemorySteward(db),
        dir,
        '继续',
        'thread_main',
        '继续',
        toolSchemasJson,
        CAPS,
        'msg_missing',
        contextWindow,
        toolDefinitionsText,
      );
      expect(context.contextBudget.historyMessageTokens).toBe(expectedHistoryTokens);
      expect(context.contextBudget.historyMessageTokens).toBeGreaterThan(
        estimateTextTokens('请参考这段历史消息') + 1000,
      );
      expect(context.modelMessages[0]?.content).toBe(expectedRendered);
      expect(context.baseBudgetParts.toolSchemaTokens).toBeGreaterThan(
        estimateTextTokens(toolSchemasJson) + 500,
      );
      const baseEstimate = estimateThreadBaseBudgetParts(
        db,
        dir,
        'thread_main',
        toolSchemasJson,
        toolDefinitionsText,
      );
      expect(baseEstimate).toEqual({
        frozenPrefixTokens: context.baseBudgetParts.frozenPrefixTokens,
        directContractTokens: context.baseBudgetParts.directContractTokens,
        toolSchemaTokens: context.baseBudgetParts.toolSchemaTokens,
      });
      const assessment = new ThreadCompactor(db).assessThreadBudget('thread_main', {
        contextWindow,
        baseParts: context.baseBudgetParts,
        excludeMessageId: 'msg_missing',
      });
      expect(assessment.estimatedTokens).toBe(context.contextBudget.totalTokens);
      expect(assessment.breakdown).toEqual(context.contextBudget);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compacts below low water or the minimum-recent floor and never stays over hard after one pass', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const contextWindow = 100_000;
      withImmediateTx(db, () => {
        for (let i = 0; i < 10; i += 1) {
          insertMessage(db, {
            id: `msg_low_${i}`,
            role: i % 2 === 0 ? 'user' : 'ailora',
            text: `第 ${i} 轮长记录：${'详细经过与决定'.repeat(1366)}`,
            createdAt: `2026-12-19T09:0${i}:00.000Z`,
          });
        }
      });
      const compactor = new ThreadCompactor(db);
      const before = compactor.assessThreadBudget('thread_main', { contextWindow });
      expect(before.shouldCompactSoft).toBe(true);
      expect(before.shouldCompactHard).toBe(false);
      const res = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_hyst_low',
        contextWindow,
        nowIso: '2026-12-19T10:00:00.000Z',
      });
      expect(res.compacted).toBe(true);
      expect(res.compactedMessageCount).toBeGreaterThanOrEqual(6);
      const after = res.assessmentAfter!;
      expect(after.uncompactedCount).toBeLessThanOrEqual(4);
      expect(after.shouldCompactHard).toBe(false);
      expect(after.estimatedTokens).toBeLessThanOrEqual(after.lowWaterTokens);
    } finally {
      db.close();
    }
  });

  it('compacts a high base plus fewer than ten medium rows toward the minimum-recent floor', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const contextWindow = 100_000;
      withImmediateTx(db, () => {
        for (let i = 0; i < 10; i += 1) {
          insertMessage(db, {
            id: `msg_med_${i}`,
            role: i % 2 === 0 ? 'user' : 'ailora',
            text: `第 ${i} 轮中等记录：${'讨论日常安排与决定'.repeat(320)}`,
            createdAt: `2026-12-19T09:0${i}:00.000Z`,
          });
        }
      });
      const baseParts = {
        ...emptyContextBudgetParts(),
        frozenPrefixTokens: 50_000,
      };
      const compactor = new ThreadCompactor(db);
      const before = compactor.assessThreadBudget('thread_main', {
        contextWindow,
        baseParts,
      });
      expect(before.shouldCompactSoft).toBe(true);
      expect(before.shouldCompactHard).toBe(false);
      const res = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_hyst_med',
        contextWindow,
        baseParts,
        nowIso: '2026-12-19T10:00:00.000Z',
      });
      expect(res.compacted).toBe(true);
      expect(res.compactedMessageCount).toBe(8);
      const after = res.assessmentAfter!;
      expect(after.uncompactedCount).toBe(2);
      expect(after.shouldCompactSoft).toBe(false);
      expect(after.shouldCompactHard).toBe(false);
      expect(after.estimatedTokens).toBeLessThan(before.estimatedTokens);
      expect(after.level).toBe('normal');
    } finally {
      db.close();
    }
  });

  it('advances the nightly REM marker for deterministically skipped dreaming runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-dream-scheduler-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nightIso = '2026-12-19T15:10:00.000Z'; // 23:10 Asia/Shanghai
      const first = await runMemoryDreaming({
        db,
        dataDir: dir,
        mode: 'rem',
        nowIso: nightIso,
        timeZone: 'Asia/Shanghai',
      });
      expect(first.status).toBe('completed');
      const beforeCount = (
        db.prepare("SELECT COUNT(*) AS cnt FROM memory_dream_runs WHERE stage = 'rem'").get() as {
          cnt: number;
        }
      ).cnt;

      const skipped = await runStewardDreamingStage({
        db,
        dataDir: dir,
        nowIso: nightIso,
        userTz: 'Asia/Shanghai',
      });
      expect(skipped.stage).toBe('rem');
      expect(skipped.result?.status).toBe('skipped');
      expect(skipped.remMarkerAdvanced).toBe(true);
      const marker = db
        .prepare("SELECT value FROM system_meta WHERE key = 'last_rem_dream_date'")
        .get() as { value: string } | undefined;
      expect(marker?.value).toBe('2026-12-19');
      const afterSkippedCount = (
        db.prepare("SELECT COUNT(*) AS cnt FROM memory_dream_runs WHERE stage = 'rem'").get() as {
          cnt: number;
        }
      ).cnt;
      expect(afterSkippedCount).toBe(beforeCount + 1);

      // The next hourly cycle in the same local night must not schedule REM again.
      const nextHour = await runStewardDreamingStage({
        db,
        dataDir: dir,
        nowIso: '2026-12-19T16:10:00.000Z', // 00:10 Asia/Shanghai, same dream night key
        userTz: 'Asia/Shanghai',
      });
      expect(nextHour.stage).toBe('light');
      const finalRemCount = (
        db.prepare("SELECT COUNT(*) AS cnt FROM memory_dream_runs WHERE stage = 'rem'").get() as {
          cnt: number;
        }
      ).cnt;
      expect(finalRemCount).toBe(afterSkippedCount);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
