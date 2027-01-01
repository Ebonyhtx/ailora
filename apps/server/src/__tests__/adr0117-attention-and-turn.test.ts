import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { AILORA_SELF_KNOWLEDGE_CONTRACT } from '../interaction/agent-core.js';
import { MainTurnRouter, RealtimeWsHub } from '../interaction/index.js';
import { ModelGateway, type TierCatalog } from '../llm/index.js';
import { retirePendingHandoffsForRun } from '../orchestrator/run-worker/handoff.js';
import { RunStore, RunWorker } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  prepareLookCandidates,
  runHeartbeatWake,
  type HeartbeatGateway,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { generateBoardHtmlDetailed } from '../worker/skills/interactive-app.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

function setupDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
  ).run();
  return db;
}

function stubHeartbeatGateway(decision: string): {
  gateway: HeartbeatGateway;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const gateway = {
    isTierReady: () => true,
    generateText: async (req: Record<string, unknown>) => {
      calls.push(req);
      return {
        text: decision,
        costUsd: 0.0001,
        provider: 'fake',
        model: 'fake-model',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        latencyMs: 3,
      };
    },
  } as unknown as HeartbeatGateway;
  return { gateway, calls };
}

function seedRunWithPendingHandoff(
  db: ReturnType<typeof setupDb>,
  options: {
    readonly key: string;
    readonly handoffId: string;
    readonly title: string;
    readonly runStatus: 'completed' | 'cancelled' | 'failed' | 'escalated' | 'running';
    readonly envelopeStatus?: string;
    readonly validUntilIso?: string | null;
    readonly nowIso: string;
  },
) {
  const store = new RunStore(db);
  const run = store.spawnRun(
    {
      schema_version: '1.0',
      idempotency_key: `adr0117:${options.key}`,
      trace_id: `tr_adr0117_${options.key}`,
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: options.title,
      intent: options.title,
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 4, max_cost_usd: 0.5, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
    },
    options.nowIso,
  ).run;
  db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?').run(
    options.runStatus,
    options.nowIso,
    run.id,
  );
  const freshness =
    options.validUntilIso === null
      ? {}
      : {
          produced_at: options.nowIso,
          valid_until:
            options.validUntilIso ??
            new Date(Date.parse(options.nowIso) + 24 * 60 * 60 * 1000).toISOString(),
          sources: [run.id],
        };
  const structured = JSON.stringify({
    handoff_id: options.handoffId,
    run_id: run.id,
    role: 'worker',
    status: options.envelopeStatus ?? 'completed',
    brief: {
      goal: options.title,
      constraints: [],
      expected_deliverables: [],
      acceptance_criteria: [],
      workspace_ref: `tasks/${run.id}`,
      verification_route: 'none',
      trigger_reasons: ['R-NONE-01'],
      brief_version: 1,
    },
    artifacts: [],
    acceptance_evidence: [],
    unresolved: [],
    retry: { attempt: 0, max_attempts: 10, cost_usd: 0, idempotency_keys: [] },
    resume_state: { completed_steps: [], artifacts_so_far: [] },
    internal_report_ref: 'run_context:handoff_internal_report',
    presentation_context: {
      title: options.title,
      deliverable_titles: [],
      has_deliverables: false,
      is_interactive_app: false,
      user_safe_notes: [],
    },
  });
  db.prepare(
    `INSERT INTO subagent_handoffs (
       handoff_id, run_id, parent_run_id, thread_id, structured_json,
       presentation_title, presentation_text, content_hash, envelope_status, acceptance,
       freshness_json, suggested_delivery, decision, delivery_status, created_at, updated_at
     ) VALUES (?, ?, NULL, 'thread_main', ?, ?, ?, ?, ?, 'passed', ?, 'digest', 'pending', 'pending', ?, ?)`,
  ).run(
    options.handoffId,
    run.id,
    structured,
    options.title,
    `整理完成：${options.title}`,
    `hash_${options.handoffId}`,
    options.envelopeStatus ?? 'completed',
    JSON.stringify(freshness),
    options.nowIso,
    options.nowIso,
  );
  return run;
}

