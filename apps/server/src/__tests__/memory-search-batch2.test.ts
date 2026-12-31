import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  buildSearchFtsQuery,
  flushSearchIndex,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { loadTurnAgentContext } from '../interaction/agent-core.js';
import { ModelGateway } from '../llm/index.js';
import {
  IdentityAndMarkdownProjector,
  LAST_ARCHIVAL_DECAY_DATE_META_KEY,
  MemorySteward,
  isNearDuplicateKey,
  localCalendarDateKey,
  normalizeBm25Score,
  runDailyArchivalSalienceDecay,
  runMemoryDreaming,
  runNightlyHousekeeping,
  withStewardJob,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

function createMockGateway(
  db: DatabaseSync,
  dataDir: string,
  responder: (prompt: string) => string,
): { readonly gateway: ModelGateway; readonly callCount: () => number } {
  const vault = new SealedVault(join(dataDir, 'vault.enc'));
  vault.create('batch2-test-master-key-12345');
  let calls = 0;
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
          calls += 1;
          return {
            content: [{ type: 'text', text: responder(JSON.stringify(opts.prompt)) }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          };
        },
      }),
  });
  return { gateway, callCount: () => calls };
}

describe('Batch-2 Tasks 2A & 2B: Chinese memory reliability and FTS5 recall', () => {
  it('2A.1 runs archival salience decay at most once per user local calendar day without invalidating Dreaming cache', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b2-decay-'));
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        db.prepare("UPDATE user_state SET timezone = 'Asia/Shanghai' WHERE id = 1").run();
      });

      const steward = new MemorySteward(db);
      const staleIso = '2026-12-10T00:00:00.000Z';
      const coreClaim = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户在上海从事桌面工具开发',
        sourceQuote: '在上海做桌面工具开发',
        salience: 0.9,
        nowIso: staleIso,
      });
      const archivalClaim = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '用户去年秋天去过京都岚山看枫叶',
        sourceQuote: '去年秋天去过京都岚山看枫叶',
        salience: 0.8,
        nowIso: staleIso,
      });

      // Establish steady-state Dreaming input_hash for both `rem` and `light` after ALIGNMENT.md exists.
      const dreamRemBootstrap = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'rem',
        nowIso: '2026-12-30T15:30:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(dreamRemBootstrap.status).toBe('completed');
      const dreamRemSteady = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'rem',
        nowIso: '2026-12-30T16:00:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(dreamRemSteady.status).toBe('completed');
      const dreamLightInitial = await runMemoryDreaming({
        db,
        dataDir,
        mode: 'light',
        nowIso: '2026-12-30T16:30:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(dreamLightInitial.status).toBe('completed');

      // Hourly housekeeping with decayArchivalSalience: false never decays archival salience.
      const day1MorningMs = Date.parse('2026-12-31T01:00:00.000Z'); // 2026-12-31 09:00 Asia/Shanghai
      const hourlyHk = runNightlyHousekeeping({
        db,
        dataDir,
        nowMs: day1MorningMs,
        timeZone: 'Asia/Shanghai',
        decayArchivalSalience: false,
      });
      expect(hourlyHk.decayedClaims).toBe(0);
      const afterHourly = db
        .prepare('SELECT salience, updated_at FROM claims WHERE id = ?')
        .get(archivalClaim.id) as { salience: number; updated_at: string };
      expect(afterHourly.salience).toBe(0.8);
      expect(afterHourly.updated_at).toBe(staleIso);

      // Daily archival decay via withStewardJob runs once for local day 2026-12-31.
      const localDay1 = localCalendarDateKey('2026-12-31T01:00:00.000Z', 'Asia/Shanghai');
      expect(localDay1).toBe('2026-12-31');
      const decayJob1 = await withStewardJob(
        db,
        {
          jobType: 'archival_salience_decay',
          idempotencyKey: `archival_salience_decay:${localDay1}`,
          nowMs: day1MorningMs,
        },
        () =>
          runDailyArchivalSalienceDecay({
            db,
            nowMs: day1MorningMs,
            timeZone: 'Asia/Shanghai',
          }),
      );
      expect(decayJob1.executed).toBe(true);
      expect(decayJob1.result?.decayedClaims).toBe(1);
      expect(decayJob1.result?.skippedAlreadyRanToday).toBe(false);

      const afterFirstDecay = db
        .prepare('SELECT salience, updated_at FROM claims WHERE id = ?')
        .get(archivalClaim.id) as { salience: number; updated_at: string };
      expect(afterFirstDecay.salience).toBe(0.76);
      // Pure salience decay MUST NOT bump updated_at.
      expect(afterFirstDecay.updated_at).toBe(staleIso);
      const coreRow = db.prepare('SELECT salience FROM claims WHERE id = ?').get(coreClaim.id) as {
        salience: number;
      };
      expect(coreRow.salience).toBe(0.9);

      // Same local calendar day (22:00 Asia/Shanghai): neither direct decay nor default housekeeping decays again.
      const day1EveningMs = Date.parse('2026-12-31T14:00:00.000Z');
      expect(localCalendarDateKey('2026-12-31T14:00:00.000Z', 'Asia/Shanghai')).toBe('2026-12-31');
      const decayRepeat = runDailyArchivalSalienceDecay({
        db,
        nowMs: day1EveningMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(decayRepeat.decayedClaims).toBe(0);
      expect(decayRepeat.skippedAlreadyRanToday).toBe(true);

      const hkSameDay = runNightlyHousekeeping({
        db,
        dataDir,
        nowMs: day1EveningMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(hkSameDay.decayedClaims).toBe(0);

      const afterSameDayRepeats = db
        .prepare('SELECT salience, updated_at FROM claims WHERE id = ?')
        .get(archivalClaim.id) as { salience: number; updated_at: string };
      expect(afterSameDayRepeats.salience).toBe(0.76);
      expect(afterSameDayRepeats.updated_at).toBe(staleIso);

      // Dreaming cache MUST stay valid after pure archival decay (status === 'skipped', zero LLM calls).
      const mock = createMockGateway(db, dataDir, () => '- should not be called');
      const dreamLightAfterDecay = await runMemoryDreaming({
        db,
        dataDir,
        gateway: mock.gateway,
        mode: 'light',
        nowIso: '2026-12-31T15:00:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(dreamLightAfterDecay.status).toBe('skipped');
      const dreamAfterDecay = await runMemoryDreaming({
        db,
        dataDir,
        gateway: mock.gateway,
        mode: 'rem',
        nowIso: '2026-12-31T15:30:00.000Z',
        timeZone: 'Asia/Shanghai',
      });
      expect(dreamAfterDecay.status).toBe('skipped');
      expect(mock.callCount()).toBe(0);

      // Crossing midnight in Asia/Shanghai (2026-12-31T16:30Z = 2027-01-01 00:30 local) allows one new decay.
      const day2EarlyMs = Date.parse('2026-12-31T16:30:00.000Z');
      expect(localCalendarDateKey('2026-12-31T16:30:00.000Z', 'Asia/Shanghai')).toBe('2027-01-01');
      const decayDay2 = runDailyArchivalSalienceDecay({
        db,
        nowMs: day2EarlyMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(decayDay2.decayedClaims).toBe(1);
      expect(decayDay2.skippedAlreadyRanToday).toBe(false);
      expect(decayDay2.localDate).toBe('2027-01-01');

      const afterDay2 = db
        .prepare('SELECT salience, updated_at FROM claims WHERE id = ?')
        .get(archivalClaim.id) as { salience: number; updated_at: string };
      expect(afterDay2.salience).toBe(0.722);
      expect(afterDay2.updated_at).toBe(staleIso);

      const metaMarker = db
        .prepare('SELECT value FROM system_meta WHERE key = ?')
        .get(LAST_ARCHIVAL_DECAY_DATE_META_KEY) as { value: string } | undefined;
      expect(metaMarker?.value).toBe('2027-01-01');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('2A.2 preserves concise Chinese memories in housekeeping and CJK claim extraction while filtering trivial noise', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b2-short-cjk-'));
    try {
      runMigrations(db);
      const mock = createMockGateway(db, dataDir, (prompt) => {
        if (prompt.includes('对花生过敏')) {
          return JSON.stringify([
            {
              topic: 'fact',
              tier: 'core',
              text: '对花生过敏',
              source_quote: '对花生过敏',
            },
          ]);
        }
        if (prompt.includes('住深圳') && prompt.includes('不吃香菜')) {
          return JSON.stringify([
            {
              turn_index: 0,
              topic: 'fact',
              tier: 'archival',
              text: '住深圳',
              source_quote: '住深圳',
            },
            {
              turn_index: 1,
              topic: 'preference',
              tier: 'archival',
              text: '不吃香菜',
              source_quote: '不吃香菜',
            },
          ]);
        }
        return '[]';
      });

      const steward = new MemorySteward(db, mock.gateway, {
        extractionBatchSize: 3,
        extractionIdleDebounceMs: 60_000,
      });

      // Single-turn extraction preserves 5-char Chinese fact "对花生过敏"
      const peanutRes = await steward.processTurnAsync({
        traceId: 'tr_peanut',
        threadId: 'thread_main',
        messageId: 'msg_peanut',
        userText: '对花生过敏',
      });
      expect(peanutRes.extractedClaims).toHaveLength(1);
      expect(peanutRes.extractedClaims[0]?.text).toBe('对花生过敏');

      // Batched extraction preserves 3-char "住深圳" and 4-char "不吃香菜"
      steward.enqueueTurnForExtraction({
        traceId: 'tr_sz',
        threadId: 'thread_main',
        messageId: 'msg_sz',
        userText: '住深圳',
      });
      steward.enqueueTurnForExtraction({
        traceId: 'tr_coriander',
        threadId: 'thread_main',
        messageId: 'msg_coriander',
        userText: '不吃香菜',
      });
      expect(steward.getPendingExtractionCount('thread_main')).toBe(2);
      const batchRes = await steward.flushPendingExtractions('thread_main');
      expect(batchRes.extractedClaims.map((c) => c.text)).toEqual(['住深圳', '不吃香菜']);

      // Trivial 1-2 char CJK acknowledgments and short Latin noise are still skipped pre-LLM
      const callsBeforeNoise = mock.callCount();
      for (const noisy of ['好的', '嗯', 'ok', 'thanks', '   ', '/stop']) {
        const res = await steward.processTurnAsync({
          traceId: `tr_noise_${noisy}`,
          threadId: 'thread_main',
          messageId: `msg_noise_${noisy}`,
          userText: noisy,
        });
        expect(res.extractedClaims).toEqual([]);
      }
      expect(mock.callCount()).toBe(callsBeforeNoise);

      // User / MEMORY.md short claim MUST NEVER be deleted by housekeeping even if ultra-short
      const userWritten = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '猫',
        sourceQuote: '猫',
        sourceUri: 'identity_docs/MEMORY.md',
        actor: 'user',
      });
      // Steward-authored trivial noise IS still pruned cleanly
      const stewardNoiseLatin = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: 'ok',
        sourceQuote: 'ok',
        actor: 'steward',
      });
      const stewardNoiseSingleCjk = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '嗯',
        sourceQuote: '嗯',
        actor: 'steward',
      });

      const hk = runNightlyHousekeeping({ db, dataDir });
      expect(hk.prunedNoiseClaims).toBe(2);

      const activeTexts = (
        db.prepare("SELECT text FROM claims WHERE status = 'active'").all() as Array<{
          text: string;
        }>
      ).map((r) => r.text);
      expect(activeTexts).toContain('对花生过敏');
      expect(activeTexts).toContain('住深圳');
      expect(activeTexts).toContain('不吃香菜');
      expect(activeTexts).toContain(userWritten.text);

      const prunedStatuses = db
        .prepare('SELECT id, status FROM claims WHERE id IN (?, ?)')
        .all(stewardNoiseLatin.id, stewardNoiseSingleCjk.id) as Array<{
        id: string;
        status: string;
      }>;
      expect(prunedStatuses.every((row) => row.status === 'superseded')).toBe(true);
      steward.dispose();
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('2A.3 refreshes last_accessed_at on recallClaims hits and tolerates read-only DBs cleanly', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const oldIso = '2026-12-01T00:00:00.000Z';
      const freshIso = '2026-12-30T12:00:00.000Z';

      const archival = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '对花生过敏，外出就餐要避开坚果',
        sourceQuote: '对花生过敏',
        salience: 0.7,
        nowIso: oldIso,
      });
      const unrelated = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '每周五去游泳馆训练一小时',
        sourceQuote: '每周五去游泳馆训练',
        salience: 0.7,
        nowIso: oldIso,
      });

      const hits = steward.recallClaims({
        query: '花生过敏',
        allowFallback: false,
        nowIso: freshIso,
      });
      expect(hits.map((h) => h.claim.id)).toEqual([archival.id]);
      expect(hits[0]?.claim.last_accessed_at).toBe(freshIso);

      const archivalAfter = db
        .prepare('SELECT last_accessed_at, updated_at FROM claims WHERE id = ?')
        .get(archival.id) as { last_accessed_at: string; updated_at: string };
      expect(archivalAfter.last_accessed_at).toBe(freshIso);
      // Refreshing last_accessed_at does not mutate updated_at.
      expect(archivalAfter.updated_at).toBe(oldIso);

      const unrelatedAfter = db
        .prepare('SELECT last_accessed_at FROM claims WHERE id = ?')
        .get(unrelated.id) as { last_accessed_at: string };
      expect(unrelatedAfter.last_accessed_at).toBe(oldIso);

      // Frequently recalled archival claim is no longer stale when daily decay runs next day.
      const decay = runDailyArchivalSalienceDecay({
        db,
        nowMs: Date.parse('2026-12-31T02:00:00.000Z'),
        timeZone: 'UTC',
      });
      expect(decay.decayedClaims).toBe(1);
      const saliences = db
        .prepare('SELECT id, salience FROM claims WHERE id IN (?, ?)')
        .all(archival.id, unrelated.id) as Array<{ id: string; salience: number }>;
      expect(saliences.find((r) => r.id === archival.id)?.salience).toBe(0.7);
      expect(saliences.find((r) => r.id === unrelated.id)?.salience).toBe(0.665);

      // Read-only DB proxy rejecting UPDATE must not break recallClaims.
      flushSearchIndex(db);
      const readonlyProxy = new Proxy(db, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (/^\s*UPDATE\s+claims\b/i.test(sql)) {
                return {
                  run: () => {
                    throw new Error('attempt to write a readonly database');
                  },
                };
              }
              return target.prepare(sql);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }) as DatabaseSync;

      const readonlyHits = new MemorySteward(readonlyProxy).recallClaims({
        query: '花生过敏',
        allowFallback: false,
        nowIso: '2026-12-31T15:00:00.000Z',
      });
      expect(readonlyHits.map((h) => h.claim.id)).toEqual([archival.id]);
    } finally {
      db.close();
    }
  });

  it('2A.4 fixes inverted isNearDuplicateKey comparison so richer memories (>4 extra chars) survive while <=4-char duplicates merge', () => {
    // Minor <=4-char prefix/suffix remains a near-duplicate.
    expect(
      isNearDuplicateKey(
        'fact:用户非常喜欢在清晨喝一杯手冲美式咖啡',
        'fact:喜欢在清晨喝一杯手冲美式咖啡',
      ),
    ).toBe(true);
    expect(
      isNearDuplicateKey(
        'fact:用户喜欢每周六去城东的独立书店看书',
        'fact:用户喜欢每周六去城东的独立书店看书的习惯',
      ),
    ).toBe(true);

    // Substantial additional detail (>4 extra chars) MUST NOT be classified as a duplicate.
    expect(
      isNearDuplicateKey(
        'fact:用户喜欢每周六去城东的独立书店看书',
        'fact:用户喜欢每周六去城东的独立书店看书并且顺路买浅烘耶加雪菲咖啡豆',
      ),
    ).toBe(false);

    // Different topics or distinct numeric identifiers never match as near-duplicates.
    expect(
      isNearDuplicateKey(
        'fact:用户喜欢每周六去城东的独立书店看书',
        'rule:用户喜欢每周六去城东的独立书店看书',
      ),
    ).toBe(false);
    expect(isNearDuplicateKey('fact:persistentfact#1', 'fact:persistentfact#10')).toBe(false);

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b2-dedupe-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);

      const base = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户喜欢在清晨喝一杯手冲美式咖啡',
        sourceQuote: '清晨喝一杯手冲美式咖啡',
        salience: 0.9,
      });
      const richExtension = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户喜欢在清晨喝一杯手冲美式咖啡，并且偏好水洗浅烘埃塞俄比亚豆',
        sourceQuote: '清晨喝一杯手冲美式咖啡，偏好水洗浅烘埃塞俄比亚豆',
        salience: 0.7,
      });
      const minorDuplicate = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '喜欢在清晨喝一杯手冲美式咖啡！',
        sourceQuote: '喜欢在清晨喝一杯手冲美式咖啡',
        salience: 0.5,
      });

      const hk = runNightlyHousekeeping({ db, dataDir });
      expect(hk.deduplicatedClaims).toBe(1);

      const rows = db
        .prepare('SELECT id, status FROM claims WHERE id IN (?, ?, ?)')
        .all(base.id, richExtension.id, minorDuplicate.id) as Array<{
        id: string;
        status: string;
      }>;
      expect(rows.find((r) => r.id === base.id)?.status).toBe('active');
      expect(rows.find((r) => r.id === richExtension.id)?.status).toBe('active');
      expect(rows.find((r) => r.id === minorDuplicate.id)?.status).toBe('superseded');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('2A.5 syncs MEMORY.md deletions to superseded core claims while keeping undo snapshot and clean restore', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);

      const keptFact = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户住在上海徐汇区',
        sourceQuote: '我住在上海徐汇区',
        nowIso: '2026-12-20T08:00:00.000Z',
      });
      const deletedFact = steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '对花生过敏',
        sourceQuote: '我对花生过敏',
        nowIso: '2026-12-20T08:01:00.000Z',
      });
      // Preference lives in USER.md (not MEMORY.md) per ADR-0116 C7 and must not be superseded
      // when editing MEMORY.md.
      const userDocPreference = steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '喜欢素笺纸墨与柔和动画',
        sourceQuote: '喜欢素笺纸墨与柔和动画',
        nowIso: '2026-12-20T08:02:00.000Z',
      });

      projector.syncIdentityDocs({}, '2026-12-20T08:05:00.000Z');
      const memBefore = projector
        .getIdentityDocs()
        .find((d) => d.doc_key === 'MEMORY.md')!.content_md;
      expect(memBefore).toContain('用户住在上海徐汇区');
      expect(memBefore).toContain('对花生过敏');
      expect(memBefore).not.toContain('喜欢素笺纸墨与柔和动画');

      // Remove "对花生过敏" from MEMORY.md
      const editedMd = memBefore
        .split(/\r?\n/)
        .filter((line) => !line.includes('对花生过敏'))
        .join('\n');
      const editRes = projector.reconcileUserEdit(
        'MEMORY.md',
        editedMd,
        '2026-12-21T09:00:00.000Z',
      );
      expect(editRes.supersededClaims).toBe(1);
      expect(editRes.undo_available).toBe(true);
      expect(projector.getIdentityDocHistory('MEMORY.md').length).toBeGreaterThanOrEqual(1);

      const deletedRow = db
        .prepare('SELECT status, invalid_at FROM claims WHERE id = ?')
        .get(deletedFact.id) as { status: string; invalid_at: string | null };
      expect(deletedRow.status).toBe('superseded');
      expect(deletedRow.invalid_at).toBe('2026-12-21T09:00:00.000Z');

      const keptRow = db.prepare('SELECT status FROM claims WHERE id = ?').get(keptFact.id) as {
        status: string;
      };
      expect(keptRow.status).toBe('active');

      const userPrefRow = db
        .prepare('SELECT status FROM claims WHERE id = ?')
        .get(userDocPreference.id) as { status: string };
      expect(userPrefRow.status).toBe('active');

      // Deleted core claim must no longer be recalled via FTS.
      expect(steward.recallClaims({ query: '花生过敏', allowFallback: false })).toEqual([]);

      // Subsequent steward sync must not resurrect the deleted claim into MEMORY.md.
      projector.syncIdentityDocs({}, '2026-12-21T09:05:00.000Z');
      const memAfterSync = projector
        .getIdentityDocs()
        .find((d) => d.doc_key === 'MEMORY.md')!.content_md;
      expect(memAfterSync).not.toContain('对花生过敏');

      // One-click undo restores MEMORY.md and re-activates the original core claim cleanly.
      const undoRes = projector.undoLastIdentityDocEdit('MEMORY.md', '2026-12-21T09:10:00.000Z');
      expect(undoRes.ok).toBe(true);
      expect(undoRes.doc?.content_md).toContain('对花生过敏');

      const restoredRow = db
        .prepare('SELECT status, invalid_at FROM claims WHERE id = ?')
        .get(deletedFact.id) as { status: string; invalid_at: string | null };
      expect(restoredRow.status).toBe('active');
      expect(restoredRow.invalid_at).toBeNull();

      // Restored claim is recallable via FTS again without creating duplicate rows.
      const activeMatching = db
        .prepare("SELECT id FROM claims WHERE status = 'active' AND text = '对花生过敏'")
        .all() as Array<{ id: string }>;
      expect(activeMatching.map((r) => r.id)).toEqual([deletedFact.id]);
      expect(
        steward.recallClaims({ query: '花生过敏', allowFallback: false }).map((r) => r.claim.id),
      ).toEqual([deletedFact.id]);
    } finally {
      db.close();
    }
  });

  it('2B.1 segments long Chinese natural sentences for FTS5 recall while preserving ADR-0077 short-keyword exact search', () => {
    // ADR-0077 short keywords MUST preserve exact contiguous bigram phrase matching.
    expect(buildSearchFtsQuery('京都三日')).toBe('({body_text} : "京都 都三 三日")');
    expect(buildSearchFtsQuery('京都旅行手册')).toBe('({body_text} : "京都 都旅 旅行 行手 手册")');
    expect(buildSearchFtsQuery('京')).toBe('({unigrams} : "京")');
    expect(buildSearchFtsQuery('京都 abc')).toBe('({body_text} : "京都") OR ({body_text} : "abc")');

    // Long spaceless natural Chinese sentence segments into meaningful word OR clauses without
    // single-char function words ("我", "说", "对").
    const sentenceQuery = buildSearchFtsQuery('我上次说我对什么过敏来着');
    expect(sentenceQuery).toBeTruthy();
    expect(sentenceQuery).toContain('({body_text} : "过敏")');
    expect(sentenceQuery).not.toContain('{unigrams} : "我"');
    expect(sentenceQuery).not.toContain('{unigrams} : "对"');
    expect(sentenceQuery).not.toContain('{unigrams} : "说"');

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-b2-fts-'));
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);

      const peanut = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '对花生过敏',
        sourceQuote: '对花生过敏',
        salience: 0.7,
      });
      const coriander = steward.upsertClaim({
        topic: 'preference',
        tier: 'archival',
        text: '不吃香菜',
        sourceQuote: '不吃香菜',
        salience: 0.7,
      });
      const tsProject = steward.upsertClaim({
        topic: 'project',
        tier: 'archival',
        text: '正在推进 TypeScript2026 架构迁移项目',
        sourceQuote: '推进 TypeScript2026 架构迁移项目',
        salience: 0.7,
      });
      const kyotoExact = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '计划春天去京都三日游',
        sourceQuote: '计划春天去京都三日游',
        salience: 0.7,
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '京都和三日是两条分开的笔记',
        sourceQuote: '两条分开的笔记',
        salience: 0.7,
      });

      // Exact short keyword search still distinguishes contiguous "京都三日" from split text.
      const exactHits = steward.recallClaims({ query: '京都三日', allowFallback: false });
      expect(exactHits.map((r) => r.claim.id)).toEqual([kyotoExact.id]);

      // Natural Chinese full sentences recall archival memories with allowFallback: false!
      const allergyHits = steward.recallClaims({
        query: '我上次说我对什么过敏来着',
        allowFallback: false,
      });
      expect(allergyHits.map((r) => r.claim.id)).toContain(peanut.id);

      const corianderHits = steward.recallClaims({
        query: '我平时不吃什么来着',
        allowFallback: false,
      });
      expect(corianderHits.map((r) => r.claim.id)).toContain(coriander.id);

      const mixedHits = steward.recallClaims({
        query: '我上次提到的那个TypeScript2026项目进展怎么样了',
        allowFallback: false,
      });
      expect(mixedHits.map((r) => r.claim.id)).toContain(tsProject.id);

      // End-to-end loadTurnAgentContext integration recalls archival facts for both long and
      // concise conversational Chinese turns.
      projector.syncIdentityDocs({});
      const longTurnCtx = loadTurnAgentContext(
        db,
        steward,
        dataDir,
        '我上次说我对什么过敏来着',
        'thread_main',
        '我上次说我对什么过敏来着',
        '[]',
      );
      expect(longTurnCtx.recalledClaimIds).toContain(peanut.id);
      expect(longTurnCtx.promptParts.dynamicSuffix).toContain('对花生过敏');

      const shortTurnCtx = loadTurnAgentContext(
        db,
        steward,
        dataDir,
        '我对什么过敏？',
        'thread_main',
        '我对什么过敏？',
        '[]',
      );
      expect(shortTurnCtx.recalledClaimIds).toContain(peanut.id);
      expect(shortTurnCtx.promptParts.dynamicSuffix).toContain('对花生过敏');
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('2B.2 uses smooth monotonic non-saturating BM25 normalization with <=0 clamping', () => {
    // Non-positive and non-finite inputs clamp cleanly to 0.
    expect(normalizeBm25Score(-10)).toBe(0);
    expect(normalizeBm25Score(-0.001)).toBe(0);
    expect(normalizeBm25Score(0)).toBe(0);
    expect(normalizeBm25Score(Number.NaN)).toBe(0);
    expect(normalizeBm25Score(Number.NEGATIVE_INFINITY)).toBe(0);

    // Strictly monotonic across typical BM25 range and does not saturate near 1.0 in [5, 15].
    const samples = [0.5, 1, 2, 5, 10, 15, 30];
    const normalized = samples.map((score) => normalizeBm25Score(score));
    for (let i = 1; i < normalized.length; i += 1) {
      expect(normalized[i]!).toBeGreaterThan(normalized[i - 1]!);
      expect(normalized[i]!).toBeLessThan(1);
    }
    const at5 = normalizeBm25Score(5);
    const at15 = normalizeBm25Score(15);
    expect(at5).toBeLessThan(0.7);
    expect(at15).toBeLessThan(0.9);
    expect(at15 - at5).toBeGreaterThan(0.15);

    // Real SQLite FTS5 corpus: multi-term high-relevance claim clearly outranks single-term hit.
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const steward = new MemorySteward(db);

      const highRelevance = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '对花生严重过敏，外出聚餐必须避开花生油和坚果',
        sourceQuote: '对花生严重过敏',
        salience: 0.6,
      });
      const lowRelevance = steward.upsertClaim({
        topic: 'fact',
        tier: 'archival',
        text: '最近收集了一篇关于春季花粉季节护理的长篇科普文章供参考',
        sourceQuote: '春季花粉季节护理',
        salience: 0.6,
      });
      // Seed realistic background corpus so IDF produces typical BM25 magnitudes (5-15).
      for (let i = 0; i < 40; i += 1) {
        steward.upsertClaim({
          topic: 'fact',
          tier: 'archival',
          text: `常规工作归档记录编号 ${i}：整理周报、日程安排与读书摘要`,
          sourceQuote: `常规工作归档记录 ${i}`,
          salience: 0.5,
        });
      }
      // Also seed a partial match that only hits "花生" (not "过敏").
      const partialRelevance = steward.upsertClaim({
        topic: 'preference',
        tier: 'archival',
        text: '周末在超市买了原味花生酱用来抹早餐吐司',
        sourceQuote: '买了原味花生酱',
        salience: 0.6,
      });

      const recalled = steward.recallClaims({
        query: '花生 过敏',
        allowFallback: false,
      });
      expect(recalled.length).toBeGreaterThanOrEqual(2);
      expect(recalled[0]?.claim.id).toBe(highRelevance.id);
      const topScore = recalled[0]!.score;
      const partialEntry = recalled.find((r) => r.claim.id === partialRelevance.id);
      expect(partialEntry).toBeDefined();
      // Meaningful discrimination gap (not collapsed to ~0.005 like sigmoid saturation).
      expect(topScore - partialEntry!.score).toBeGreaterThan(0.08);
      expect(recalled.some((r) => r.claim.id === lowRelevance.id)).toBe(false);
    } finally {
      db.close();
    }
  });
});
