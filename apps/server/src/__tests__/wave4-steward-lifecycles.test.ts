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
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  AuthAndPairingService,
  DualModeTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  AttentionTriageEngine,
  EvolutionSteward,
  HandoffStore,
  IdentityAndMarkdownProjector,
  MemorySteward,
  SkillSteward,
  createTrashExpiryReminders,
  getEntropyMetrics,
  runMemoryDreaming,
  runNightlyHousekeeping,
  updateProactivePreference,
  withStewardJob,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  discoverSkillCatalog,
  readSkillFullText,
  saveCustomSkillPlaybook,
} from '../worker/index.js';

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-wave4-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('wave4-test-master-key');
  vault.setSecret('cred://openai', 'sk-wave4-test');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'chat-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'mini-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.1,
          outputCostPer1M: 0.2,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '- 相处时先听再说' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 6, text: 6, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => {
          throw new Error('unused');
        },
      }),
  });

  const auth = new AuthAndPairingService(db);
  const invite = auth.createPairingInvite();
  const redeemed = auth.redeemPairingInvite({
    inviteId: invite.invite_id,
    oneTimeSecret: invite.one_time_secret,
    deviceName: 'Wave 4 Test',
    platform: 'web',
    clientIp: '127.0.0.1',
  });

  const wsHub = new RealtimeWsHub(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  projector.syncIdentityDocs();
  const triage = new AttentionTriageEngine(db, { dataDir: dir });
  const router = new DualModeTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    dataDir: dir,
    projector,
  });
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector,
    triage,
    gateway,
    dataDir: dir,
  });
  const headers = {
    authorization: `Bearer ${redeemed.deviceToken}`,
    'content-type': 'application/json',
  };
  return {
    dir,
    db,
    vault,
    gateway,
    steward,
    projector,
    triage,
    app,
    headers,
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Wave 4 — Attention Gate, Handoff, Memory v2, Skills, Hygiene, Evolution & Day-0', () => {
  it('suppresses the 4th proactive interruption, dedupes, applies feedback debt, quiet hours and preference overrides', () => {
    const h = createHarness();
    try {
      withImmediateTx(h.db, () => {
        h.db.prepare('UPDATE user_state SET interruption_budget_daily = 3 WHERE id = 1').run();
      });
      const gate = new AttentionGate(h.db, { dataDir: h.dir });
      const now = '2026-12-14T10:00:00.000Z';
      const surfaces: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const row = gate.evaluateAndEnqueue({
          kind: 'run_alert',
          refId: `run_${i}`,
          title: `进展 ${i}`,
          urgency: 0.8,
          actionability: 0.8,
          dedupeKey: `run:${i}`,
          nowIso: now,
        });
        surfaces.push(row.surface_target);
      }
      expect(surfaces).toEqual(['capsule', 'capsule', 'capsule', 'digest']);
      const fourth = h.db.prepare("SELECT * FROM attention_queue WHERE ref_id = 'run_3'").get() as {
        suppressed_reason: string;
      };
      expect(fourth.suppressed_reason).toBe('daily_budget_exhausted');
      const state = h.db.prepare('SELECT interrupts_today FROM user_state WHERE id = 1').get() as {
        interrupts_today: number;
      };
      expect(state.interrupts_today).toBe(3);

      // Dedupe returns the same row without consuming extra budget.
      const dup = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_0',
        title: '进展 0 重复',
        urgency: 0.8,
        actionability: 0.8,
        dedupeKey: 'run:0',
        nowIso: now,
      });
      expect(dup.title).toBe('进展 0');
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'attention.deduplicated'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);

      // Cooldown suppression reuses the live recent row and audits the decision.
      const cool1 = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'cool_1',
        title: '冷却测试 1',
        urgency: 0.7,
        actionability: 0.7,
        dedupeKey: 'cooldown:audit',
        nowIso: now,
      });
      withImmediateTx(h.db, () => {
        h.db
          .prepare('UPDATE attention_queue SET resolved_at = ? WHERE id = ?')
          .run('2026-12-14T10:02:00.000Z', cool1.id);
      });
      const cool2 = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'cool_2',
        title: '冷却测试 2',
        urgency: 0.7,
        actionability: 0.7,
        dedupeKey: 'cooldown:audit',
        cooldownHours: 1,
        nowIso: '2026-12-14T10:05:00.000Z',
      });
      expect(cool2.id).not.toBe(cool1.id);
      expect(cool2.surface_target).toBe('archive');
      expect(cool2.suppressed_reason).toBe('cooldown');
      expect(cool2.resolved_at).toBe('2026-12-14T10:05:00.000Z');
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'attention.cooldown_suppressed'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);

      // Explicit user-requested reminder bypasses budget/quiet/proactive preferences.
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            'INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES (\'ui_prefs_v1\', \'{"quiet_hours_enabled":true,"quiet_hours_start":"09:00","quiet_hours_end":"11:00"}\', ?)',
          )
          .run(now);
      });
      const explicit = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'reminder_1',
        title: '吃药提醒',
        urgency: 0.5,
        actionability: 0.5,
        userRequested: true,
        nowIso: now,
      });
      expect(explicit.surface_target).toBe('capsule');

      // Quiet hours archive non-urgent non-explicit items.
      withImmediateTx(h.db, () => {
        h.db.prepare('UPDATE user_state SET interrupts_today = 0 WHERE id = 1').run();
      });
      const quiet = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'quiet_1',
        title: '普通摘要',
        urgency: 0.5,
        actionability: 0.7,
        nowIso: now,
      });
      expect(quiet.surface_target).toBe('archive');
      expect(quiet.suppressed_reason).toBe('quiet_hours');

      // Feedback debt rises on ignored items.
      const before = gate.recordFeedback(explicit.id, 'ignored', now);
      expect(before.feedback).toBe('ignored');
      const weights = JSON.parse(
        (
          h.db
            .prepare("SELECT value FROM system_meta WHERE key = 'attention_feedback_v1'")
            .get() as { value: string }
        ).value,
      ) as { debt: number; ignored: number };
      expect(weights.debt).toBe(2);
      expect(weights.ignored).toBe(1);

      // Chat-editable preference file overrides daily budget (1 per day).
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            'UPDATE system_meta SET value = \'{"quiet_hours_enabled":false,"proactive_reminders_enabled":true}\' WHERE key = \'ui_prefs_v1\'',
          )
          .run();
        h.db
          .prepare(
            'UPDATE user_state SET interruption_budget_daily = 12, interrupts_today = 0 WHERE id = 1',
          )
          .run();
      });
      updateProactivePreference({
        db: h.db,
        dataDir: h.dir,
        key: '每日上限',
        value: '每日最多 1 条',
        nowIso: '2026-12-14T11:00:00.000Z',
      });
      const p1 = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'pref_1',
        title: '偏好 1',
        urgency: 0.8,
        actionability: 0.8,
        nowIso: '2026-12-14T11:01:00.000Z',
      });
      const p2 = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'pref_2',
        title: '偏好 2',
        urgency: 0.8,
        actionability: 0.8,
        nowIso: '2026-12-14T11:02:00.000Z',
      });
      expect(p1.surface_target).toBe('capsule');
      expect(p2.surface_target).toBe('digest');

      // Expired items are resolved and never surface late.
      const expired = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'exp_1',
        title: '过期',
        urgency: 0.8,
        actionability: 0.8,
        expiresAt: '2026-12-14T11:00:00.000Z',
        nowIso: '2026-12-14T11:03:00.000Z',
      });
      expect(expired.surface_target).toBe('archive');
      expect(expired.suppressed_reason).toBe('expired');
      // Expiry is checked before explicit/approval exemptions: expired cards must never surface.
      const expiredExplicit = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'exp_explicit',
        title: '过期提醒',
        urgency: 0.9,
        actionability: 0.9,
        userRequested: true,
        expiresAt: '2026-12-14T11:00:00.000Z',
        nowIso: '2026-12-14T11:03:00.000Z',
      });
      expect(expiredExplicit.surface_target).toBe('archive');
      expect(expiredExplicit.suppressed_reason).toBe('expired');
      const expiredApproval = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'exp_approval',
        title: '过期确认',
        urgency: 0.95,
        actionability: 0.95,
        requiresExplicitApproval: true,
        expiresAt: '2026-12-14T11:00:00.000Z',
        nowIso: '2026-12-14T11:03:00.000Z',
      });
      expect(expiredApproval.surface_target).toBe('archive');
      expect(expiredApproval.suppressed_reason).toBe('expired');

      // Read-side capsule/digest queries also hide expired rows before the maintenance sweep.
      const expiringCapsule = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'exp_capsule',
        title: '即将过期通知',
        urgency: 0.9,
        actionability: 0.9,
        userRequested: true,
        expiresAt: '2026-12-14T11:10:00.000Z',
        nowIso: '2026-12-14T11:03:00.000Z',
      });
      expect(expiringCapsule.surface_target).toBe('capsule');
      expect(
        gate
          .getCapsuleItems(20, '2026-12-14T11:11:00.000Z')
          .some((item) => item.id === expiringCapsule.id),
      ).toBe(false);
      const expiringDigest = gate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'exp_digest',
        title: '即将过期摘要',
        urgency: 0.5,
        actionability: 0.5,
        expiresAt: '2026-12-14T11:10:00.000Z',
        nowIso: '2026-12-14T11:03:00.000Z',
      });
      expect(expiringDigest.surface_target).toBe('digest');
      expect(
        gate
          .getDigestItems(50, '2026-12-14T11:11:00.000Z')
          .some((item) => item.id === expiringDigest.id),
      ).toBe(false);
      expect(expiredApproval.suppressed_reason).toBe('expired');
    } finally {
      h.cleanup();
    }
  });

  it('records durable Handoffs with one-shot delivery, duplicate suppression and freshness decay', () => {
    const h = createHarness();
    try {
      const handoffs = new HandoffStore(h.db);
      const gate = new AttentionGate(h.db, { dataDir: h.dir });
      const now = '2026-12-14T12:00:00.000Z';
      const runStore = new RunStore(h.db);
      const run = runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'wave4:handoff:1',
          trace_id: 'tr_w4_h1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '整理报告',
          intent: '整理报告',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.5,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        now,
      ).run;

      const created = handoffs.createForRun({
        runId: run.id,
        threadId: 'thread_main',
        goal: '整理报告',
        status: 'completed',
        summaryMd: '报告已经整理好了。',
        nowIso: now,
      });
      expect(created.created).toBe(true);
      const first = handoffs.decideDelivery(created.envelope, {
        isRoutine: false,
        gate,
        nowIso: now,
      });
      expect(first.deliverToChat).toBe(true);
      handoffs.markDelivered(first.envelope.id, now);
      const second = handoffs.decideDelivery(handoffs.getById(first.envelope.id)!, {
        isRoutine: false,
        gate,
        nowIso: now,
      });
      expect(second.deliverToChat).toBe(false);
      expect(second.reason).toBe('already_decided');

      // Routine duplicate content is marked nothing_to_do.
      const run2 = runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'wave4:handoff:2',
          trace_id: 'tr_w4_h2',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '例行检查',
          intent: '例行检查',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.5,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        now,
      ).run;
      const dup = handoffs.createForRun({
        runId: run2.id,
        threadId: 'thread_main',
        goal: '例行检查',
        status: 'completed',
        summaryMd: '报告已经整理好了。',
        nowIso: now,
      });
      const dupDecision = handoffs.decideDelivery(dup.envelope, {
        isRoutine: true,
        gate,
        nowIso: now,
      });
      expect(dupDecision.deliverToChat).toBe(false);
      expect(dupDecision.decision).toBe('nothing_to_do');

      // Stale handoff expires instead of delivering old news.
      const staleRun = runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'wave4:handoff:3',
          trace_id: 'tr_w4_h3',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '旧闻',
          intent: '旧闻',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.5,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        now,
      ).run;
      const stale = handoffs.createForRun({
        runId: staleRun.id,
        threadId: 'thread_main',
        goal: '旧闻',
        status: 'completed',
        summaryMd: '新的内容不会重复。',
        validForMs: 1000,
        nowIso: now,
      });
      const staleDecision = handoffs.decideDelivery(stale.envelope, {
        isRoutine: true,
        gate,
        nowIso: '2026-12-14T12:10:00.000Z',
      });
      expect(staleDecision.deliverToChat).toBe(false);
      expect(staleDecision.deliveryStatus).toBe('expired');
    } finally {
      h.cleanup();
    }
  });

  it('projects USER.md as clean second-person prose without topic tags or source comments', () => {
    const h = createHarness();
    try {
      h.steward.upsertClaim({
        topic: 'preference',
        tier: 'archival',
        text: '用户希望由Ailora决定三个相互独立的轻快短篇选题，文章只给用户自己看。',
        sourceQuote: '你定三个短篇选题，文章只给我自己看',
        sourceUri: 'messages/msg_pref_1',
        salience: 0.8,
      });
      h.steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: '林墨：一起做木工的朋友，住在杭州',
        sourceQuote: '林墨是我做木工的朋友',
        sourceUri: 'messages/msg_person_1',
        salience: 0.7,
      });
      const docs = h.projector.syncThreeIdentityDocs();
      const user = docs.find((d) => d.doc_key === 'USER.md')!;
      expect(user.content_md).toContain(
        '- 你希望由Ailora决定三个相互独立的轻快短篇选题，文章只给你自己看。',
      );
      expect(user.content_md).not.toContain('[preference]');
      expect(user.content_md).not.toContain('<!--');
      expect(user.content_md).not.toContain('clm_');
      expect(user.content_md).not.toContain('用户');
      const prefStart = user.content_md.indexOf('## 偏好与相处习惯');
      const relStart = user.content_md.indexOf('## 重要的人与关系');
      expect(prefStart).toBeGreaterThan(-1);
      expect(relStart).toBeGreaterThan(prefStart);
      expect(user.content_md.slice(prefStart, relStart)).not.toContain('林墨');
      expect(user.content_md.slice(relStart)).toContain('- 林墨：一起做木工的朋友，住在杭州。');

      // Legacy steward rows are cleaned on read for display/prompt safety.
      h.db
        .prepare(
          "UPDATE identity_docs SET content_md = ?, last_edited_by = 'user' WHERE doc_key = 'USER.md'",
        )
        .run('# 关于你\n\n- [preference] 用户喜欢安静。 <!-- inferred; source:clm_legacy -->\n');
      const read = h.projector.getIdentityDocs().find((d) => d.doc_key === 'USER.md')!;
      expect(read.content_md).toContain('- 你喜欢安静。');
      expect(read.content_md).not.toContain('[preference]');
      expect(read.content_md).not.toContain('<!--');
    } finally {
      h.cleanup();
    }
  });

  it('supports four standing docs, USER.md user edits with undo, daily notes, CJK relation pages and versioned ALIGNMENT.md', async () => {
    const h = createHarness();
    try {
      const docs = h.projector.getIdentityDocs();
      expect(docs.map((d) => d.doc_key)).toEqual([
        'IDENTITY.md',
        'SOUL.md',
        'USER.md',
        'MEMORY.md',
      ]);
      const userBefore = docs.find((d) => d.doc_key === 'USER.md')!;
      expect(userBefore.content_md).toContain('# 关于你');

      const edited = h.projector.reconcileUserEdit(
        'USER.md',
        '# 关于你\n\n- 喜欢清晨写代码，夜里听雨。\n',
        '2026-12-14T09:00:00.000Z',
      );
      expect(edited.undo_available).toBe(true);
      expect(edited.diff_md).toContain('```diff');
      expect(h.projector.getIdentityDocHistory('USER.md').length).toBeGreaterThanOrEqual(1);
      const undone = h.projector.undoLastIdentityDocEdit('USER.md', '2026-12-14T09:05:00.000Z');
      expect(undone.ok).toBe(true);
      expect(undone.doc?.content_md).toContain('# 关于你');

      // Daily note timeline + CJK-safe people/groups pages.
      h.steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: '林墨：一起做木工的朋友，住在杭州',
        sourceQuote: '林墨是我做木工的朋友',
        sourceUri: 'messages/msg_lin',
        salience: 0.9,
        nowIso: '2026-12-14T09:10:00.000Z',
      });
      h.steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: '林川：公司里的后端同事',
        sourceQuote: '林川是我同事',
        salience: 0.8,
        nowIso: '2026-12-14T09:11:00.000Z',
      });
      h.steward.upsertClaim({
        topic: 'group',
        tier: 'archival',
        text: '读书会：每月最后一个周五聚会',
        sourceQuote: '读书会每月最后一个周五',
        salience: 0.7,
        nowIso: '2026-12-14T09:12:00.000Z',
      });
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, unread, created_at)
             VALUES ('msg_daily_1', 'thread_main', 'user', '{"text":"今天把计划理了一遍"}', 0, '2026-12-14T09:30:00.000Z')`,
          )
          .run();
      });
      const exported = h.projector.exportMarkdownFiles(h.dir, '2026-12-14T10:00:00.000Z');
      const paths = exported.map((e) => e.replace(/\\/g, '/'));
      expect(paths.some((p) => p.endsWith('/memory/2026-12-14.md'))).toBe(true);
      const daily = readFileSync(join(h.dir, 'memory', '2026-12-14.md'), 'utf8');
      expect(daily).toContain('今天把计划理了一遍');
      const peopleFiles = paths.filter(
        (p) => p.includes('/memory/people/') && !p.endsWith('INDEX.md'),
      );
      expect(peopleFiles).toHaveLength(2);
      expect(new Set(peopleFiles).size).toBe(2);
      expect(paths.some((p) => p.endsWith('/memory/groups/INDEX.md'))).toBe(true);
      expect(readFileSync(join(h.dir, 'memory', 'people', 'INDEX.md'), 'utf8')).toContain('林墨');

      // Versioned inferred ALIGNMENT.md only bumps when content changes.
      const dream1 = await runMemoryDreaming({
        db: h.db,
        dataDir: h.dir,
        mode: 'rem',
        nowIso: '2026-12-14T10:10:00.000Z',
      });
      expect(dream1.alignmentWritten).toBe(true);
      expect(existsSync(join(h.dir, 'memory', 'ALIGNMENT.md'))).toBe(true);
      const alignText = readFileSync(join(h.dir, 'memory', 'ALIGNMENT.md'), 'utf8');
      expect(alignText).toContain('inferred: true');
      expect(alignText).toContain('version: 1');
      const v1 = (
        h.db.prepare("SELECT value FROM system_meta WHERE key = 'alignment_version'").get() as {
          value: string;
        }
      ).value;
      expect(v1).toBe('1');
      await runMemoryDreaming({
        db: h.db,
        dataDir: h.dir,
        mode: 'rem',
        nowIso: '2026-12-14T10:20:00.000Z',
      });
      const v2 = (
        h.db.prepare("SELECT value FROM system_meta WHERE key = 'alignment_version'").get() as {
          value: string;
        }
      ).value;
      expect(v2).toBe('1');
    } finally {
      h.cleanup();
    }
  });

  it('keeps inbox candidates pending until confirmed, explains claim lineage, and merges near-duplicate claims', () => {
    const h = createHarness();
    try {
      const inboxDir = join(h.dir, 'memory', 'inbox');
      mkdirSync(inboxDir, { recursive: true });
      writeFileSync(
        join(inboxDir, 'notes.md'),
        '# 收到的小纸条\n\n- 用户计划明年春天去京都看樱花\n- 用户养了一只叫团子的橘猫\n',
        'utf8',
      );
      const candidates = h.steward.ingestMemoryInbox(h.dir);
      expect(candidates).toHaveLength(2);
      expect(candidates.every((c) => c.tier === 'pending')).toBe(true);
      // Unconfirmed inbox items do not leak into normal recall.
      expect(h.steward.recallClaims({ query: '京都 樱花' })).toHaveLength(0);
      expect(h.steward.ingestMemoryInbox(h.dir)).toHaveLength(0);

      const confirmed = h.steward.confirmInboxClaim(candidates[0]!.id);
      expect(confirmed.tier).toBe('archival');
      expect(h.steward.recallClaims({ query: '京都 樱花' }).length).toBeGreaterThanOrEqual(1);

      // Claim lineage & supersede chain.
      const c1 = h.steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户喝茶更偏爱乌龙',
        sourceQuote: '我更喜欢乌龙',
        sourceUri: 'messages/msg_tea',
        nowIso: '2026-12-14T08:00:00.000Z',
      });
      const c2 = h.steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户喝茶更偏爱武夷岩茶',
        sourceQuote: '最近更喜欢武夷岩茶',
        supersedesClaimId: c1.id,
        nowIso: '2026-12-14T09:00:00.000Z',
      });
      const explained = h.steward.explainClaim(c2.id);
      expect(explained.lineage.source_quote).toBe('最近更喜欢武夷岩茶');
      expect(explained.supersedes_chain).toContain(c1.id);
      expect(explained.versions).toHaveLength(1);
      expect(explained.learned_at).toBe('2026-12-14T09:00:00.000Z');

      // Near-duplicate claims are merged during housekeeping.
      const dupA = h.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户非常喜欢在清晨喝一杯手冲美式咖啡',
        sourceQuote: '清晨喜欢手冲美式咖啡',
        salience: 0.9,
      });
      const dupB = h.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '喜欢在清晨喝一杯手冲美式咖啡！',
        sourceQuote: '喜欢在清晨喝一杯手冲美式咖啡',
        salience: 0.6,
      });
      const hk = runNightlyHousekeeping({ db: h.db, dataDir: h.dir });
      expect(hk.deduplicatedClaims).toBeGreaterThanOrEqual(1);
      const activeDup = h.db
        .prepare('SELECT id, status FROM claims WHERE id IN (?, ?) ORDER BY status ASC')
        .all(dupA.id, dupB.id) as Array<{ id: string; status: string }>;
      expect(activeDup.filter((r) => r.status === 'active')).toHaveLength(1);
      const merged = activeDup.find((r) => r.status === 'superseded');
      expect(merged).toBeTruthy();
    } finally {
      h.cleanup();
    }
  });

  it('vets custom skills, isolates low-quality skills from the catalog, and keeps system skills read-only', () => {
    const h = createHarness();
    try {
      const saved = saveCustomSkillPlaybook({
        dataDir: h.dir,
        slug: 'weekly-review',
        name: '每周复盘',
        description: '整理每周学习与项目进展',
        instructionsMd: '# 每周复盘\n\n1. 回顾本周完成事项\n2. 标出下周重点',
        db: h.db,
      });
      expect(saved.ok).toBe(true);
      const manifest = JSON.parse(
        readFileSync(
          join(h.dir, 'workspace', 'custom-skills', 'weekly-review', 'manifest.json'),
          'utf8',
        ),
      ) as { sha256: string; allowed_tools: string[]; vetting_status: string };
      expect(manifest.vetting_status).toBe('verified');
      expect(manifest.allowed_tools).toEqual(['read']);
      expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/);

      const skillSteward = new SkillSteward(h.db);
      const synced = skillSteward.syncRegistry(h.dir);
      expect(synced.some((s) => s.slug === 'weekly-review' && s.source === 'user')).toBe(true);
      expect(synced.some((s) => s.slug === 'companion-avatar' && s.source === 'system')).toBe(true);
      expect(discoverSkillCatalog(h.dir, h.db).some((s) => s.slug === 'weekly-review')).toBe(true);

      // System skills cannot be retired manually.
      expect(() => skillSteward.setStatus('companion-avatar', 'deprecated')).toThrowError(
        /read-only/i,
      );

      // Five failed uses deprecates the skill and hides it from catalog/read.
      for (let i = 0; i < 5; i += 1) {
        skillSteward.recordOutcome('weekly-review', false);
      }
      const after = skillSteward.list().find((s) => s.slug === 'weekly-review')!;
      expect(after.status).toBe('deprecated');
      expect(after.score).toBe(0);
      expect(discoverSkillCatalog(h.dir, h.db).some((s) => s.slug === 'weekly-review')).toBe(false);
      const read = readSkillFullText(h.dir, 'weekly-review', h.db);
      expect(read.ok).toBe(false);
      expect(read.error).toContain('isolated');

      // Tampered manifest hash is quarantined on audit.
      saveCustomSkillPlaybook({
        dataDir: h.dir,
        slug: 'weekly-review',
        name: '每周复盘',
        description: '整理每周学习与项目进展',
        instructionsMd: '# 每周复盘\n\n1. 回顾本周完成事项',
        db: h.db,
      });
      writeFileSync(
        join(h.dir, 'workspace', 'custom-skills', 'weekly-review', 'SKILL.md'),
        '# tampered\n',
        'utf8',
      );
      const audit = skillSteward.audit(h.dir);
      expect(audit.quarantined).toContain('weekly-review');
      expect(discoverSkillCatalog(h.dir, h.db).some((s) => s.slug === 'weekly-review')).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('supports dry-run housekeeping, 80/90% disk policy, 30-day logs, entropy metrics and leased idempotent jobs', async () => {
    const h = createHarness();
    try {
      const staleTask = join(h.dir, 'tasks', 'run_old_done');
      mkdirSync(staleTask, { recursive: true });
      const cacheDir = join(h.dir, 'cache', 'web');
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, 'tmp.json'), '{}', 'utf8');
      const logsDir = join(h.dir, 'logs');
      mkdirSync(logsDir, { recursive: true });
      const oldLog = join(logsDir, 'ailora-2020-01-01.jsonl');
      const recentLog = join(logsDir, 'ailora-2026-12-10.jsonl');
      writeFileSync(oldLog, '{}\n', 'utf8');
      writeFileSync(recentLog, '{}\n', 'utf8');
      const old40 = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      const old10 = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const oldTaskTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      utimesSync(oldLog, old40, old40);
      utimesSync(recentLog, old10, old10);
      utimesSync(staleTask, oldTaskTime, oldTaskTime);
      const oldTrashIso = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, tags_json, created_at, deleted_at)
             VALUES ('lib_trash_old', '过期.txt', 'file', 'text/plain', 'library/none.txt', 'h', 1, '[]', ?, ?)`,
          )
          .run(oldTrashIso, oldTrashIso);
      });
      const dry = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        dryRun: true,
        diskUsedRatioFn: () => 0.85,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.clearedCacheEntries).toBeGreaterThanOrEqual(1);
      expect(dry.deletedTaskDirs).toBe(1);
      expect(dry.deletedLogFiles).toBe(1);
      expect(dry.purgedTrashItems).toBe(1);
      expect(dry.writeProtected).toBe(false);
      expect(existsSync(staleTask)).toBe(true);
      expect(existsSync(oldLog)).toBe(true);
      expect(existsSync(join(cacheDir, 'tmp.json'))).toBe(true);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(1);

      const at80 = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        dryRun: true,
        diskUsedRatioFn: () => 0.8,
      });
      expect(at80.clearedCacheEntries).toBeGreaterThanOrEqual(1);
      const at90 = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        dryRun: true,
        diskUsedRatioFn: () => 0.92,
      });
      expect(at90.writeProtected).toBe(true);

      const real = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        diskUsedRatioFn: () => 0.85,
      });
      expect(real.writeProtected).toBe(false);
      expect(existsSync(staleTask)).toBe(false);
      expect(existsSync(oldLog)).toBe(false);
      expect(existsSync(recentLog)).toBe(true);
      expect(existsSync(join(cacheDir, 'tmp.json'))).toBe(false);
      expect(real.entropy.activeClaims).toBeGreaterThanOrEqual(0);
      expect(getEntropyMetrics(h.db, h.dir).trashItems).toBe(0);

      const job1 = await withStewardJob(
        h.db,
        { jobType: 'nightly', idempotencyKey: 'idem-w4', nowMs: 1000 },
        () => ({ ran: true }),
      );
      expect(job1.executed).toBe(true);
      const job2 = await withStewardJob(
        h.db,
        { jobType: 'nightly', idempotencyKey: 'idem-w4', nowMs: 2000 },
        () => ({ ran: true }),
      );
      expect(job2.executed).toBe(false);
      expect(job2.skippedReason).toBe('idempotent_replay');
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO steward_jobs (id, job_type, status, dry_run, lease_owner, lease_expires_at, summary_json, started_at)
             VALUES ('job_running_other', 'nightly', 'running', 0, 'other', '9999-01-01T00:00:00.000Z', '{}', '2026-12-14T00:00:00.000Z')`,
          )
          .run();
      });
      const job3 = await withStewardJob(
        h.db,
        { jobType: 'nightly', leaseOwner: 'other', nowMs: Date.parse('2026-12-14T01:00:00.000Z') },
        () => ({ ran: true }),
      );
      expect(job3.executed).toBe(false);
      expect(job3.skippedReason).toBe('lease_held');
    } finally {
      h.cleanup();
    }
  });

  it('creates recycle-bin expiry reminders in 请示 before permanent deletion and handles restore/mute', async () => {
    const h = createHarness();
    try {
      const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
      const deletedIso = new Date(nowMs - 28 * 24 * 60 * 60 * 1000).toISOString();
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, tags_json, created_at, deleted_at)
             VALUES ('lib_expiring', '旧笔记.md', 'markdown', 'text/markdown', 'library/old.md', 'h', 10, '[]', ?, ?)`,
          )
          .run(deletedIso, deletedIso);
      });
      const gate = new AttentionGate(h.db, { dataDir: h.dir });
      const reminders = createTrashExpiryReminders({ db: h.db, gate, nowMs });
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.created).toBe(true);
      expect(reminders[0]?.card_id).toBeTruthy();

      const listRes = await h.app.request('/api/requests', { headers: h.headers });
      const listJson = (await listRes.json()) as {
        items: Array<{ source_kind: string; card_kind?: string; title: string }>;
      };
      expect(listJson.items.some((i) => i.card_kind === 'reminder')).toBe(true);

      // Resolving with restore brings the item back from trash.
      const cardId = reminders[0]!.card_id!;
      const resolve = await h.app.request(`/api/cards/${cardId}/resolve`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ status: 'answered', selected_value: 'restore' }),
      });
      expect(resolve.status).toBe(200);
      const restored = (await resolve.json()) as { reminder?: { restored: boolean } };
      expect(restored.reminder?.restored).toBe(true);
      const row = h.db
        .prepare("SELECT deleted_at FROM library_items WHERE id = 'lib_expiring'")
        .get() as { deleted_at: string | null };
      expect(row.deleted_at).toBeNull();
      const resolvedAttention = h.db
        .prepare('SELECT resolved_at FROM attention_queue WHERE id = ?')
        .get(reminders[0]!.attention_id!) as { resolved_at: string | null };
      expect(resolvedAttention.resolved_at).toBeTruthy();

      // Mute suppresses future reminders.
      const deleted2 = new Date(nowMs - 28 * 24 * 60 * 60 * 1000).toISOString();
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, tags_json, created_at, deleted_at)
             VALUES ('lib_expiring_2', '旧附件.txt', 'file', 'text/plain', 'library/old2.txt', 'h2', 10, '[]', ?, ?)`,
          )
          .run(deleted2, deleted2);
      });
      const reminders2 = createTrashExpiryReminders({ db: h.db, gate, nowMs });
      expect(reminders2).toHaveLength(1);
      const muteResolve = await h.app.request(`/api/cards/${reminders2[0]!.card_id!}/resolve`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ status: 'answered', selected_value: 'mute' }),
      });
      expect(muteResolve.status).toBe(200);
      const muted = (
        h.db.prepare("SELECT value FROM system_meta WHERE key = 'trash_reminder_muted'").get() as
          { value: string } | undefined
      )?.value;
      expect(muted).toBe('1');
      expect(
        (
          h.db
            .prepare('SELECT resolved_at FROM attention_queue WHERE id = ?')
            .get(reminders2[0]!.attention_id!) as { resolved_at: string | null }
        ).resolved_at,
      ).toBeTruthy();
      expect(createTrashExpiryReminders({ db: h.db, gate, nowMs })).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('runs controlled Evolution Steward lifecycle: propose, evaluate, canary, activate low-risk and rollback', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'wave4:evo:1',
          trace_id: 'tr_evo',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '失败任务',
          intent: '失败任务',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.5,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-14T08:00:00.000Z',
      ).run;
      const legacyFailureSummary = '验收未通过。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            "UPDATE runs SET status = 'failed', acceptance_status = 'failed', summary_md = ?, updated_at = ? WHERE id = ?",
          )
          .run(legacyFailureSummary, '2026-12-14T08:05:00.000Z', run.id);
      });
      const evo = new EvolutionSteward(h.db);
      const created = evo.scanFailures('2026-12-14T09:00:00.000Z');
      expect(created.length).toBeGreaterThanOrEqual(1);
      const failureProposal = JSON.parse(created[0]!.proposal_json) as {
        failure_summary?: string;
      };
      expect(failureProposal.failure_summary).toBe('验收未通过。');
      const rawFailureSummary = h.db
        .prepare('SELECT summary_md FROM runs WHERE id = ?')
        .get(run.id) as { summary_md: string };
      expect(rawFailureSummary.summary_md).toBe(legacyFailureSummary);
      // Re-scan is idempotent for the same failure.
      expect(evo.scanFailures('2026-12-14T09:01:00.000Z')).toHaveLength(0);
      const proposal = created[0]!;

      // High-risk / user-approval-required proposal cannot auto-activate.
      const canary = evo.evaluate(
        proposal.id,
        { score: 0.9, passed: true },
        '2026-12-14T09:05:00.000Z',
      );
      expect(canary.status).toBe('canary');
      expect(() => evo.activateCanary(proposal.id)).toThrowError(/user approval/i);

      const lowRisk = evo.createProposal({
        proposalType: 'sop',
        target: 'sop.digest.daily',
        summary: '调整摘要模板措辞',
        proposal: { kind: 'wording', requires_user_approval: false },
        nowIso: '2026-12-14T09:10:00.000Z',
      });
      expect(evo.evaluate(lowRisk.id, { score: 0.8, passed: true }).status).toBe('canary');
      const active = evo.activateCanary(lowRisk.id, { lowRisk: true });
      expect(active.status).toBe('active');
      expect(active.rollback_json).toBeTruthy();
      const rolled = evo.rollback(lowRisk.id);
      expect(rolled.status).toBe('rolled_back');

      const failedEval = evo.evaluate(
        proposal.id,
        { score: 0.2, passed: false },
        '2026-12-14T09:20:00.000Z',
      );
      expect(failedEval.status).toBe('rejected');
    } finally {
      h.cleanup();
    }
  });

  it('clears everything for Day-0 reset (including recycle bin and vault credentials by default) while appending one audit row', async () => {
    const h = createHarness();
    try {
      // Seed a personal vault item, branch thread, library item, trash item, pending approval, memory claim.
      h.vault.setSecret('cred://pvault_test', 'personal-secret');
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO personal_vault_items
               (id, name, site_url, username, credential_handle, notes, created_at, updated_at)
             VALUES ('pv_1', '邮箱', 'https://mail.example', 'me', 'cred://pvault_test', NULL, ?, ?)`,
          )
          .run('2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z');
        h.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, tags_json, created_at, deleted_at)
             VALUES ('lib_keep', '笔记.md', 'markdown', 'text/markdown', 'library/keep.md', 'h', 5, '[]', ?, NULL),
                    ('lib_trash', '回收.md', 'markdown', 'text/markdown', 'library/trash.md', 'h2', 5, '[]', ?, ?)`,
          )
          .run('2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z');
      });
      mkdirSync(join(h.dir, 'workspace', 'custom-skills', 'demo'), { recursive: true });
      writeFileSync(
        join(h.dir, 'workspace', 'custom-skills', 'demo', 'SKILL.md'),
        '# Demo\n',
        'utf8',
      );
      h.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '用户住在杭州',
        sourceQuote: '我住在杭州',
      });

      const previewRes = await h.app.request('/api/system/reset/preview', { headers: h.headers });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        items: Array<{ kind: string; count: number }>;
      };
      expect(preview.items.find((i) => i.kind === 'files')?.count).toBe(2);
      expect(preview.items.find((i) => i.kind === 'vault')?.count).toBe(1);
      expect(preview.items.find((i) => i.kind === 'skills')?.count).toBe(1);

      const auditBefore = (
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'system.reset'")
          .get() as {
          cnt: number;
        }
      ).cnt;
      const resetRes = await h.app.request('/api/system/reset', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ confirm: 'RESET' }),
      });
      expect(resetRes.status).toBe(200);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM personal_vault_items').get() as { cnt: number })
          .cnt,
      ).toBe(0);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM claims').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM threads').get() as { cnt: number }).cnt,
      ).toBe(1);
      const docs = h.db
        .prepare('SELECT doc_key FROM identity_docs ORDER BY doc_key')
        .all() as Array<{
        doc_key: string;
      }>;
      expect(docs.map((d) => d.doc_key)).toEqual([
        'IDENTITY.md',
        'MEMORY.md',
        'SOUL.md',
        'USER.md',
      ]);
      const memDoc = h.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'MEMORY.md'")
        .get() as { content_md: string };
      expect(memDoc.content_md).toContain('暂无固定偏好');
      expect(existsSync(join(h.dir, 'library'))).toBe(false);
      expect(existsSync(join(h.dir, 'memory'))).toBe(false);
      const auditAfter = (
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'system.reset'")
          .get() as {
          cnt: number;
        }
      ).cnt;
      expect(auditAfter).toBe(auditBefore + 1);
      const vaultStatus = (await (
        await h.app.request('/api/settings/providers', { headers: h.headers })
      ).json()) as { configured_handles: string[] };
      expect(vaultStatus.configured_handles).not.toContain('cred://pvault_test');

      // Main thread still cannot be deleted; branches still can.
      const mainDel = await h.app.request('/api/threads/thread_main', {
        method: 'DELETE',
        headers: h.headers,
      });
      expect(mainDel.status).toBe(409);
    } finally {
      h.cleanup();
    }
  });

  it('exposes USER.md edit/undo, inbox confirmation, claim explanation and reminder APIs over HTTP', async () => {
    const h = createHarness();
    try {
      const list = await h.app.request('/api/identity/files', { headers: h.headers });
      const docs = (await list.json()) as {
        items: Array<{ doc_key: string; content_md: string }>;
      };
      expect(docs.items.map((d) => d.doc_key)).toContain('USER.md');

      const put = await h.app.request('/api/identity/files/USER.md', {
        method: 'PUT',
        headers: h.headers,
        body: JSON.stringify({ content_md: '# 关于你\n\n- 喜欢素笺暖灯。\n' }),
      });
      expect(put.status).toBe(200);
      const putJson = (await put.json()) as {
        undo_available: boolean;
        doc: { content_md: string };
      };
      expect(putJson.undo_available).toBe(true);
      expect(putJson.doc.content_md).toContain('喜欢素笺暖灯');
      const undo = await h.app.request('/api/identity/files/USER.md/undo', {
        method: 'POST',
        headers: h.headers,
        body: '{}',
      });
      expect(undo.status).toBe(200);
      const undoJson = (await undo.json()) as { doc: { content_md: string } };
      expect(undoJson.doc.content_md).toContain('# 关于你');

      const inboxDir = join(h.dir, 'memory', 'inbox');
      mkdirSync(inboxDir, { recursive: true });
      writeFileSync(join(inboxDir, 'a.md'), '- 用户计划春天去京都看樱花\n', 'utf8');
      const ingest = await h.app.request('/api/memory/inbox/ingest', {
        method: 'POST',
        headers: h.headers,
        body: '{}',
      });
      const ingestJson = (await ingest.json()) as { items: Array<{ id: string; tier: string }> };
      expect(ingestJson.items).toHaveLength(1);
      expect(ingestJson.items[0]?.tier).toBe('pending');
      const confirm = await h.app.request(`/api/memory/inbox/${ingestJson.items[0]!.id}/confirm`, {
        method: 'POST',
        headers: h.headers,
        body: '{}',
      });
      expect(confirm.status).toBe(200);
      const explain = await h.app.request(`/api/memory/claims/${ingestJson.items[0]!.id}/explain`, {
        headers: h.headers,
      });
      const explainJson = (await explain.json()) as {
        lineage: { origin_path: string };
        learned_at: string;
      };
      expect(explainJson.lineage.origin_path).toContain('memory/inbox/a.md');
      expect(explainJson.learned_at).toBeTruthy();

      const alignPut = await h.app.request('/api/memory/alignment', {
        method: 'PUT',
        headers: h.headers,
        body: JSON.stringify({ content_md: '- 相处时先听再说，少催促。' }),
      });
      expect(alignPut.status).toBe(200);
      const alignGet = (await (
        await h.app.request('/api/memory/alignment', { headers: h.headers })
      ).json()) as { content_md: string; version: number };
      expect(alignGet.content_md).toContain('先听再说');
      expect(alignGet.version).toBeGreaterThanOrEqual(1);
    } finally {
      h.cleanup();
    }
  });
});
