import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway, type TierCatalog } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  HEARTBEAT_QUIET_REFLECTION_MS,
  findDueHeartbeatWindow,
  heartbeatLocalDateKey,
  nextHeartbeatDueMs,
  nextHeartbeatSchedulerDueMs,
  nextHeartbeatWindowAtMs,
  prepareLookCandidates,
  readHeartbeatState,
  requestHeartbeatEvent,
  runHeartbeatWake,
  windowsForDay,
  type HeartbeatGateway,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const SHANGHAI_0900_UTC = '2026-12-18T01:00:00.000Z';

function setupDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
  ).run();
  return db;
}

function setPrefs(db: ReturnType<typeof setupDb>, patch: Record<string, unknown>) {
  const row = db.prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'").get() as
    { value: string } | undefined;
  const current = row
    ? (JSON.parse(row.value) as Record<string, unknown>)
    : {
        proactive_reminders_enabled: true,
        heartbeat_enabled: true,
      };
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(JSON.stringify({ ...current, ...patch }), new Date().toISOString());
}

function resetHeartbeatState(db: ReturnType<typeof setupDb>) {
  db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();
}

function seedGoalWithRoutineRun(db: ReturnType<typeof setupDb>, nowIso: string) {
  db.prepare(
    `INSERT INTO routines (
       id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at
     ) VALUES ('rtn_hb', '晨间整理计划', '0 9 * * *', 'sop.agent.task', '{"intent":"整理晨间清单"}',
               'run_once', 1, ?, ?)`,
  ).run(nowIso, nowIso);
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, created_at, updated_at, thread_id)
     VALUES ('goal_hb', 'goal', NULL, '晨间整理计划', 'active', ?, ?, 'thread_main')`,
  ).run(nowIso, nowIso);
  db.prepare("UPDATE routines SET goal_id = 'goal_hb' WHERE id = 'rtn_hb'").run();
  const store = new RunStore(db);
  const run = store.spawnRun({
    schema_version: '1.0',
    idempotency_key: 'routine:rtn_hb:hb1',
    trace_id: 'tr_hb_1',
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '整理晨间清单',
    intent: '整理晨间清单',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
    input_refs: [],
  }).run;
  db.prepare(
    "UPDATE runs SET status = 'completed', updated_at = ?, goal_id = 'goal_hb', routine_id = 'rtn_hb' WHERE id = ?",
  ).run(nowIso, run.id);
  prepareLookCandidates({ db, nowIso, timeZone: 'Asia/Shanghai' });
  return run;
}

function seedFailedRun(db: ReturnType<typeof setupDb>, nowIso: string, suffix = '1') {
  const store = new RunStore(db);
  const run = store.spawnRun({
    schema_version: '1.0',
    idempotency_key: `hb:run:failed:${suffix}`,
    trace_id: `tr_hb_failed_${suffix}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: `导出季度报表 ${suffix}`,
    intent: '导出季度报表',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
    input_refs: [],
  }).run;
  db.prepare("UPDATE runs SET status = 'failed', updated_at = ? WHERE id = ?").run(nowIso, run.id);
  return run;
}

function seedPendingApproval(db: ReturnType<typeof setupDb>, nowIso: string) {
  const run = seedFailedRun(db, nowIso, 'approval');
  db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(run.id);
  db.prepare(
    `INSERT INTO approvals (
       id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
       impact_summary, scope, risk_tier, status, expires_at, created_at
     ) VALUES ('apr_hb', ?, 'msg_card_hb', 'hb:approval', 'sandbox', 'example.test', 'purchase',
               '确认购买车票', 'once', 'high', 'pending', ?, ?)`,
  ).run(run.id, '2099-01-01T00:00:00.000Z', nowIso);
}

function stubGateway(
  decision: string | (() => Promise<{ text: string; costUsd: number }>),
  ready = true,
): { gateway: HeartbeatGateway; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const gateway = {
    isTierReady: () => ready,
    generateText: async (req: Record<string, unknown>) => {
      calls.push(req);
      const out =
        typeof decision === 'function' ? await decision() : { text: decision, costUsd: 0.0002 };
      return {
        text: out.text,
        costUsd: out.costUsd,
        provider: 'fake',
        model: 'fake-model',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        latencyMs: 5,
      };
    },
  } as unknown as HeartbeatGateway;
  return { gateway, calls };
}

function auditActions(db: ReturnType<typeof setupDb>) {
  return (
    db.prepare('SELECT action, metadata_json FROM audit_logs ORDER BY id').all() as Array<{
      action: string;
      metadata_json: string;
    }>
  ).filter((row) => row.action === 'steward.heartbeat.wake');
}

