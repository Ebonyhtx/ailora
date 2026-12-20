import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  BUILT_IN_SOPS,
  RunWorker,
  ConcurrentRunPool,
  RoutineScheduler,
  RouterSignalBus,
  RunStore,
  computeNextCronTimestamp,
  describeCronScheduleZh,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
} from '../orchestrator/index.js';
import { SealedVault } from '../vault/index.js';

describe('apps/server Durable Orchestrator (RunStore, built-in flows, Watchdog, Scheduler)', () => {
  it('spawns idempotent runs, validates built-in routine flows, and trips circuit breaker at 3', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);

      const cmd = {
        schema_version: '1.0' as const,
        idempotency_key: 'turn-sop-1',
        trace_id: 'tr-sop-1',
        thread_id: 'thread_main',
        session_key: 'ailora:web:u1',
        title: 'Daily Digest Run',
        intent: 'Generate morning digest',
        acceptance_criteria: ['Send approved digest'],
        mode: 'sop' as const,
        sop_id: 'sop.digest.daily',
        credential_scope: [],
        constraints: {
          max_rounds: 6,
          max_cost_usd: 1.0,
          timeout_ms: 60_000,
          durability: 'async' as const,
        },
        input_refs: [],
      };

      const spawned1 = store.spawnRun(cmd);
      const spawned2 = store.spawnRun(cmd);
      expect(spawned1.created).toBe(true);
      expect(spawned2.created).toBe(false);
      expect(spawned2.run.id).toBe(spawned1.run.id);

      // Built-in routine flows (ADR-0056) are plain sequential descriptors, not DAG specs.
      expect(BUILT_IN_SOPS.map((flow) => flow.id)).toEqual([
        'sop.digest.daily',
        'sop.review.weekly',
        'sop.library.triage',
        'sop.reminder.deliver',
      ]);
      expect(
        BUILT_IN_SOPS.map((flow) => ({
          id: flow.id,
          descriptionLength: flow.description.length > 0,
          maxCostUsd: flow.constraints.maxCostUsd,
          timeoutMs: flow.constraints.timeoutMs,
          steps: flow.steps.map((step) => [step.stepId, step.kind, step.capability]),
        })),
      ).toEqual([
        {
          id: 'sop.digest.daily',
          descriptionLength: true,
          maxCostUsd: 0.25,
          timeoutMs: 180_000,
          steps: [
            ['collect_context', 'collect', 'steward.context.read'],
            ['synthesize_digest', 'synthesize', 'llm.fast_cheap.generate'],
            ['publish_digest', 'publish', 'interaction.digest.publish'],
          ],
        },
        {
          id: 'sop.review.weekly',
          descriptionLength: true,
          maxCostUsd: 0.4,
          timeoutMs: 240_000,
          steps: [
            ['collect_week_context', 'collect', 'steward.context.read'],
            ['compose_reflection', 'synthesize', 'llm.balanced.generate'],
            ['archive_review', 'publish', 'library.markdown.save'],
          ],
        },
        {
          id: 'sop.library.triage',
          descriptionLength: true,
          maxCostUsd: 0.25,
          timeoutMs: 180_000,
          steps: [
            ['scan_items', 'collect', 'steward.context.read'],
            ['apply_triage', 'synthesize', 'library.triage.apply'],
          ],
        },
        {
          id: 'sop.reminder.deliver',
          descriptionLength: true,
          maxCostUsd: 0.1,
          timeoutMs: 60_000,
          steps: [['deliver_reminder', 'deliver', 'interaction.reminder.deliver']],
        },
      ]);

      // Incident 3-reopen circuit breaker escalates a running run
      const r2 = store.spawnRun({ ...cmd, idempotency_key: 'turn-inc-2' }).run;
      store.transitionRun(r2.id, 'running');
      expect(store.recordIncident(r2.id, 'tool', 'timeout').escalated).toBe(false);
      expect(store.recordIncident(r2.id, 'tool', 'timeout').escalated).toBe(false);
      expect(store.recordIncident(r2.id, 'tool', 'timeout').escalated).toBe(true);
      expect(store.requireRun(r2.id).status).toBe('escalated');
    } finally {
      db.close();
    }
  });

  it('enforces Watchdog & Cron Scheduler deterministically', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-scheduler-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);

      // Watchdog catches expired lease cleanly
      const stalled = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'stalled-1',
          trace_id: 'tr-stalled',
          thread_id: 'thread_main',
          session_key: 'ailora:web:u1',
          title: 'Stalled worker',
          intent: 'Should expire lease',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 3,
            max_cost_usd: 1.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-12T10:04:30.000Z',
      ).run;
      store.transitionRun(stalled.id, 'running', {
        leaseOwner: 'dead-worker',
        leaseExpiresAt: '2026-12-12T10:04:45.000Z',
        nowIso: '2026-12-12T10:04:35.000Z',
      });

      const findings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-12T10:05:00.000Z'));
      expect(findings.some((f) => f.runId === stalled.id && f.reason === 'lease_expired')).toBe(
        true,
      );
      expect(enforceWatchdogFindings(store, findings)).toBe(1);
      expect(store.requireRun(stalled.id).status).toBe('failed');

      // D2: awaiting_user checkpoints never expire or get flagged by the watchdog.
      const waiting = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'awaiting-user-1',
          trace_id: 'tr-waiting',
          thread_id: 'thread_main',
          session_key: 'ailora:web:u1',
          title: 'Waiting for human checkpoint',
          intent: 'Wait for decision',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 3,
            max_cost_usd: 1.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-12T10:00:00.000Z',
      ).run;
      store.transitionRun(waiting.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt: '2026-12-12T10:00:30.000Z',
        nowIso: '2026-12-12T10:00:05.000Z',
      });
      store.transitionRun(waiting.id, 'awaiting_user', {
        reason: 'checkpoint',
        nowIso: '2026-12-12T10:00:10.000Z',
      });
      const waitingFindings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-12T12:00:00.000Z'));
      expect(waitingFindings.some((f) => f.runId === waiting.id)).toBe(false);
      expect(
        enforceWatchdogFindings(store, [
          {
            runId: waiting.id,
            reason: 'timeout_exceeded',
            recommendedStatus: 'failed',
            detail: 'must be ignored for awaiting_user',
          },
        ]),
      ).toBe(0);
      expect(store.requireRun(waiting.id).status).toBe('awaiting_user');

      // Cron scheduler misfire skip vs run_once
      const nextDaily = computeNextCronTimestamp('@daily', Date.parse('2026-12-12T06:00:00.000Z'));
      expect(nextDaily).toBe('2026-12-12T08:00:00.000Z');
      expect(describeCronScheduleZh('0 8 * * *')).toBe('每天 08:00');
      expect(describeCronScheduleZh('30 22 * * *')).toBe('每天 22:30');
      expect(describeCronScheduleZh('0 9 * * 1')).toBe('每周一 09:00');
      expect(describeCronScheduleZh('*/15 * * * *')).toBe('每 15 分钟');
      expect(describeCronScheduleZh('@once')).toBe('仅此一次');

      const scheduler = new RoutineScheduler(db, store);
      const tInit = Date.parse('2026-12-12T06:00:00.000Z');
      scheduler.registerRoutine({
        id: 'rtn-skip',
        title: 'Skip Misfire Digest',
        cronExpr: '@hourly', // due 07:00
        sopId: 'sop.digest.daily',
        misfirePolicy: 'skip',
        nowMs: tInit,
      });
      scheduler.registerRoutine({
        id: 'rtn-run',
        title: 'Run Once Digest',
        cronExpr: '@hourly', // due 07:00
        sopId: 'sop.digest.daily',
        misfirePolicy: 'run_once',
        nowMs: tInit,
      });

      const ticks = scheduler.tickDueRoutines({
        threadId: 'thread_main',
        nowMs: Date.parse('2026-12-12T07:30:00.000Z'), // 30m late -> misfire
      });
      expect(ticks.find((t) => t.routineId === 'rtn-skip')?.skippedMisfire).toBe(true);
      expect(ticks.find((t) => t.routineId === 'rtn-skip')?.spawnedRun).toBeNull();
      expect(ticks.find((t) => t.routineId === 'rtn-run')?.spawnedRun?.sop_id).toBe(
        'sop.digest.daily',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('unifies durable steering on RouterSignalBus and bounds ConcurrentRunPool steers', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-pool-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const bus = new RouterSignalBus(db);

      // 1. RouterSignalBus is the sole durable steer transport with versioned drain.
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_steers'")
          .get(),
      ).toBeUndefined();
      const steerId = bus.enqueueSteer({
        runId: 'run_signal_test',
        threadId: 'thread_main',
        instruction: 'change angle',
        briefVersion: 2,
        nowIso: '2026-12-12T08:00:02.000Z',
      });
      const stored = db
        .prepare('SELECT lane, source_layer, signal_type, status FROM router_signals WHERE id = ?')
        .get(steerId) as {
        lane: string;
        source_layer: string;
        signal_type: string;
        status: string;
      };
      expect(stored).toEqual({
        lane: 'urgent',
        source_layer: 'chat',
        signal_type: 'worker.steer',
        status: 'pending',
      });
      const drainedSteers = bus.drainRunSteers('run_signal_test', '2026-12-12T08:00:03.000Z');
      expect(
        drainedSteers.map((s) => ({ instruction: s.instruction, briefVersion: s.briefVersion })),
      ).toEqual([{ instruction: 'change angle', briefVersion: 2 }]);
      expect(bus.drainRunSteers('run_signal_test')).toEqual([]);

      // 2. Built-in flows expose stable unique identifiers
      expect(new Set(BUILT_IN_SOPS.map((flow) => flow.id)).size).toBe(BUILT_IN_SOPS.length);

      // 2. ConcurrentRunPool maxConcurrency=2 + durable steer drain + interrupt/resume
      const pool = new ConcurrentRunPool(db, store, bus, 2);
      const runIds: string[] = [];
      for (let i = 1; i <= 3; i += 1) {
        runIds.push(
          store.spawnRun({
            schema_version: '1.0',
            idempotency_key: `pool-run-${i}`,
            trace_id: `tr-pool-${i}`,
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: `Pool Job ${i}`,
            intent: `Task ${i}`,
            acceptance_criteria: [],
            mode: 'react',
            credential_scope: [],
            constraints: {
              max_rounds: 3,
              max_cost_usd: 1.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          }).run.id,
        );
      }

      bus.enqueueSteer({
        runId: runIds[0]!,
        threadId: 'thread_main',
        instruction: 'prefer concise output',
      });
      const drained = await pool.drainOnce(async (run, helpers) => {
        store.transitionRun(run.id, 'running');
        const steers = helpers.drainSteers();
        if (run.id === runIds[0]) {
          expect(steers.map((s) => s.instruction)).toEqual(['prefer concise output']);
        }
        store.transitionRun(run.id, 'completed');
        return { summaryMd: `Finished ${run.title}` };
      });
      expect(drained).toBe(2);
      expect(store.requireRun(runIds[0]!).status).toBe('completed');
      expect(store.requireRun(runIds[2]!).status).toBe('queued');

      // Completion delivery is owned by the unified Handoff → Gate exit; the pool must
      // not leave a second, permanently pending completion signal behind.
      const attSignalCount = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM router_signals WHERE run_id = ? AND signal_type LIKE 'attention.%'",
        )
        .get(runIds[0]!) as { cnt: number };
      expect(attSignalCount.cnt).toBe(0);

      store.transitionRun(runIds[2]!, 'running');
      const paused = pool.interruptRun(runIds[2]!, 'manual_hold');
      expect(paused.status).toBe('paused');
      const resumed = pool.resumeRun(runIds[2]!, 'manual_resume');
      expect(resumed.status).toBe('running');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('aborts an active pool executor when cancelRun stops a live run', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const bus = new RouterSignalBus(db);
      const pool = new ConcurrentRunPool(db, store, bus, 1);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'cancel-run-abort',
        trace_id: 'tr-cancel-run-abort',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: 'Cancel abort test',
        intent: 'cancel abort test',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: {
          max_rounds: 3,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async',
        },
        input_refs: [],
      }).run;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let aborted = false;
      const drainPromise = pool.drainOnce(async (liveRun, helpers) => {
        store.transitionRun(liveRun.id, 'running');
        signalStarted();
        await new Promise<void>((resolve) => {
          if (helpers.abortSignal.aborted) {
            aborted = true;
            resolve();
            return;
          }
          helpers.abortSignal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {};
      }, 1);
      await started;
      pool.cancelRun(run.id);
      const stopped = store.requestExplicitStop(run.id);
      await drainPromise;
      expect(aborted).toBe(true);
      expect(stopped.status).toBe('cancelled');
      expect(store.requireRun(run.id).status).toBe('cancelled');
    } finally {
      db.close();
    }
  });

  it('triggers one-shot @once sop.reminder once in dialogue, supports timezone-aware cron, and keeps reminder phrases out of HTML builder', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-reminder-'));
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('reminder-test-key');
      const gateway = new ModelGateway({ db, vault, catalog: {} });
      const store = new RunStore(db);
      const scheduler = new RoutineScheduler(db, store);

      // Timezone-aware cron: 23:30 Asia/Shanghai (UTC+8) = 15:30 UTC
      const nextShanghai = computeNextCronTimestamp(
        '30 23 * * *',
        Date.parse('2026-12-12T10:00:00.000Z'),
        'Asia/Shanghai',
      );
      expect(nextShanghai).toBe('2026-12-12T15:30:00.000Z');

      // Register one-shot reminder due in 5 minutes (relative to now so the run never
      // looks stale against wall-clock timeout checks in long-lived test environments).
      const tDue = Date.now() - 15_000;
      const tStart = tDue - 5 * 60_000;
      const rtn = scheduler.registerRoutine({
        title: '五分钟喝水提醒',
        cronExpr: '@once',
        sopId: 'sop.reminder.deliver',
        nextRunAtIso: new Date(tDue).toISOString(),
        nowMs: tStart,
        config: {
          kind: 'reminder',
          one_shot: true,
          target_thread_id: 'thread_main',
          intent: '起来活动两分钟，喝口温水。',
          remind_at: new Date(tDue).toISOString(),
        },
      });

      const ticks = scheduler.tickDueRoutines({
        threadId: 'thread_main',
        nowMs: tDue + 2000,
      });
      expect(ticks).toHaveLength(1);
      expect(ticks[0]?.spawnedRun?.sop_id).toBe('sop.reminder.deliver');

      const disabledAfter = db
        .prepare('SELECT enabled, last_status FROM routines WHERE id = ?')
        .get(rtn.id) as {
        enabled: number;
        last_status: string;
      };
      expect(disabledAfter.enabled).toBe(0);
      expect(disabledAfter.last_status).toBe('completed');

      // Draining worker runs sop.reminder directly into thread_main with ZERO extra library files
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(0);
      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
        onPresentation: async (request) => ({
          deliverToChat: true,
          action: request.runtimeAction,
          safeSummaryKey: request.runtimeSafeSummaryKey,
          includeDeliverables: false,
          presentationText: `到点了，${request.handoff.presentation_context.title}`,
        }),
      });
      const spawnedRunId = ticks[0]?.spawnedRun?.id;
      expect(spawnedRunId).toBeTruthy();
      // A deliverable published for this run must ride on the reply as an attachment card.
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, 'markdown', 'text/markdown; charset=utf-8', ?, ?, ?, '[]', ?)`,
        ).run(
          'lib_reminder_probe',
          spawnedRunId!,
          '喝水提醒.md',
          'a'.repeat(64),
          'library/lib_reminder_probe.md',
          18,
          new Date().toISOString(),
        );
      });
      const drained = await worker.drainQueuedRuns(2);
      expect(drained).toBe(1);

      const reminderMsgs = db
        .prepare(
          "SELECT content_json FROM messages WHERE thread_id = 'thread_main' AND role = 'ailora'",
        )
        .all() as Array<{ content_json: string }>;
      expect(reminderMsgs.some((m) => m.content_json.includes('五分钟喝水提醒'))).toBe(true);
      // ADR-0041 Phase 2: reminders flow through the main exit as text-only reminders; they never
      // attach deliverable cards/attachments, even if a library item exists for the run.
      expect(
        reminderMsgs.some(
          (m) =>
            m.content_json.includes('attachments') && m.content_json.includes('lib_reminder_probe'),
        ),
      ).toBe(false);

      // Reminder phrasing no longer goes through a phrase router: the conversational
      // model decides to call `manage_commitment`, while timed routines run durably.
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('delivers Goal-linked built-in SOP reminders to routines.thread_id while executing inside the hidden workspace thread', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-reminder-goal-'));
    try {
      runMigrations(db);
      db.prepare(
        `INSERT INTO goals (id, kind, parent_id, title, subtitle, status, thread_id, created_at, updated_at)
         VALUES ('gol_reminder', 'goal', NULL, '提醒目标', '按时喝水', 'active', 'thread_main', ?, ?)`,
      ).run('2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z');
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('goal-reminder-test-key');
      const gateway = new ModelGateway({ db, vault, catalog: {} });
      const store = new RunStore(db);
      const scheduler = new RoutineScheduler(db, store);
      const tDue = Date.now() - 15_000;
      const rtn = scheduler.registerRoutine({
        threadId: 'thread_main',
        goalId: 'gol_reminder',
        title: '目标喝水提醒',
        cronExpr: '@once',
        sopId: 'sop.reminder.deliver',
        nextRunAtIso: new Date(tDue).toISOString(),
        nowMs: tDue - 5 * 60_000,
        config: {
          kind: 'reminder',
          one_shot: true,
          target_thread_id: 'thread_main',
          intent: '喝口温水。',
          remind_at: new Date(tDue).toISOString(),
        },
      });
      expect(rtn.thread_id).toBe('thread_main');
      const ticks = scheduler.tickDueRoutines({ threadId: 'thread_main', nowMs: tDue + 2000 });
      const run = ticks[0]?.spawnedRun;
      expect(run).toBeTruthy();
      expect(run!.thread_id).toMatch(/^thr_ws_/);
      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
        onPresentation: async (request) => ({
          deliverToChat: true,
          action: request.runtimeAction,
          safeSummaryKey: request.runtimeSafeSummaryKey,
          includeDeliverables: false,
          presentationText: `到点了，${request.handoff.presentation_context.title}`,
        }),
      });
      expect(await worker.drainQueuedRuns(1)).toBe(1);
      const mainMsgs = db
        .prepare(
          "SELECT content_json FROM messages WHERE thread_id = 'thread_main' AND role = 'ailora'",
        )
        .all() as Array<{ content_json: string }>;
      expect(mainMsgs.some((m) => m.content_json.includes('目标喝水提醒'))).toBe(true);
      const wsMsgs = db
        .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?')
        .get(run!.thread_id) as { cnt: number };
      expect(wsMsgs.cnt).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('spawns general mode=react runs for kind=agent routines and triggers manual runs cleanly', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-agent-rtn-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const scheduler = new RoutineScheduler(db, store);
      const tInit = Date.parse('2026-12-14T01:00:00.000Z');

      db.prepare(
        `INSERT INTO goals (id, kind, parent_id, title, subtitle, status, created_at, updated_at)
         VALUES ('gol_watch_1', 'tracker', NULL, '仓库每日巡检', '检查 CI 与 PR', 'active', '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
      ).run();

      const rtn = scheduler.registerRoutine({
        title: '仓库每日巡检',
        cronExpr: '@hourly',
        sopId: null,
        nextRunAtIso: '2026-12-14T02:00:00.000Z',
        nowMs: tInit,
        goalId: 'gol_watch_1',
        config: {
          kind: 'agent',
          permission_mode: 'ask',
          intent: '巡检主干最新构建状态并汇总异常',
          target_thread_id: 'thread_main',
        },
      });
      expect(rtn.goal_id).toBe('gol_watch_1');
      expect(rtn.thread_id).toBe('thread_main');
      expect(rtn.sop_id).toBeNull();

      const ticks = scheduler.tickDueRoutines({
        threadId: 'thread_main',
        nowMs: Date.parse('2026-12-14T02:01:00.000Z'),
      });
      expect(ticks).toHaveLength(1);
      const spawned = ticks[0]?.spawnedRun;
      expect(spawned?.mode).toBe('react');
      const spawnedLinkRow = db
        .prepare('SELECT routine_id, goal_id, thread_id FROM runs WHERE id = ?')
        .get(spawned!.id) as {
        routine_id: string | null;
        goal_id: string | null;
        thread_id: string;
      };
      expect(spawnedLinkRow.routine_id).toBe(rtn.id);
      expect(spawnedLinkRow.goal_id).toBe('gol_watch_1');
      expect(spawnedLinkRow.thread_id).toMatch(/^thr_ws_/);
      const spawnedWorkspaceThread = db
        .prepare('SELECT kind FROM threads WHERE id = ?')
        .get(spawnedLinkRow.thread_id) as { kind: string };
      expect(spawnedWorkspaceThread.kind).toBe('workspace');
      expect(
        (
          db.prepare('SELECT thread_id FROM routines WHERE id = ?').get(rtn.id) as {
            thread_id: string;
          }
        ).thread_id,
      ).toBe('thread_main');
      const taskMetaRow = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(spawned!.id) as { value_json: string } | undefined;
      expect(taskMetaRow).toBeTruthy();
      expect(JSON.parse(taskMetaRow!.value_json)).toMatchObject({
        routine_id: rtn.id,
        permission_mode: 'ask',
        goal_id: 'gol_watch_1',
      });

      const goalAfterTick = db
        .prepare('SELECT updated_at FROM goals WHERE id = ?')
        .get('gol_watch_1') as { updated_at: string };
      expect(goalAfterTick.updated_at).not.toBe('2026-12-14T00:00:00.000Z');

      // Manual trigger preserves scheduled next_run_at while spawning a new manual run
      const nextBeforeManual = (
        db.prepare('SELECT next_run_at FROM routines WHERE id = ?').get(rtn.id) as {
          next_run_at: string;
        }
      ).next_run_at;
      const manualRun = scheduler.triggerRoutineNow(rtn.id, {
        nowMs: Date.parse('2026-12-14T02:02:00.000Z'),
      });
      expect(manualRun.mode).toBe('react');
      expect(manualRun.idempotency_key).toContain(`routine:${rtn.id}:manual:`);
      const manualLinkRow = db
        .prepare('SELECT routine_id, goal_id FROM runs WHERE id = ?')
        .get(manualRun.id) as { routine_id: string | null; goal_id: string | null };
      expect(manualLinkRow).toEqual({ routine_id: rtn.id, goal_id: 'gol_watch_1' });
      const nextAfterManual = (
        db.prepare('SELECT next_run_at FROM routines WHERE id = ?').get(rtn.id) as {
          next_run_at: string;
        }
      ).next_run_at;
      expect(nextAfterManual).toBe(nextBeforeManual);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });
  it('pauses a built-in SOP run mid-synthesis without side effects and resumes from the checkpoint', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-sop-pause-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      let generateCalls = 0;
      let releaseFirst!: (value: { text: string }) => void;
      const firstGate = new Promise<{ text: string }>((resolve) => {
        releaseFirst = resolve;
      });
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const fakeGateway = {
        isTierReady: () => true,
        generateText: async () => {
          generateCalls += 1;
          if (generateCalls === 1) {
            signalStarted();
            return await firstGate;
          }
          return { text: '# 晨报\n\n恢复后的摘要' };
        },
      } as unknown as ModelGateway;
      const worker = new RunWorker(db, store, fakeGateway, undefined, { dataDir: dir });
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'sop_pause_test',
        trace_id: 'tr_sop_pause',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '晨报暂停测试',
        intent: 'daily digest pause resume',
        acceptance_criteria: [],
        mode: 'sop',
        sop_id: 'sop.digest.daily',
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async',
        },
        input_refs: [],
      }).run;

      const drainPromise = worker.drainQueuedRuns(1);
      await started;
      const paused = worker.getPool().interruptRun(run.id, 'user_paused');
      expect(paused.status).toBe('paused');
      releaseFirst({ text: '# 暂停前不应落盘的草稿' });
      await drainPromise;

      expect(store.requireRun(run.id).status).toBe('paused');
      expect(
        (
          db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?').get(run.id) as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
            .get(run.id) as { cnt: number }
        ).cnt,
      ).toBe(0);

      const resumed = worker.getPool().resumeRun(run.id, 'user_resumed');
      expect(resumed.status).toBe('running');
      await worker.drainQueuedRuns(1);
      expect(store.requireRun(run.id).status).toBe('completed');
      expect(generateCalls).toBe(2);
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
            .get(run.id) as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an immediately resumed SOP run intact while the interrupted executor is still unwinding', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-sop-race-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      let generateCalls = 0;
      let seenAbortSignal = false;
      let releaseFirst!: (value: { text: string }) => void;
      const firstGate = new Promise<{ text: string }>((resolve) => {
        releaseFirst = resolve;
      });
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const fakeGateway = {
        isTierReady: () => true,
        generateText: async (req: { abortSignal?: AbortSignal }) => {
          generateCalls += 1;
          if (generateCalls === 1) {
            seenAbortSignal = Boolean(req.abortSignal);
            signalStarted();
            return await firstGate;
          }
          return { text: '# 晨报\n\n竞态恢复后的摘要' };
        },
      } as unknown as ModelGateway;
      let slotCallbacks = 0;
      const slotState: { worker?: RunWorker } = {};
      const worker = new RunWorker(db, store, fakeGateway, undefined, {
        dataDir: dir,
        onSlotAvailable: () => {
          slotCallbacks += 1;
          void slotState.worker?.drainQueuedRuns(1).catch(() => undefined);
        },
      });
      slotState.worker = worker;
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'sop_resume_race_test',
        trace_id: 'tr_sop_resume_race',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '晨报立即恢复竞态测试',
        intent: 'daily digest immediate resume race',
        acceptance_criteria: [],
        mode: 'sop',
        sop_id: 'sop.digest.daily',
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async',
        },
        input_refs: [],
      }).run;

      const firstDrain = worker.drainQueuedRuns(1);
      await started;
      expect(seenAbortSignal).toBe(true);

      const paused = worker.getPool().interruptRun(run.id, 'user_paused');
      expect(paused.status).toBe('paused');
      // Resume before the old executor has unwound from its in-flight model call.
      const resumed = worker.getPool().resumeRun(run.id, 'user_resumed');
      expect(resumed.status).toBe('running');
      expect(resumed.lease_owner).toBe('resume_pending');

      // While the old controller is still registered, draining must not start a second executor.
      expect(await worker.drainQueuedRuns(1)).toBe(0);
      expect(generateCalls).toBe(1);

      releaseFirst({ text: '# 暂停前不应落盘的迟到草稿' });
      await firstDrain;
      for (let i = 0; i < 80 && store.requireRun(run.id).status !== 'completed'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(slotCallbacks).toBeGreaterThanOrEqual(1);
      expect(store.requireRun(run.id).status).toBe('completed');
      expect(generateCalls).toBe(2);
      const summary = db.prepare('SELECT summary_md FROM runs WHERE id = ?').get(run.id) as {
        summary_md: string | null;
      };
      expect(summary.summary_md ?? '').not.toContain('迟到草稿');
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
            .get(run.id) as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables a malformed due routine with an audit event and still dispatches later valid routines', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const scheduler = new RoutineScheduler(db, store);
      const nowIso = new Date().toISOString();
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, thread_id, goal_id, created_at
           ) VALUES (?, ?, ?, ?, ?, 'run_once', 1, ?, 'thread_main', NULL, ?)`,
        ).run(
          'rtn_malformed_due',
          '坏配置约定',
          '0 9 * * *',
          'sop.reminder.deliver',
          JSON.stringify({ kind: 'reminder', intent: 'bad', unknown_field: true }),
          nowIso,
          nowIso,
        );
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, thread_id, goal_id, created_at
           ) VALUES (?, ?, '0 9 * * *', 'sop.reminder.deliver', '{not-json', 'run_once', 1, ?, 'thread_main', NULL, ?)`,
        ).run('rtn_broken_json_due', '损坏 JSON 约定', nowIso, nowIso);
        db.prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
             next_run_at, thread_id, goal_id, created_at
           ) VALUES (?, ?, '@once', 'sop.reminder.deliver', ?, 'run_once', 1, ?, 'thread_main', NULL, ?)`,
        ).run(
          'rtn_valid_due',
          '正常提醒',
          JSON.stringify({
            kind: 'reminder',
            one_shot: true,
            target_thread_id: 'thread_main',
            intent: '正常提醒内容',
            remind_at: nowIso,
            time_zone: 'UTC',
          }),
          nowIso,
          nowIso,
        );
      });
      const ticks = scheduler.tickDueRoutines({
        threadId: 'thread_main',
        nowMs: Date.parse(nowIso) + 2_000,
      });
      const malformed = ticks.find((t) => t.routineId === 'rtn_malformed_due');
      const brokenJson = ticks.find((t) => t.routineId === 'rtn_broken_json_due');
      const valid = ticks.find((t) => t.routineId === 'rtn_valid_due');
      expect(malformed?.spawnedRun).toBeNull();
      expect(malformed?.errorCode).toBe('invalid_config');
      expect(brokenJson?.spawnedRun).toBeNull();
      expect(brokenJson?.errorCode).toBe('invalid_config');
      expect(valid?.spawnedRun?.thread_id).toBe('thread_main');
      const brokenRow = db
        .prepare('SELECT enabled, last_status FROM routines WHERE id = ?')
        .get('rtn_broken_json_due') as { enabled: number; last_status: string };
      expect(brokenRow.enabled).toBe(0);
      expect(brokenRow.last_status).toBe('invalid_config');
      const badRow = db
        .prepare('SELECT enabled, last_status FROM routines WHERE id = ?')
        .get('rtn_malformed_due') as { enabled: number; last_status: string };
      expect(badRow.enabled).toBe(0);
      expect(badRow.last_status).toBe('invalid_config');
      const event = db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'routine.updated' AND entity_id = 'rtn_malformed_due' ORDER BY seq DESC LIMIT 1",
        )
        .get() as { payload_json: string } | undefined;
      expect(event?.payload_json).toContain('invalid_config');
    } finally {
      db.close();
    }
  });
});

describe('ADR-0040/0047 run-creation two-layer role and depth enforcement', () => {
  const baseCommand = (key: string, overrides: Record<string, unknown> = {}) => ({
    schema_version: '1.0' as const,
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: `Role test ${key}`,
    intent: 'Exercise role and depth validation',
    acceptance_criteria: [],
    mode: 'react' as const,
    credential_scope: [],
    constraints: {
      max_rounds: 4,
      max_cost_usd: 0.5,
      timeout_ms: 60_000,
      durability: 'async' as const,
    },
    input_refs: [],
    ...overrides,
  });

  it('persists agent_role/parent_run_id and enforces closed two-layer dispatch edges and depth <= 1', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const roots = store.spawnRun(baseCommand('role_root_worker'));
      expect(roots.run.agent_role).toBe('worker');
      expect(roots.run.parent_run_id).toBeNull();

      const rootVerifier = store.spawnRun(
        baseCommand('role_root_verifier', { agent_role: 'verifier' }),
      );
      expect(rootVerifier.run.agent_role).toBe('verifier');
      expect(rootVerifier.run.parent_run_id).toBeNull();

      const expectRejected = (fn: () => unknown, pattern: RegExp) => {
        const countBefore = (
          db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }
        ).cnt;
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AiloraError);
        expect(`${(caught as AiloraError).code} ${(caught as AiloraError).message}`).toMatch(
          pattern,
        );
        const countAfter = (db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number })
          .cnt;
        expect(countAfter).toBe(countBefore);
      };

      // Workers and verifiers may never spawn; every nested dispatch is rejected at depth 1.
      expectRejected(
        () => store.spawnRun(baseCommand('role_worker_child', { parent_run_id: roots.run.id })),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_verifier_child', {
              parent_run_id: rootVerifier.run.id,
              agent_role: 'worker',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_verifier_child_verifier', {
              parent_run_id: rootVerifier.run.id,
              agent_role: 'verifier',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );

      // The retired coordinator role is rejected by protocol validation for new runs.
      expectRejected(
        () => store.spawnRun(baseCommand('role_retired_coord', { agent_role: 'coordinator' })),
        /ERR_VALIDATION|Invalid SpawnRunCommand/,
      );

      // Legacy coordinator rows can still exist in the database; new nested dispatch under them is rejected.
      const legacyCoordId = 'run_legacy_coord_parent';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', NULL, 'k_legacy_coord_parent', 'tr_legacy', 'Legacy coord', 'react', 'interrupted', 'coordinator', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(legacyCoordId);
      });
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_legacy_coord_child', {
              parent_run_id: legacyCoordId,
              agent_role: 'worker',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );

      // `main` is a Turn role, never a Run role.
      expectRejected(
        () => store.spawnRun(baseCommand('role_main_invalid', { agent_role: 'main' })),
        /ERR_VALIDATION|Invalid SpawnRunCommand/,
      );

      // Built-in SOP runs are worker-role only and root-only.
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_sop_verifier', {
              mode: 'sop',
              sop_id: 'sop.reminder.deliver',
              agent_role: 'verifier',
            }),
          ),
        /ERR_VALIDATION|Built-in SOP/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_sop_coordinator', {
              mode: 'sop',
              sop_id: 'sop.reminder.deliver',
              agent_role: 'coordinator',
            }),
          ),
        /ERR_VALIDATION|Built-in SOP/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_sop_child_worker', {
              mode: 'sop',
              sop_id: 'sop.reminder.deliver',
              agent_role: 'worker',
              parent_run_id: legacyCoordId,
            }),
          ),
        /ERR_VALIDATION|Built-in SOP/,
      );
    } finally {
      db.close();
    }
  });

  it('keeps a completed one-shot routine finished after a manual trigger', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const scheduler = new RoutineScheduler(db, store);
      const tDue = Date.now() - 5_000;
      const routine = scheduler.registerRoutine({
        title: '已完成的一次性提醒',
        cronExpr: '@once',
        sopId: 'sop.reminder.deliver',
        nextRunAtIso: new Date(tDue).toISOString(),
        nowMs: tDue - 60_000,
        config: {
          kind: 'reminder',
          one_shot: true,
          target_thread_id: 'thread_main',
          intent: '起来活动一下。',
          remind_at: new Date(tDue).toISOString(),
        },
      });
      scheduler.tickDueRoutines({ threadId: 'thread_main', nowMs: tDue + 1_000 });
      const completed = db
        .prepare('SELECT enabled, last_status FROM routines WHERE id = ?')
        .get(routine.id) as { enabled: number; last_status: string };
      expect(completed).toEqual({ enabled: 0, last_status: 'completed' });

      const triggeredAt = new Date(tDue + 2_000).toISOString();
      scheduler.triggerRoutineNow(routine.id, { nowMs: tDue + 2_000 });
      const afterManual = db
        .prepare('SELECT enabled, last_status, last_run_at FROM routines WHERE id = ?')
        .get(routine.id) as { enabled: number; last_status: string; last_run_at: string };
      expect(afterManual).toEqual({
        enabled: 0,
        last_status: 'completed',
        last_run_at: triggeredAt,
      });
    } finally {
      db.close();
    }
  });
});
