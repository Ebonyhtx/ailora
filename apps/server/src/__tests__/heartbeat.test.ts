import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway, type TierCatalog } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  findDueHeartbeatWindow,
  heartbeatLocalDateKey,
  nextHeartbeatDueMs,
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
    "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN', focus_mode = 'life' WHERE id = 1",
  ).run();
  return db;
}

function setPrefs(db: ReturnType<typeof setupDb>, patch: Record<string, unknown>) {
  const row = db.prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'").get() as
    { value: string } | undefined;
  const current = row
    ? (JSON.parse(row.value) as Record<string, unknown>)
    : {
        quiet_hours_enabled: true,
        quiet_hours_start: '23:00',
        quiet_hours_end: '07:30',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 3,
      };
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(JSON.stringify({ ...current, ...patch }), new Date().toISOString());
}

function resetHeartbeatState(db: ReturnType<typeof setupDb>) {
  db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();
}

function seedGoalWithCompletedRun(db: ReturnType<typeof setupDb>, nowIso: string) {
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, created_at, updated_at, thread_id)
     VALUES ('goal_hb', 'goal', NULL, '晨间整理计划', 'active', ?, ?, 'thread_main')`,
  ).run(nowIso, nowIso);
  const store = new RunStore(db);
  const run = store.spawnRun({
    schema_version: '1.0',
    idempotency_key: 'hb:run:1',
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
    "UPDATE runs SET status = 'completed', updated_at = ?, goal_id = 'goal_hb' WHERE id = ?",
  ).run(nowIso, run.id);
  prepareLookCandidates({ db, nowIso, timeZone: 'Asia/Shanghai' });
}

function seedFailedRun(db: ReturnType<typeof setupDb>, nowIso: string) {
  const store = new RunStore(db);
  const run = store.spawnRun({
    schema_version: '1.0',
    idempotency_key: 'hb:run:failed',
    trace_id: 'tr_hb_failed',
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '导出季度报表',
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

describe('Phase 3 5.4-H low-frequency heartbeat steward', () => {
  it('computes timezone/DST windows, catches up a missed window once, and schedules events', () => {
    expect(heartbeatLocalDateKey(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai')).toBe(
      '2026-12-18',
    );
    const shanghaiWindows = windowsForDay(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai', 3);
    expect(shanghaiWindows.map((w) => w.hhmm)).toEqual(['09:00', '13:00', '20:00']);
    expect(shanghaiWindows[0]?.dueAtMs).toBe(Date.parse(SHANGHAI_0900_UTC));
    const missed = findDueHeartbeatWindow(
      Date.parse('2026-12-18T05:30:00.000Z'),
      'Asia/Shanghai',
      3,
      null,
    );
    expect(missed?.hhmm).toBe('13:00');
    expect(
      findDueHeartbeatWindow(
        Date.parse('2026-12-18T05:30:00.000Z'),
        'Asia/Shanghai',
        3,
        missed?.key ?? null,
      ),
    ).toBeNull();
    expect(
      new Date(
        nextHeartbeatWindowAtMs(Date.parse(SHANGHAI_0900_UTC), 'Asia/Shanghai', 3),
      ).toISOString(),
    ).toBe('2026-12-18T05:00:00.000Z');

    // 2026-03-08 is the US spring-forward day: 09:00 local is 13:00Z (EDT), not 14:00Z.
    const nyMorning = windowsForDay(Date.parse('2026-03-08T12:00:00.000Z'), 'America/New_York', 3);
    expect(new Date(nyMorning[0]!.dueAtMs).toISOString()).toBe('2026-03-08T13:00:00.000Z');

    const db = setupDb();
    try {
      const base = Date.parse('2026-12-18T00:00:00.000Z'); // 08:00 Shanghai
      expect(nextHeartbeatDueMs(db, base)).toBe(Date.parse(SHANGHAI_0900_UTC));
      expect(
        requestHeartbeatEvent(db, { trigger: 'run_needs_attention', nowMs: base, delayMs: 15_000 }),
      ).toBe(true);
      expect(
        requestHeartbeatEvent(db, { trigger: 'run_needs_attention', nowMs: base, delayMs: 15_000 }),
      ).toBe(false);
      expect(nextHeartbeatDueMs(db, base)).toBe(base + 15_000);
      setPrefs(db, { heartbeat_enabled: false });
      expect(nextHeartbeatDueMs(db, base)).toBe(base + 60 * 60 * 1000);
      expect(requestHeartbeatEvent(db, { trigger: 'other', nowMs: base })).toBe(false);
    } finally {
      db.close();
    }
  });

  it('fails closed on every silent condition without writing attention rows', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedGoalWithCompletedRun(db, nowIso);
      const gate = new AttentionGate(db);
      const countAttention = () =>
        (db.prepare('SELECT COUNT(*) AS c FROM attention_queue').get() as { c: number }).c;

      // model unavailable
      setPrefs(db, { quiet_hours_enabled: false });
      let stub = stubGateway('{"decision":"notify","reason":"x"}', false);
      let result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.decision).toBe('silent');
      expect(result.reason).toBe('model_unavailable');
      expect(countAttention()).toBe(0);

      // model timeout / error
      resetHeartbeatState(db);
      stub = stubGateway(async () => {
        throw new Error('request timed out');
      });
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_timeout');
      expect(countAttention()).toBe(0);

      // malformed model output (prose / fence)
      resetHeartbeatState(db);
      stub = stubGateway('```json\n{"decision":"notify"}\n```');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_invalid_output');
      expect(countAttention()).toBe(0);

      // model says silent
      resetHeartbeatState(db);
      stub = stubGateway('{"decision":"silent","reason":"nothing_new"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('model_silent:nothing_new');
      expect(countAttention()).toBe(0);

      // quiet hours suppress before spending model tokens
      resetHeartbeatState(db);
      setPrefs(db, {
        quiet_hours_enabled: true,
        quiet_hours_start: '08:00',
        quiet_hours_end: '10:00',
      });
      stub = stubGateway('{"decision":"notify","reason":"x"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('quiet_hours');
      expect(stub.calls).toHaveLength(0);
      expect(countAttention()).toBe(0);

      // recent user interaction
      resetHeartbeatState(db);
      setPrefs(db, { quiet_hours_enabled: false });
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_recent', 'thread_main', 'user', '{}', ?)`,
      ).run(new Date(nowMs - 60_000).toISOString());
      stub = stubGateway('{"decision":"notify","reason":"x"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('recent_interaction');
      expect(stub.calls).toHaveLength(0);
      db.prepare("DELETE FROM messages WHERE id = 'msg_recent'").run();

      // disabled heartbeat
      resetHeartbeatState(db);
      setPrefs(db, { heartbeat_enabled: false });
      stub = stubGateway('{"decision":"notify","reason":"x"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('disabled');
      expect(stub.calls).toHaveLength(0);

      // shared daily budget exhausted
      resetHeartbeatState(db);
      setPrefs(db, { heartbeat_enabled: true, max_proactive_per_day: 3 });
      db.prepare(
        "UPDATE user_state SET interrupts_today = 3, budget_reset_date = ?, focus_mode = 'life' WHERE id = 1",
      ).run(nowIso.slice(0, 10));
      stub = stubGateway('{"decision":"notify","reason":"x"}');
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('daily_budget_exhausted');
      expect(countAttention()).toBe(0);

      // deep focus suppresses
      resetHeartbeatState(db);
      db.prepare(
        "UPDATE user_state SET interrupts_today = 0, focus_mode = 'deep_focus' WHERE id = 1",
      ).run();
      result = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });
      expect(result.reason).toBe('focus_mode');

      // every wake recorded an audit row with a decision/reason
      const audits = auditActions(db);
      expect(audits.length).toBeGreaterThanOrEqual(8);
      for (const row of audits) {
        const meta = JSON.parse(row.metadata_json) as { decision?: string; reason?: string };
        expect(meta.decision).toBe('silent');
        expect(typeof meta.reason).toBe('string');
      }
    } finally {
      db.close();
    }
  });

  it('notifies through AttentionGate with deterministic copy, uses look candidates, records audit and model_usage role', async () => {
    const db = setupDb();
    const dir = mkdtempSync(join(tmpdir(), 'ailora-heartbeat-vault-'));
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      setPrefs(db, { quiet_hours_enabled: false });
      seedGoalWithCompletedRun(db, nowIso);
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
      expect(result.surface_target).toBe('digest');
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
      expect(row.dedupe_key).toBe('heartbeat:look:goal_hb:new_information');
      expect(row.surface_target).toBe('digest');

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
      expect(meta.surface_target).toBe('digest');
      expect(meta.attention_id).toBe(result.attention_id);
      expect(meta.candidate_kind).toBe('look_new_information');
      expect(meta.model_used).toBe(true);
      expect(meta.look_prepared_at).toBeTruthy();

      // Second wake in the same window is deduped / cooldown-suppressed.
      resetHeartbeatState(db);
      const second = await runHeartbeatWake({ db, gateway, gate, nowMs });
      expect(second.decision).toBe('silent');
      expect(second.reason).toBe('no_candidates');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles event triggers with cooldown, daily cap, shared AttentionGate budget and capsule exit', async () => {
    const db = setupDb();
    try {
      const baseMs = Date.parse('2026-12-18T02:00:00.000Z'); // 10:00 Shanghai (between windows)
      const nowIso = new Date(baseMs).toISOString();
      setPrefs(db, { quiet_hours_enabled: false });
      db.prepare(
        'UPDATE user_state SET interrupts_today = 0, budget_reset_date = ? WHERE id = 1',
      ).run(nowIso.slice(0, 10));
      seedFailedRun(db, nowIso);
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
      expect(result.candidate_kind).toBe('failed_run');
      expect(result.surface_target).toBe('capsule');
      const state = readHeartbeatState(db);
      expect(state.pending_events).toHaveLength(0);
      expect(state.events_today.count).toBe(1);
      expect(state.event_cooldowns['run_needs_attention']).toBeTruthy();
      const budget = db.prepare('SELECT interrupts_today FROM user_state WHERE id = 1').get() as {
        interrupts_today: number;
      };
      expect(budget.interrupts_today).toBe(1);
      // Same trigger is blocked by cooldown while it is still active.
      expect(
        requestHeartbeatEvent(db, {
          trigger: 'run_needs_attention',
          nowMs: wakeMs + 1_000,
          delayMs: 1_000,
        }),
      ).toBe(false);

      // Event daily cap (3) suppresses even if AttentionGate budget remains.
      db.prepare('UPDATE user_state SET interrupts_today = 0 WHERE id = 1').run();
      const stateKey = 'heartbeat_state_v1';
      const current = readHeartbeatState(db);
      db.prepare('UPDATE system_meta SET value = ?, updated_at = ? WHERE key = ?').run(
        JSON.stringify({
          ...current,
          last_window_key: null,
          event_cooldowns: {},
          events_today: { date_key: heartbeatLocalDateKey(wakeMs, 'Asia/Shanghai'), count: 3 },
        }),
        nowIso,
        stateKey,
      );
      expect(
        requestHeartbeatEvent(db, { trigger: 'new_trigger', nowMs: wakeMs, delayMs: 1_000 }),
      ).toBe(true);
      const capped = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: wakeMs + 1_000,
      });
      expect(capped.reason).toBe('event_daily_cap');

      // Shared AttentionGate budget suppresses event notifications too.
      db.prepare('DELETE FROM system_meta WHERE key = ?').run(stateKey);
      db.prepare(
        'UPDATE user_state SET interrupts_today = 3, budget_reset_date = ? WHERE id = 1',
      ).run(nowIso.slice(0, 10));
      expect(
        requestHeartbeatEvent(db, { trigger: 'budget_trigger', nowMs: wakeMs, delayMs: 1_000 }),
      ).toBe(true);
      const capped2 = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: wakeMs + 1_000,
      });
      expect(capped2.reason).toBe('daily_budget_exhausted');
    } finally {
      db.close();
    }
  });
});