describe('ADR-0117 permanent attention dismissal & orphan handoff retirement', () => {
  it('dismissUnread overwrites model_digest with user_read, retires subagent_handoffs, and prevents 24h+ resurrection', async () => {
    const db = setupDb();
    try {
      const day1WakeMs = Date.parse('2026-12-30T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const day1Iso = new Date(day1WakeMs).toISOString();
      const run = seedRunWithPendingHandoff(db, {
        key: 'zombie-handoff',
        handoffId: 'hnd_zombie_1',
        title: '周报汇总',
        runStatus: 'completed',
        nowIso: day1Iso,
      });

      const gate = new AttentionGate(db);
      const stub = stubHeartbeatGateway('{"decision":"digest","reason":"worth_noting"}');
      const firstWake = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: day1WakeMs,
      });

      expect(firstWake.decision).toBe('digest');
      expect(firstWake.surface_target).toBe('digest');
      expect(firstWake.attention_id).toBeTruthy();

      const beforeDismiss = db
        .prepare(
          'SELECT kind, ref_id, dedupe_key, suppressed_reason, resolved_at FROM attention_queue WHERE id = ?',
        )
        .get(firstWake.attention_id) as {
        kind: string;
        ref_id: string;
        dedupe_key: string;
        suppressed_reason: string | null;
        resolved_at: string | null;
      };
      expect(beforeDismiss).toEqual({
        kind: 'run_alert',
        ref_id: run.id,
        dedupe_key: 'heartbeat:handoff:hnd_zombie_1',
        suppressed_reason: 'model_digest',
        resolved_at: null,
      });

      // User clicks dismiss / read -> must overwrite 'model_digest' with 'user_read' and retire handoff.
      const dismissIso = '2026-12-30T01:05:00.000Z';
      const dismissed = gate.dismissUnread({ id: firstWake.attention_id! }, dismissIso);
      expect(dismissed.dismissed).toBe(1);
      expect(dismissed.dismissed_ids).toEqual([firstWake.attention_id]);

      const afterDismiss = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(firstWake.attention_id) as {
        resolved_at: string | null;
        suppressed_reason: string | null;
      };
      expect(afterDismiss).toEqual({
        resolved_at: dismissIso,
        suppressed_reason: 'user_read',
      });

      const handoffAfter = db
        .prepare(
          'SELECT decision, delivery_status, decided_at FROM subagent_handoffs WHERE handoff_id = ?',
        )
        .get('hnd_zombie_1') as {
        decision: string;
        delivery_status: string;
        decided_at: string | null;
      };
      expect(handoffAfter).toEqual({
        decision: 'skip',
        delivery_status: 'archive',
        decided_at: dismissIso,
      });

      // Also seed a failed_run digest reminder, dismiss it with 'user_dismissed', then advance 25h.
      const failedStore = new RunStore(db);
      const failedRun = failedStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'adr0117:failed-permanent',
          trace_id: 'tr_adr0117_failed_perm',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '抓取行业数据',
          intent: '抓取行业数据',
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
        day1Iso,
      ).run;
      db.prepare("UPDATE runs SET status = 'failed', updated_at = ? WHERE id = ?").run(
        day1Iso,
        failedRun.id,
      );

      const noonWakeMs = Date.parse('2026-12-30T05:00:00.000Z'); // 13:00 Asia/Shanghai
      const secondWake = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: noonWakeMs,
      });
      expect(secondWake.decision).toBe('digest');
      expect(secondWake.candidate_kind).toBe('failed_run');

      const dismissedFailed = gate.dismissUnread(
        { all: true },
        '2026-12-30T05:05:00.000Z',
        'user_dismissed',
      );
      expect(dismissedFailed.dismissed).toBe(1);
      const failedAttRow = db
        .prepare('SELECT suppressed_reason FROM attention_queue WHERE id = ?')
        .get(secondWake.attention_id) as { suppressed_reason: string };
      expect(failedAttRow.suppressed_reason).toBe('user_dismissed');

      // Advance >24h (well past 6h cooldown) and clear heartbeat_state_v1 cooldown map to prove
      // permanent DB-backed suppression prevents any resurrection.
      const totalBeforeResurrectCheck = (
        db.prepare('SELECT COUNT(*) AS cnt FROM attention_queue').get() as { cnt: number }
      ).cnt;
      const callsBefore = stub.calls.length;
      db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();

      const nextDayWakeMs = Date.parse('2026-12-31T05:00:00.000Z'); // +24h from noon wake, +28h from day1
      const resurrectWake = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: nextDayWakeMs,
      });
      expect(resurrectWake.decision).toBe('silent');
      expect(resurrectWake.reason).toBe('no_candidates');
      expect(stub.calls.length).toBe(callsBefore);
      const totalAfterResurrectCheck = (
        db.prepare('SELECT COUNT(*) AS cnt FROM attention_queue').get() as { cnt: number }
      ).cnt;
      expect(totalAfterResurrectCheck).toBe(totalBeforeResurrectCheck);
    } finally {
      db.close();
    }
  });

  it('filters expired, blocked_needs_user, cancelled, and failed run handoffs while emitting refId=run_id and kind=run_alert for valid pending handoffs', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse('2026-12-30T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const nowIso = new Date(nowMs).toISOString();
      const createdRecentlyIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

      // 1. Expired freshness_json.valid_until
      seedRunWithPendingHandoff(db, {
        key: 'expired-handoff',
        handoffId: 'hnd_expired',
        title: '已过期简报',
        runStatus: 'completed',
        validUntilIso: new Date(nowMs - 60_000).toISOString(),
        nowIso: createdRecentlyIso,
      });
      // 2. blocked_needs_user envelope_status
      seedRunWithPendingHandoff(db, {
        key: 'blocked-handoff',
        handoffId: 'hnd_blocked',
        title: '待确认任务',
        runStatus: 'completed',
        envelopeStatus: 'blocked_needs_user',
        nowIso: createdRecentlyIso,
      });
      // 3. cancelled envelope_status
      seedRunWithPendingHandoff(db, {
        key: 'env-cancelled-handoff',
        handoffId: 'hnd_env_cancelled',
        title: '已取消交接',
        runStatus: 'completed',
        envelopeStatus: 'cancelled',
        nowIso: createdRecentlyIso,
      });
      // 4. Orphan handoff whose run is cancelled
      seedRunWithPendingHandoff(db, {
        key: 'run-cancelled-handoff',
        handoffId: 'hnd_run_cancelled',
        title: '取消运行的残留',
        runStatus: 'cancelled',
        nowIso: createdRecentlyIso,
      });
      // 5. Orphan handoff whose run is failed (make updated_at older than 48h so failed_run
      //    doesn't compete as a separate candidate, isolating the pending_handoff filter check).
      const failedOrphan = seedRunWithPendingHandoff(db, {
        key: 'run-failed-handoff',
        handoffId: 'hnd_run_failed',
        title: '失败运行的残留',
        runStatus: 'failed',
        nowIso: createdRecentlyIso,
      });
      db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(
        '2026-12-20T00:00:00.000Z',
        failedOrphan.id,
      );
      // 6. Orphan handoff whose run is escalated (terminal state)
      const escalatedOrphan = seedRunWithPendingHandoff(db, {
        key: 'run-escalated-handoff',
        handoffId: 'hnd_run_escalated',
        title: '已升级运行的残留',
        runStatus: 'escalated',
        nowIso: createdRecentlyIso,
      });
      db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(
        '2026-12-20T00:00:00.000Z',
        escalatedOrphan.id,
      );
      // 7. Valid pending handoff with future valid_until
      const validRun = seedRunWithPendingHandoff(db, {
        key: 'valid-handoff',
        handoffId: 'hnd_valid',
        title: '有效调研报告',
        runStatus: 'completed',
        validUntilIso: new Date(nowMs + 12 * 60 * 60 * 1000).toISOString(),
        nowIso: createdRecentlyIso,
      });

      const gate = new AttentionGate(db);
      const stub = stubHeartbeatGateway('{"decision":"notify","reason":"ready_for_user"}');
      const wake = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs });

      expect(wake.decision).toBe('notify');
      expect(wake.candidate_kind).toBe('pending_handoff');
      expect(wake.candidate_key).toBe('handoff:hnd_valid');
      expect(wake.attention_id).toBeTruthy();

      const attRow = db
        .prepare('SELECT kind, ref_id, dedupe_key, title FROM attention_queue WHERE id = ?')
        .get(wake.attention_id) as {
        kind: string;
        ref_id: string;
        dedupe_key: string;
        title: string;
      };
      expect(attRow).toEqual({
        kind: 'run_alert',
        ref_id: validRun.id,
        dedupe_key: 'heartbeat:handoff:hnd_valid',
        title: '有结果待呈现：有效调研报告',
      });

      const wakeAudit = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'steward.heartbeat.wake' ORDER BY id DESC LIMIT 1",
        )
        .get() as { metadata_json: string };
      const meta = JSON.parse(wakeAudit.metadata_json) as {
        counts: { pending_handoffs: number };
      };
      expect(meta.counts.pending_handoffs).toBe(1);

      // Verify retirePendingHandoffsForRun + RunWorker lifecycle hooks retire pending handoffs
      // and resolve matching open heartbeat:handoff:* attention rows.
      const cancelRun = seedRunWithPendingHandoff(db, {
        key: 'cancel-retire',
        handoffId: 'hnd_cancel_retire',
        title: '即将取消的任务',
        runStatus: 'cancelled',
        nowIso,
      });
      const openCancelAtt = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: cancelRun.id,
        title: '有结果待呈现：即将取消的任务',
        urgency: 0.62,
        actionability: 0.66,
        preferredSurface: 'digest',
        dedupeKey: 'heartbeat:handoff:hnd_cancel_retire',
        nowIso,
      });
      const retiredCount = retirePendingHandoffsForRun(db, cancelRun.id, nowIso, 'archive');
      expect(retiredCount).toBe(1);

      const retiredHandoff = db
        .prepare('SELECT decision, delivery_status FROM subagent_handoffs WHERE handoff_id = ?')
        .get('hnd_cancel_retire') as { decision: string; delivery_status: string };
      expect(retiredHandoff).toEqual({ decision: 'skip', delivery_status: 'archive' });

      const resolvedCancelAtt = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(openCancelAtt.id) as { resolved_at: string | null; suppressed_reason: string | null };
      expect(resolvedCancelAtt.resolved_at).toBe(nowIso);
      expect(resolvedCancelAtt.suppressed_reason).toBe('run_retired');

      // Watchdog timeout failure retires pending handoff as 'expired' and resolves its attention item.
      const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0117-worker-'));
      try {
        const redactor = new SecretRedactor();
        const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
        vault.create('adr0117-worker-master-key-1234');
        const gateway = new ModelGateway({ db, vault, catalog: {} });
        const store = new RunStore(db);
        const worker = new RunWorker(db, store, gateway, undefined, { dataDir: dir });

        const timedOutRun = seedRunWithPendingHandoff(db, {
          key: 'watchdog-expired',
          handoffId: 'hnd_watchdog_exp',
          title: '超时任务',
          runStatus: 'running',
          nowIso: '2026-12-30T00:00:00.000Z',
        });
        const openWatchdogAtt = gate.evaluateAndEnqueue({
          kind: 'run_alert',
          refId: timedOutRun.id,
          title: '有结果待呈现：超时任务',
          urgency: 0.62,
          actionability: 0.66,
          dedupeKey: 'heartbeat:handoff:hnd_watchdog_exp',
          nowIso: '2026-12-30T00:05:00.000Z',
        });
        const runRow = store.requireRun(timedOutRun.id);
        worker.notifyWatchdogFailure({
          run: runRow,
          failureSummary: '任务超时停止。',
          nowIso: '2026-12-30T01:00:00.000Z',
        });
        const expiredHandoff = db
          .prepare('SELECT decision, delivery_status FROM subagent_handoffs WHERE handoff_id = ?')
          .get('hnd_watchdog_exp') as { decision: string; delivery_status: string };
        expect(expiredHandoff).toEqual({ decision: 'skip', delivery_status: 'expired' });
        const resolvedWatchdogAtt = db
          .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
          .get(openWatchdogAtt.id) as {
          resolved_at: string | null;
          suppressed_reason: string | null;
        };
        expect(resolvedWatchdogAtt.resolved_at).toBe('2026-12-30T01:00:00.000Z');
        expect(resolvedWatchdogAtt.suppressed_reason).toBe('expired');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  it('versions Watch (look) dedupeKey per latest_run_id so dismissing Day-1 silences Day-1 permanently while Day-2 triggers fresh', async () => {
    const db = setupDb();
    try {
      const day1Ms = Date.parse('2026-12-30T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const day1Iso = new Date(day1Ms).toISOString();
      db.prepare(
        `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at
         ) VALUES ('rtn_watch_1', '每日价格关注', '0 9 * * *', 'sop.agent.task', '{"intent":"检查价格变化"}',
                   'run_once', 1, ?, ?)`,
      ).run(day1Iso, day1Iso);
      db.prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, created_at, updated_at, thread_id)
         VALUES ('goal_watch_1', 'goal', NULL, '每日价格关注', 'active', ?, ?, 'thread_main')`,
      ).run(day1Iso, day1Iso);
      db.prepare("UPDATE routines SET goal_id = 'goal_watch_1' WHERE id = 'rtn_watch_1'").run();

      const store = new RunStore(db);
      const day1Run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'adr0117:watch:day1',
          trace_id: 'tr_adr0117_watch_day1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Day 1 检查',
          intent: '检查价格变化',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.25,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        day1Iso,
      ).run;
      db.prepare(
        "UPDATE runs SET status = 'completed', updated_at = ?, goal_id = 'goal_watch_1', routine_id = 'rtn_watch_1' WHERE id = ?",
      ).run(day1Iso, day1Run.id);
      prepareLookCandidates({ db, nowIso: day1Iso, timeZone: 'Asia/Shanghai' });

      const gate = new AttentionGate(db);
      // Under ADR-0124, `notify` routes through `thread_inbox` under `pending_main_decision`
      // (hidden from capsule/dismissUnread until Main replies), while `digest` surfaces a
      // user-dismissible Watch item directly in the panel.
      const stub = stubHeartbeatGateway('{"decision":"digest","reason":"watch_update"}');
      const day1Wake = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs: day1Ms });
      expect(day1Wake.decision).toBe('digest');
      expect(day1Wake.candidate_kind).toBe('look_new_information');
      expect(day1Wake.attention_id).toBeTruthy();

      const day1Att = db
        .prepare('SELECT dedupe_key FROM attention_queue WHERE id = ?')
        .get(day1Wake.attention_id) as { dedupe_key: string };
      expect(day1Att.dedupe_key).toBe(`heartbeat:look:goal_watch_1:new_information:${day1Run.id}`);

      // Dismiss Day-1 Watch reminder -> Day-1 remains permanently silenced even after state reset
      const dismissed = gate.dismissUnread(
        { id: day1Wake.attention_id! },
        '2026-12-30T01:10:00.000Z',
        'user_read',
      );
      expect(dismissed.dismissed).toBe(1);

      db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();
      const sameRunLaterMs = Date.parse('2026-12-30T05:00:00.000Z'); // 13:00 Asia/Shanghai
      const day1Repeat = await runHeartbeatWake({
        db,
        gateway: stub.gateway,
        gate,
        nowMs: sameRunLaterMs,
      });
      expect(day1Repeat.decision).toBe('silent');
      expect(day1Repeat.reason).toBe('no_candidates');

      // Day-2 new routine run completes -> fresh versioned dedupeKey triggers a new Watch reminder
      const day2Ms = Date.parse('2026-12-31T01:00:00.000Z'); // next day 09:00 Asia/Shanghai
      const day2Iso = new Date(day2Ms).toISOString();
      const day2Run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'adr0117:watch:day2',
          trace_id: 'tr_adr0117_watch_day2',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Day 2 检查',
          intent: '检查价格变化',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.25,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        day2Iso,
      ).run;
      db.prepare(
        "UPDATE runs SET status = 'completed', updated_at = ?, goal_id = 'goal_watch_1', routine_id = 'rtn_watch_1' WHERE id = ?",
      ).run(day2Iso, day2Run.id);
      prepareLookCandidates({ db, nowIso: day2Iso, timeZone: 'Asia/Shanghai' });
      db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();

      const day2Wake = await runHeartbeatWake({ db, gateway: stub.gateway, gate, nowMs: day2Ms });
      expect(day2Wake.decision).toBe('digest');
      expect(day2Wake.candidate_kind).toBe('look_new_information');
      expect(day2Wake.attention_id).toBeTruthy();
      expect(day2Wake.attention_id).not.toBe(day1Wake.attention_id);
      const day2Att = db
        .prepare('SELECT dedupe_key FROM attention_queue WHERE id = ?')
        .get(day2Wake.attention_id) as { dedupe_key: string };
      expect(day2Att.dedupe_key).toBe(`heartbeat:look:goal_watch_1:new_information:${day2Run.id}`);
    } finally {
      db.close();
    }
  });

  it('narrows retirePendingHandoff so dismissing non-handoff run_* alerts leaves pending handoffs intact while heartbeat:handoff:* and handoff:* retire exact handoffs', () => {
    const db = setupDb();
    try {
      const nowIso = '2026-12-30T02:00:00.000Z';
      const run1 = seedRunWithPendingHandoff(db, {
        key: 'narrow-retire-1',
        handoffId: 'hnd_keep_1',
        title: '调研报告 A',
        runStatus: 'completed',
        nowIso,
      });
      const run2 = seedRunWithPendingHandoff(db, {
        key: 'narrow-retire-2',
        handoffId: 'hnd_keep_2',
        title: '调研报告 B',
        runStatus: 'completed',
        nowIso,
      });

      const gate = new AttentionGate(db);

      // 1. Dismissing a non-handoff run_* alert (e.g. failed_run) MUST NOT retire pending handoffs
      const failedAlert = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: run1.id,
        title: '有后台任务中断：调研报告',
        urgency: 0.8,
        actionability: 0.8,
        preferredSurface: 'digest',
        dedupeKey: `heartbeat:run_failed:${run1.id}`,
        nowIso,
      });
      expect(gate.dismissUnread({ id: failedAlert.id }, '2026-12-30T02:01:00.000Z').dismissed).toBe(
        1,
      );

      const afterFailedDismiss = db
        .prepare(
          'SELECT handoff_id, decision, delivery_status FROM subagent_handoffs ORDER BY handoff_id ASC',
        )
        .all() as Array<{ handoff_id: string; decision: string; delivery_status: string }>;
      expect(afterFailedDismiss).toEqual([
        { handoff_id: 'hnd_keep_1', decision: 'pending', delivery_status: 'pending' },
        { handoff_id: 'hnd_keep_2', decision: 'pending', delivery_status: 'pending' },
      ]);

      // 2. Dismissing a heartbeat:handoff:hnd_keep_1 reminder (even with ref_id = run_*) retires ONLY hnd_keep_1
      const handoffAlert1 = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: run1.id,
        title: '有结果待呈现：调研报告 A',
        urgency: 0.65,
        actionability: 0.65,
        preferredSurface: 'digest',
        dedupeKey: 'heartbeat:handoff:hnd_keep_1',
        nowIso: '2026-12-30T02:02:00.000Z',
      });
      expect(
        gate.dismissUnread({ id: handoffAlert1.id }, '2026-12-30T02:03:00.000Z').dismissed,
      ).toBe(1);

      const afterH1Dismiss = db
        .prepare(
          'SELECT handoff_id, decision, delivery_status FROM subagent_handoffs ORDER BY handoff_id ASC',
        )
        .all() as Array<{ handoff_id: string; decision: string; delivery_status: string }>;
      expect(afterH1Dismiss).toEqual([
        { handoff_id: 'hnd_keep_1', decision: 'skip', delivery_status: 'archive' },
        { handoff_id: 'hnd_keep_2', decision: 'pending', delivery_status: 'pending' },
      ]);

      // 3. Dismissing a handoff:hnd_keep_2 reminder (even with ref_id = run_*) retires ONLY hnd_keep_2
      const handoffAlert2 = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: run2.id,
        title: '有结果待呈现：调研报告 B',
        urgency: 0.65,
        actionability: 0.65,
        preferredSurface: 'digest',
        dedupeKey: 'handoff:hnd_keep_2',
        nowIso: '2026-12-30T02:04:00.000Z',
      });
      expect(
        gate.dismissUnread({ id: handoffAlert2.id }, '2026-12-30T02:05:00.000Z').dismissed,
      ).toBe(1);

      const afterH2Dismiss = db
        .prepare(
          'SELECT handoff_id, decision, delivery_status FROM subagent_handoffs WHERE handoff_id = ?',
        )
        .get('hnd_keep_2') as { handoff_id: string; decision: string; delivery_status: string };
      expect(afterH2Dismiss).toEqual({
        handoff_id: 'hnd_keep_2',
        decision: 'skip',
        delivery_status: 'archive',
      });
    } finally {
      db.close();
    }
  });
});

describe('ADR-0117 multi-step main-turn prose stitching & delegate_worker receipt awareness', () => {
  function createRouterHarness(
    openStream: (
      callIndex: number,
      callOptions: Record<string, unknown>,
    ) => Promise<ReadableStream> | ReadableStream,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0117-router-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const redactor = new SecretRedactor();
    const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
    vault.create('adr0117-router-master-key-1234');
    vault.setSecret('cred://test-main', 'sk-test-main');
    const catalog: TierCatalog = {
      balanced: [
        {
          provider: 'openai',
          modelId: 'test-main',
          credentialHandle: 'cred://test-main',
          inputCostPer1M: 0.1,
          outputCostPer1M: 0.2,
        },
      ],
    };
    let callIndex = 0;
    const seenCallOptions: Array<Record<string, unknown>> = [];
    const gateway = new ModelGateway({
      db,
      vault,
      catalog,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doStream: async (options) => {
            const idx = callIndex++;
            seenCallOptions.push(options as unknown as Record<string, unknown>);
            return {
              stream: (await openStream(
                idx,
                options as unknown as Record<string, unknown>,
              )) as never,
            };
          },
        }),
    });
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const wsHub = new RealtimeWsHub(db);
    const deltas: string[] = [];
    const originalBroadcast = wsHub.broadcastFrame.bind(wsHub);
    wsHub.broadcastFrame = (frame) => {
      if (frame.kind === 'chat.delta' && frame.text) {
        deltas.push(frame.text);
      }
      originalBroadcast(frame);
    };
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir: dir,
    });
    return {
      db,
      dir,
      router,
      deltas,
      seenCallOptions,
      cleanup() {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  function extractToolResultsFromCallOptions(
    callOptions: Record<string, unknown> | undefined,
  ): Array<{ toolName: string; output: Record<string, unknown> }> {
    const prompt = Array.isArray(callOptions?.['prompt'])
      ? (callOptions['prompt'] as Array<Record<string, unknown>>)
      : [];
    const out: Array<{ toolName: string; output: Record<string, unknown> }> = [];
    for (const msg of prompt) {
      if (msg['role'] !== 'tool' || !Array.isArray(msg['content'])) continue;
      for (const part of msg['content'] as Array<Record<string, unknown>>) {
        if (part['type'] !== 'tool-result') continue;
        const rawOut = part['output'] as Record<string, unknown> | undefined;
        const value =
          rawOut && rawOut['type'] === 'json' && typeof rawOut['value'] === 'object'
            ? (rawOut['value'] as Record<string, unknown>)
            : (rawOut ?? {});
        out.push({ toolName: String(part['toolName'] ?? ''), output: value });
      }
    }
    return out;
  }

  it('inserts \\n\\n between pre-tool and post-tool prose and returns a verified spawn_subagent receipt in multi-step turns', async () => {
    const h = createRouterHarness((callIndex) => {
      if (callIndex === 0) {
        return simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: '好的，我马上去帮你做这个计时器。' },
            { type: 'text-end', id: 't1' },
            {
              type: 'tool-call',
              toolCallId: 'tc_recall_pre',
              toolName: 'recall',
              input: JSON.stringify({ scope: 'messages', query: '番茄钟' }),
            },
            {
              type: 'tool-call',
              toolCallId: 'tc_spawn_pre',
              toolName: 'spawn_subagent',
              input: JSON.stringify({
                goal: '做一个极简番茄钟微应用，支持 25 分钟倒计时开始、暂停和重置',
                template: 'worker',
              }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 18, text: 18, reasoning: 0 },
              },
            },
          ],
        }) as unknown as ReadableStream;
      }
      return simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: '已经交给台下开始做了，完成后会直接发给你。' },
          { type: 'text-end', id: 't2' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 60, noCache: 60, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 15, text: 15, reasoning: 0 },
            },
          },
        ],
      }) as unknown as ReadableStream;
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我做一个番茄钟应用',
      });
      expect(outcome.kind).toBe('direct_reply');
      const expectedText =
        '好的，我马上去帮你做这个计时器。\n\n已经交给台下开始做了，完成后会直接发给你。';
      expect(h.deltas.join('')).toBe(expectedText);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe(expectedText);

      const step1ToolResults = extractToolResultsFromCallOptions(h.seenCallOptions[1]);
      const spawnResult = step1ToolResults.find((item) => item.toolName === 'spawn_subagent');
      expect(spawnResult?.output['ok']).toBe(true);
      expect(typeof spawnResult?.output['run_id']).toBe('string');
      expect(spawnResult?.output['template']).toBe('worker');
    } finally {
      h.cleanup();
    }
  });

  it('does not insert leading \\n\\n when Step 0 is silent before spawn_subagent', async () => {
    const h = createRouterHarness((callIndex) => {
      if (callIndex === 0) {
        return simulateReadableStream({
          chunks: [
            {
              type: 'tool-call',
              toolCallId: 'tc_spawn_silent',
              toolName: 'spawn_subagent',
              input: JSON.stringify({
                goal: '做一个待办清单微应用，支持添加和勾选任务',
                template: 'worker',
              }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 0, reasoning: 0 },
              },
            },
          ],
        }) as unknown as ReadableStream;
      }
      return simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: '已经安排台下做了，做好后会发到对话里。' },
          { type: 'text-end', id: 't2' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 60, noCache: 60, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 15, text: 15, reasoning: 0 },
            },
          },
        ],
      }) as unknown as ReadableStream;
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我做一个待办清单',
      });
      expect(outcome.kind).toBe('direct_reply');
      const expectedText = '已经安排台下做了，做好后会发到对话里。';
      expect(h.deltas.join('')).toBe(expectedText);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe(expectedText);

      const step1ToolResults = extractToolResultsFromCallOptions(h.seenCallOptions[1]);
      const spawnResult = step1ToolResults.find((item) => item.toolName === 'spawn_subagent');
      expect(spawnResult?.output['ok']).toBe(true);
      expect(typeof spawnResult?.output['run_id']).toBe('string');
    } finally {
      h.cleanup();
    }
  });

  it('avoids doubling newlines when Step 0 already ends with blank lines before a tool step', async () => {
    const h = createRouterHarness((callIndex) => {
      if (callIndex === 0) {
        return simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: '先帮你查一下。\n\n' },
            { type: 'text-end', id: 't1' },
            {
              type: 'tool-call',
              toolCallId: 'tc_recall',
              toolName: 'recall',
              input: JSON.stringify({ scope: 'messages', query: '待办' }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 12, reasoning: 0 },
              },
            },
          ],
        }) as unknown as ReadableStream;
      }
      return simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: '\n暂时没有找到历史记录。' },
          { type: 'text-end', id: 't2' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 60, noCache: 60, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 15, text: 15, reasoning: 0 },
            },
          },
        ],
      }) as unknown as ReadableStream;
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我翻翻之前有没有聊过待办',
      });
      expect(outcome.kind).toBe('direct_reply');
      const expectedText = '先帮你查一下。\n\n暂时没有找到历史记录。';
      expect(h.deltas.join('')).toBe(expectedText);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe(expectedText);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0117 generated-app theme independence (server side)', () => {
  it('removes forced host DTCG parchment styling from SKILL.md and generateBoardHtmlDetailed while keeping contract boundaries', async () => {
    const skillMd = readFileSync(
      resolve(REPO_ROOT, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
      'utf8',
    );
    expect(skillMd).not.toContain('--surface-canvas');
    expect(skillMd).not.toContain('--surface-paper');
    expect(skillMd).toContain('100dvh');
    expect(skillMd).toContain('52–56px');
    expect(skillMd).toContain('4.5:1');
    expect(skillMd).toContain('--ailora-host-*');

    let capturedSystem = '';
    let capturedPrompt = '';
    const html =
      '<style>body{margin:0;min-height:100dvh;}</style><button type="button" id="go">Go</button><script>document.getElementById("go").addEventListener("click", () => { document.body.dataset.ok = "1"; });</script>';
    const fakeGateway = {
      isTierReady: () => true,
      generateText: async (req: { system?: string; prompt?: string }) => {
        capturedSystem = req.system ?? '';
        capturedPrompt = req.prompt ?? '';
        return { text: html, costUsd: 0, provider: 'test', model: 'test' };
      },
    } as unknown as ModelGateway;

    const generated = await generateBoardHtmlDetailed({
      gateway: fakeGateway,
      title: '轨道模拟器',
      purpose: '交互式太阳系轨道可视化',
      traceId: 'tr_adr0117_theme_indep',
    });
    expect(generated.ok).toBe(true);
    expect(capturedSystem).not.toContain('--surface-canvas');
    expect(capturedSystem).not.toContain('--surface-paper');
    expect(capturedSystem).toContain('100dvh');
    expect(capturedSystem).toContain('--ailora-host-*');
    expect(capturedPrompt).not.toMatch(/warm tactile/i);

    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).not.toContain('--surface-canvas');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).not.toContain('--surface-paper');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('sandboxed iframe under strict CSP');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('ground every claim in real tool receipts');
  });

  it('refines default IDENTITY.md template without parchment phrasing and never overwrites user-edited IDENTITY.md', () => {
    const db = setupDb();
    try {
      const gateway = { isTierReady: () => false } as unknown as ModelGateway;
      const steward = new MemorySteward(db, gateway);
      const projector = new IdentityAndMarkdownProjector(db, steward);

      const docs = projector.syncIdentityDocs({ displayName: 'Ailora' });
      const identity = docs.find((d) => d.doc_key === 'IDENTITY.md');
      expect(identity).toBeTruthy();
      expect(identity!.content_md).not.toContain('素笺暖灯');
      expect(identity!.content_md).not.toContain('素笺一点');
      expect(identity!.content_md).toContain('称呼：Ailora');

      // User-edited IDENTITY.md must remain untouched across later steward syncs.
      const customIdentity = '# 自述\n\n- 称呼：墨白\n- 风格：用户自定义描述\n';
      projector.reconcileUserEdit('IDENTITY.md', customIdentity);
      const afterSync = projector.syncIdentityDocs({ displayName: 'Ailora' });
      const preserved = afterSync.find((d) => d.doc_key === 'IDENTITY.md');
      expect(preserved?.last_edited_by).toBe('user');
      expect(preserved?.content_md).toBe(customIdentity);
    } finally {
      db.close();
    }
  });
});