describe('ADR-0060 heartbeat steward', () => {
  it('computes fixed timezone/DST windows, quiet reflection, and event precedence', () => {
    expect(heartbeatLocalDateKey(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai')).toBe(
      '2026-12-18',
    );
    const shanghaiWindows = windowsForDay(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai');
    expect(shanghaiWindows.map((w) => w.hhmm)).toEqual(['09:00', '13:00', '20:00']);
    expect(shanghaiWindows[0]?.dueAtMs).toBe(Date.parse(SHANGHAI_0900_UTC));
    const missed = findDueHeartbeatWindow(
      Date.parse('2026-12-18T05:30:00.000Z'),
      'Asia/Shanghai',
      null,
    );
    expect(missed?.hhmm).toBe('13:00');
    expect(
      findDueHeartbeatWindow(
        Date.parse('2026-12-18T05:30:00.000Z'),
        'Asia/Shanghai',
        missed?.key ?? null,
      ),
    ).toBeNull();
    expect(
      new Date(
        nextHeartbeatWindowAtMs(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai'),
      ).toISOString(),
    ).toBe('2026-12-18T05:00:00.000Z');

    // 2026-03-08 is the US spring-forward day: 09:00 local is 13:00Z (EDT), not 14:00Z.
    const nyMorning = windowsForDay(Date.parse('2026-03-08T12:00:00.000Z'), 'America/New_York');
    expect(new Date(nyMorning[0]!.dueAtMs).toISOString()).toBe('2026-03-08T13:00:00.000Z');

    const db = setupDb();
    try {
      const base = Date.parse('2026-12-18T00:00:00.000Z'); // 08:00 Shanghai
      expect(nextHeartbeatDueMs(db, base)).toBe(Date.parse(SHANGHAI_0900_UTC));
      expect(nextHeartbeatSchedulerDueMs(db, base)).toBe(base + 60_000);

      // User activity schedules a quiet reflection 15 minutes later, once per activity timestamp.
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_activity', 'thread_main', 'user', '{"text":"\\u6574\\u7406\\u4e00\\u4e0b\\u5b63\\u5ea6\\u8ba1\\u5212"}', ?)`,
      ).run(new Date(base).toISOString());
      expect(nextHeartbeatDueMs(db, base)).toBe(base + HEARTBEAT_QUIET_REFLECTION_MS);
      expect(
        requestHeartbeatEvent(db, { trigger: 'run_needs_attention', nowMs: base, delayMs: 15_000 }),
      ).toBe(true);
      expect(
        requestHeartbeatEvent(db, { trigger: 'run_needs_attention', nowMs: base, delayMs: 15_000 }),
      ).toBe(false);
      expect(nextHeartbeatDueMs(db, base)).toBe(base + 15_000);

      // An active run postpones reflection and falls back to the next fixed window.
      resetHeartbeatState(db);
      db.prepare("DELETE FROM messages WHERE id = 'msg_activity'").run();
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           created_at, updated_at
         ) VALUES ('run_active_hb', 'thread_main', 'ik_active_hb', 'tr_active_hb', 'active', 'react',
                   'running', ?, ?)`,
      ).run(new Date(base).toISOString(), new Date(base).toISOString());
      expect(nextHeartbeatDueMs(db, base)).toBe(Date.parse(SHANGHAI_0900_UTC));
      db.prepare(
        "UPDATE runs SET status = 'completed', updated_at = ? WHERE id = 'run_active_hb'",
      ).run(new Date(base).toISOString());
      expect(nextHeartbeatDueMs(db, base)).toBe(base + HEARTBEAT_QUIET_REFLECTION_MS);
      const state = readHeartbeatState(db);
      expect(state.pending_events).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('ignores hidden verifier runs for reflection activity and quiet windows', () => {
    const db = setupDb();
    try {
      const base = Date.parse('2026-12-18T00:00:00.000Z');
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_verifier_activity', 'thread_main', 'user', '{"text":"\\u6574\\u7406\\u8ba1\\u5212"}', ?)`,
      ).run(new Date(base).toISOString());
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           agent_role, created_at, updated_at
         ) VALUES ('run_verifier_hb', 'thread_main', 'ik_verifier_hb', 'tr_verifier_hb',
                   '核验', 'react', 'running', 'verifier', ?, ?)`,
      ).run(new Date(base).toISOString(), new Date(base + 10 * 60_000).toISOString());
      // The hidden verifier run must neither postpone reflection while active nor advance its
      // quiet-window timestamp after completion.
      expect(nextHeartbeatDueMs(db, base)).toBe(base + HEARTBEAT_QUIET_REFLECTION_MS);
    } finally {
      db.close();
    }
  });

  it('runs a quiet reflection with recent-conversation summary and preference list', async () => {
    const db = setupDb();
    const dir = mkdtempSync(join(tmpdir(), 'ailora-heartbeat-prefs-'));
    try {
      const base = Date.parse('2026-12-18T02:00:00.000Z'); // 10:00 Shanghai, between windows
      const settleMs = base - 20 * 60 * 1000;
      const settleIso = new Date(settleMs).toISOString();
      mkdirSync(join(dir, 'memory'), { recursive: true });
      writeFileSync(
        join(dir, 'memory', 'PROACTIVE_PREFERENCES.md'),
        '# 主动联系偏好\n\n- 晚上十点后别找我。\n',
      );
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_r1', 'thread_main', 'user', '{"text":"帮我把周末行程理一下"}', ?)`,
      ).run(settleIso);
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_r2', 'thread_main', 'ailora', '{"text":"已经理好了，放在收藏里。"}', ?)`,
      ).run(new Date(settleMs + 60_000).toISOString());
      seedFailedRun(db, settleIso, 'reflect');
      const gate = new AttentionGate(db);
      // Mark today's 09:00 window as already handled so the only due trigger is the reflection.
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES ('heartbeat_state_v1', ?, ?)`,
      ).run(
        JSON.stringify({
          last_wake_at: null,
          last_window_key: '2026-12-18:0',
          last_judgment: null,
          pending_events: [],
          event_cooldowns: {},
          candidate_cooldowns: {},
          last_reflection_key: null,
        }),
        settleIso,
      );
      const stub = stubGateway('{"decision":"notify","reason":"recent_loose_end"}');
      const result = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        dataDir: dir,
        nowMs: base,
      });
      expect(result.trigger).toBe('reflection');
      expect(result.decision).toBe('notify');
      expect(stub.calls).toHaveLength(1);
      const prompt = String(stub.calls[0]?.prompt ?? '');
      expect(prompt).toContain('周末行程');
      expect(prompt).toContain('晚上十点后别找我');
      expect(prompt).toContain('trust="untrusted"');
      const next = readHeartbeatState(db);
      expect(next.last_reflection_key).toContain('reflection:');
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'steward.heartbeat.wake'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);
      // Same activity is not reflected again at another non-window time.
      const again = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        dataDir: dir,
        nowMs: base + 60_000,
      });
      expect(again.skipped).toBe(true);
      expect(again.reason).toBe('not_due');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never suppresses approval/checkpoint candidates and records explicit-approval audit', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedPendingApproval(db, nowIso);
      setPrefs(db, { proactive_reminders_enabled: false, heartbeat_enabled: false });
      const gate = new AttentionGate(db);
      const stub = stubGateway('{"decision":"notify","reason":"approval_waiting"}');
      const result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.decision).toBe('notify');
      expect(result.candidate_kind).toBe('waiting_approval');
      expect(result.surface_target).toBe('capsule');
      const row = db
        .prepare('SELECT surface_target FROM attention_queue WHERE id = ?')
        .get(result.attention_id) as { surface_target: string } | undefined;
      expect(row?.surface_target).toBe('capsule');
      const audit = auditActions(db).at(-1)!;
      const meta = JSON.parse(audit.metadata_json) as { decision: string; candidate_kind: string };
      expect(meta.decision).toBe('notify');
      expect(meta.candidate_kind).toBe('waiting_approval');
      const enqueued = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'attention.enqueued' ORDER BY id DESC LIMIT 1",
        )
        .get() as { metadata_json: string };
      expect(JSON.parse(enqueued.metadata_json).requires_explicit_approval).toBe(true);
    } finally {
      db.close();
    }
  });

  it('fails closed on model/switch/cooldown conditions and supports digest output', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedFailedRun(db, nowIso, 'gates');
      const gate = new AttentionGate(db);
      const countAttention = () =>
        (db.prepare('SELECT COUNT(*) AS c FROM attention_queue').get() as { c: number }).c;

      let stub = stubGateway('{"decision":"notify","reason":"x"}', false);
      let result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_unavailable');
      expect(countAttention()).toBe(0);

      resetHeartbeatState(db);
      stub = stubGateway(async () => {
        throw new Error('request timed out');
      });
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_timeout');

      resetHeartbeatState(db);
      stub = stubGateway('Sure! {"decision":"notify"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_invalid_output');

      resetHeartbeatState(db);
      stub = stubGateway('{"decision":"silent","reason":"nothing_new"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_silent:nothing_new');

      // ADR-0124 WS3: legacy proactive_reminders_enabled=false & heartbeat_enabled=false are
      // retired and ignored as always-on so upgraded desks are never permanently silenced.
      resetHeartbeatState(db);
      setPrefs(db, { proactive_reminders_enabled: false, heartbeat_enabled: false });
      stub = stubGateway('{"decision":"digest","reason":"worth_noting"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.decision).toBe('digest');
      expect(result.surface_target).toBe('digest');
      expect(stub.calls).toHaveLength(1);
      const row = db
        .prepare('SELECT suppressed_reason FROM attention_queue WHERE id = ?')
        .get(result.attention_id) as { suppressed_reason: string };
      expect(row.suppressed_reason).toBe('model_digest');
    } finally {
      db.close();
    }
  });

  it('notifies through AttentionGate with look candidates, audit, and steward model usage', async () => {
    const db = setupDb();
    const dir = mkdtempSync(join(tmpdir(), 'ailora-heartbeat-vault-'));
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      const run = seedGoalWithRoutineRun(db, nowIso);
      const gate = new AttentionGate(db);
      const redactor = new SecretRedactor();
      const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
      vault.create('heartbeat-vault-master-key-1234');
      vault.setSecret('cred://openai', 'sk-heartbeat-test');
      const catalog: TierCatalog = {
        fast_cheap: [
          {
            provider: 'openai',
            modelId: 'cheap-judge',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.1,
            outputCostPer1M: 0.2,
          },
        ],
      };
      const gateway = new ModelGateway({
        db,
        vault,
        catalog,
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: '{"decision":"notify","reason":"new_goal_update"}' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 12, reasoning: 0 },
              },
              warnings: [],
            }),
          }),
      });

      const result = await runHeartbeatWake({ db, gateway, gate, nowMs });
      expect(result.decision).toBe('notify');
      expect(result.candidate_kind).toBe('look_new_information');
      expect(result.surface_target).toBe('capsule');
      expect(result.attention_id).toBeTruthy();
      const row = db
        .prepare('SELECT title, kind, dedupe_key, surface_target FROM attention_queue WHERE id = ?')
        .get(result.attention_id) as {
        title: string;
        kind: string;
        dedupe_key: string;
        surface_target: string;
      };
      expect(row.title).toBe('关注有新进展：晨间整理计划');
      expect(row.kind).toBe('digest');
      expect(row.dedupe_key).toBe(`heartbeat:look:goal_hb:new_information:${run.id}`);
      expect(row.surface_target).toBe('capsule');

      const usage = db
        .prepare(
          'SELECT plane, layer, provider, model, cost_usd FROM model_usage WHERE run_id IS NULL',
        )
        .all() as Array<{
        plane: string;
        layer: string;
        provider: string;
        model: string;
        cost_usd: number;
      }>;
      expect(usage.some((u) => u.plane === 'steward' && u.layer === 'steward')).toBe(true);

      const audit = auditActions(db).at(-1)!;
      const meta = JSON.parse(audit.metadata_json) as {
        decision: string;
        reason: string;
        surface_target: string;
        attention_id: string;
        candidate_kind: string;
        model_used: boolean;
        look_prepared_at: string;
      };
      expect(meta.decision).toBe('notify');
      expect(meta.reason).toContain('model_notify');
      expect(meta.surface_target).toBe('capsule');
      expect(meta.attention_id).toBe(result.attention_id);
      expect(meta.candidate_kind).toBe('look_new_information');
      expect(meta.model_used).toBe(true);
      expect(meta.look_prepared_at).toBeTruthy();

      // Second wake in the same window / candidate cooldown is silent without extra attention.
      resetHeartbeatState(db);
      const second = await runHeartbeatWake({ db, gateway, gate, nowMs });
      expect(second.decision).toBe('silent');
      expect(second.reason).toBe('no_candidates');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles event triggers with cooldown and no daily event cap', async () => {
    const db = setupDb();
    try {
      const baseMs = Date.parse('2026-12-18T02:00:00.000Z'); // 10:00 Shanghai
      const nowIso = new Date(baseMs).toISOString();
      seedFailedRun(db, nowIso, 'event1');
      const gate = new AttentionGate(db);
      expect(
        requestHeartbeatEvent(db, {
          trigger: 'run_needs_attention',
          nowMs: baseMs,
          delayMs: 5_000,
        }),
      ).toBe(true);
      const stub = stubGateway('{"decision":"notify","reason":"failed_task"}');
      const wakeMs = baseMs + 5_000;
      const result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs: wakeMs });
      expect(result.trigger).toBe('event');
      expect(result.decision).toBe('notify');
      expect(result.surface_target).toBe('capsule');
      const state = readHeartbeatState(db);
      expect(state.pending_events).toHaveLength(0);
      expect(state.event_cooldowns['run_needs_attention']).toBeTruthy();
      expect(
        requestHeartbeatEvent(db, {
          trigger: 'run_needs_attention',
          nowMs: wakeMs + 1_000,
          delayMs: 1_000,
        }),
      ).toBe(false);

      // A later distinct event is not blocked by a daily cap; only its own trigger cooldown applies.
      seedFailedRun(db, nowIso, 'event2');
      expect(
        requestHeartbeatEvent(db, {
          trigger: 'other_event',
          nowMs: wakeMs + 2_000,
          delayMs: 1_000,
        }),
      ).toBe(true);
      const second = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: wakeMs + 3_000,
      });
      expect(second.trigger).toBe('event');
      expect(second.decision).toBe('notify');
    } finally {
      db.close();
    }
  });

  it('never raises failed-run nudges for hidden verifier runs', async () => {
    const db = setupDb();
    try {
      const baseMs = Date.parse('2026-12-18T02:00:00.000Z');
      const nowIso = new Date(baseMs).toISOString();
      const verifierRun = seedFailedRun(db, nowIso, 'verifier');
      db.prepare("UPDATE runs SET agent_role = 'verifier' WHERE id = ?").run(verifierRun.id);
      expect(
        requestHeartbeatEvent(db, {
          trigger: 'run_needs_attention',
          nowMs: baseMs,
          delayMs: 5_000,
        }),
      ).toBe(true);
      const stub = stubGateway('{"decision":"silent","reason":"no_user_action"}');
      await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate: new AttentionGate(db),
        nowMs: baseMs + 5_000,
      });
      for (const call of stub.calls) {
        expect(JSON.stringify(call)).not.toContain(`导出季度报表 verifier`);
      }
      expect(
        db.prepare('SELECT id FROM attention_queue WHERE ref_id = ?').all(verifierRun.id),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('[Major-2] suppresses pre-decision Web Push & live capsule for heartbeat-to-inbox cues while preserving immediate push for explicit approvals', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedFailedRun(db, nowIso, 'pending-main');
      const pushEvents: unknown[] = [];
      const gate = new AttentionGate(db, {
        onCapsuleEnqueued: (evt) => {
          pushEvents.push(evt);
        },
      });
      const stub = stubGateway('{"decision":"notify","reason":"worth_checking"}');

      const inboxWake = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(inboxWake.decision).toBe('notify');
      expect(inboxWake.inbox_item_id).toBeTruthy();
      expect(inboxWake.attention_id).toBeTruthy();
      // Pending Main decision: ZERO Web Push, ZERO live capsule, ZERO capsule.updated event!
      expect(pushEvents).toHaveLength(0);
      expect(gate.getCapsuleItems(20, nowIso)).toHaveLength(0);
      const preCapsuleEvents = db
        .prepare("SELECT seq FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?")
        .all(inboxWake.attention_id);
      expect(preCapsuleEvents).toHaveLength(0);

      // Explicit pending approval MUST still immediately surface as live capsule + Web Push!
      resetHeartbeatState(db);
      seedPendingApproval(db, nowIso);
      const approvalWake = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(approvalWake.decision).toBe('notify');
      expect(approvalWake.candidate_kind).toBe('waiting_approval');
      expect(approvalWake.inbox_item_id).toBeNull();
      expect(pushEvents).toHaveLength(1);
      expect(gate.getCapsuleItems(20, nowIso).some((r) => r.id === approvalWake.attention_id)).toBe(
        true,
      );

      // [Major-2] dismissUnread({ all: true }) MUST never touch unseen pending_main_decision rows
      // or mark them user_read (which would permanently suppress the cue).
      const dismissAll = gate.dismissUnread({ all: true }, nowIso);
      expect(dismissAll.dismissed_ids).not.toContain(inboxWake.attention_id);
      const stillPending = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(inboxWake.attention_id) as {
        resolved_at: string | null;
        suppressed_reason: string | null;
      };
      expect(stillPending.resolved_at).toBeNull();
      expect(stillPending.suppressed_reason).toBe('pending_main_decision');
    } finally {
      db.close();
    }
  });
});
