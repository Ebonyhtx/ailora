import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError, type SopSpec } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  BUILT_IN_SOPS,
  BoundedReactRunner,
  BuiltInRunWorker,
  ConcurrentRunPool,
  RoutineScheduler,
  RouterSignalBus,
  RunStore,
  SopDagRunner,
  computeNextCronTimestamp,
  describeCronScheduleZh,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
  orderSopSteps,
  verifySopDagAcyclic,
} from '../orchestrator/index.js';
import { SealedVault } from '../vault/index.js';

describe('apps/server Durable Orchestrator (RunStore, SOP/DAG, Watchdog, Scheduler)', () => {
  it('spawns idempotent runs, validates SOP DAG cycles, handles HumanGate pause/resume, and trips circuit breaker at 3', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const gate = new ApprovalGate(db);

      // Cycle detection in SOP DAG
      const cyclicSop: SopSpec = {
        schema_version: '1.0',
        sop_id: 'sop.test.cycle',
        title: 'Cyclic',
        description: 'Invalid cyclic SOP',
        constraints: { max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        steps: [
          {
            step_id: 'step_a',
            name: 'A',
            capability: 'http.get',
            depends_on: ['step_b'],
            idempotency_key_template: '{run_id}:{step_id}',
            fallback_to_bounded_react: false,
          },
          {
            step_id: 'step_b',
            name: 'B',
            capability: 'http.get',
            depends_on: ['step_a'],
            idempotency_key_template: '{run_id}:{step_id}',
            fallback_to_bounded_react: false,
          },
        ],
      };
      expect(() => orderSopSteps(cyclicSop)).toThrowError(AiloraError);

      // Valid 2-step SOP with HumanGate on step 2
      const validSop: SopSpec = {
        schema_version: '1.0',
        sop_id: 'sop.digest.daily',
        title: 'Daily Digest',
        description: 'Collect items then send digest',
        constraints: { max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        steps: [
          {
            step_id: 'send_digest',
            name: 'Send Digest',
            capability: 'email',
            depends_on: ['collect_items'],
            idempotency_key_template: '{run_id}:{step_id}',
            human_gate: { required: true, risk_tier: 'medium', use_case: 'send_digest' },
            fallback_to_bounded_react: false,
          },
          {
            step_id: 'collect_items',
            name: 'Collect Items',
            capability: 'rss',
            depends_on: [],
            idempotency_key_template: '{run_id}:{step_id}',
            fallback_to_bounded_react: false,
          },
        ],
      };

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

      const runner = new SopDagRunner(db, store, gate);
      const executedSteps: string[] = [];

      // First execution runs collect_items cleanly, then pauses at HumanGate before send_digest
      const paused = await runner.execute({
        runId: spawned1.run.id,
        spec: validSop,
        stepExecutor: async ({ step }) => {
          executedSteps.push(step.step_id);
          return {
            step_id: step.step_id,
            attempt: 1,
            status: 'succeeded',
            summary: `Executed ${step.step_id}`,
            outputs: { items: 3 },
            artifacts: [],
          };
        },
      });
      expect(paused.status).toBe('awaiting_approval');
      expect(paused.awaitingApprovalId).toBeDefined();
      expect(executedSteps).toEqual(['collect_items']);

      // Approve and resume: collect_items idempotency skips re-execution, runs only send_digest
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
           VALUES ('dev-1', 'Web', 'web', 'pk', 'th-1', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run();
      });
      gate.decideApproval(paused.awaitingApprovalId!, {
        decision: 'approve',
        decided_by_device_id: 'dev-1',
      });

      const finished = await runner.execute({
        runId: spawned1.run.id,
        spec: validSop,
        approvedGateIdsByStep: { send_digest: paused.awaitingApprovalId! },
        stepExecutor: async ({ step }) => {
          executedSteps.push(step.step_id);
          return {
            step_id: step.step_id,
            attempt: 1,
            status: 'succeeded',
            summary: `Sent ${step.step_id}`,
            outputs: { sent: true },
            artifacts: [],
          };
        },
      });
      expect(finished.status).toBe('completed');
      expect(executedSteps).toEqual(['collect_items', 'send_digest']);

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

  it('executes BoundedReactRunner with milestone verification and enforces Watchdog & Cron Scheduler', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-react-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('react-test-master-key-1234');

      let modelCallCount = 0;
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'planner',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'verifier',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.2,
              outputCostPer1M: 0.4,
            },
          ],
        },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              modelCallCount += 1;
              if (route.modelId === 'verifier') {
                return {
                  content: [{ type: 'text', text: 'PASS' }],
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              const payload =
                modelCallCount === 1
                  ? JSON.stringify({
                      action: 'tool_call',
                      capability: 'search',
                      thought: 'Check status first',
                      args: { q: 'ailora' },
                    })
                  : JSON.stringify({
                      action: 'finish',
                      summary: 'Completed lookup cleanly.',
                    });
              return {
                content: [{ type: 'text', text: payload }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 100, noCache: 80, cacheRead: 20, cacheWrite: 0 },
                  outputTokens: { total: 30, text: 30, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'react-1',
        trace_id: 'tr-react-1',
        thread_id: 'thread_main',
        session_key: 'ailora:web:u1',
        title: 'Explore topic',
        intent: 'Run search then summarize',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 5, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;

      const reactRunner = new BoundedReactRunner(db, store, gateway);
      const outcome = await reactRunner.execute({
        runId: run.id,
        traceId: 'tr-react-1',
        systemPrompt: 'Plan calmly',
        goalPrompt: 'Summarize status',
        verifyMilestone: true,
        dispatchTool: async ({ round }) => ({
          step_id: `r${round}`,
          attempt: 1,
          status: 'succeeded',
          summary: 'Found green CI status',
          outputs: { green: true },
          artifacts: [],
        }),
      });
      expect(outcome.run.status).toBe('completed');
      expect(outcome.summary).toBe('Completed lookup cleanly.');
      expect(outcome.roundsExecuted).toBe(2);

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

  it('processes RouterSignalBus priority lanes/dedup/drop, verifies SOP DAGs, and bounds ConcurrentRunPool steers', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-pool-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const bus = new RouterSignalBus(db);

      // 1. RouterSignalBus priority + dedup + 3x fail -> dropped
      const bgId = bus.enqueue({
        lane: 'background',
        sourceLayer: 'attention',
        signalType: 'att.note',
        dedupKey: 'dedup:bg',
        payload: { seq: 1 },
        nowIso: '2026-12-12T08:00:00.000Z',
      });
      const bgDedupId = bus.enqueue({
        lane: 'background',
        sourceLayer: 'attention',
        signalType: 'att.note',
        dedupKey: 'dedup:bg',
        payload: { seq: 2 },
        nowIso: '2026-12-12T08:00:00.500Z',
      });
      expect(bgDedupId).toBe(bgId);

      const normId = bus.enqueue({
        lane: 'normal',
        sourceLayer: 'watch',
        signalType: 'watch.stalled',
        payload: { note: 'slow' },
        nowIso: '2026-12-12T08:00:01.000Z',
      });
      const urgentId = bus.enqueue({
        lane: 'urgent',
        sourceLayer: 'chat',
        signalType: 'worker.steer',
        threadId: 'thread_main',
        payload: { instruction: 'change angle' },
        nowIso: '2026-12-12T08:00:02.000Z',
      });

      const firstClaim = bus.claimNext('2026-12-12T08:00:03.000Z');
      expect(firstClaim?.id).toBe(urgentId);
      bus.ack(urgentId);

      const secondClaim = bus.claimNext('2026-12-12T08:00:03.000Z');
      expect(secondClaim?.id).toBe(normId);
      expect(bus.fail(normId, 'err 1', 0)).toBe('pending');
      bus.claimNext(new Date(Date.now() + 60_000).toISOString());
      expect(bus.fail(normId, 'err 2', 0)).toBe('pending');
      bus.claimNext(new Date(Date.now() + 120_000).toISOString());
      expect(bus.fail(normId, 'err 3', 0)).toBe('dropped');

      // 2. SOP DAGs remain acyclic for scheduled and explicit runs
      for (const s of BUILT_IN_SOPS) {
        expect(verifySopDagAcyclic(s.spec)).toBe(true);
      }

      // 3. ConcurrentRunPool maxConcurrency=2 + parked steer + interrupt/resume + completion signal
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

      pool.parkSteer(runIds[0]!, 'prefer concise output');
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
      // not leave a second, permanently pending `attention.run_completed` signal behind.
      const attSignalCount = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM router_signals WHERE run_id = ? AND signal_type = 'attention.run_completed'",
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
      const worker = new BuiltInRunWorker(db, store, gateway, undefined, { dataDir: dir });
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
      expect(
        reminderMsgs.some(
          (m) =>
            m.content_json.includes('attachments') && m.content_json.includes('lib_reminder_probe'),
        ),
      ).toBe(true);

      // Reminder phrasing no longer goes through a phrase router: the conversational
      // model decides to call `manage_commitment`, while timed routines run durably.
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
        sopId: 'sop.agent.task',
        nextRunAtIso: '2026-12-14T02:00:00.000Z',
        nowMs: tInit,
        config: {
          kind: 'agent',
          permission_mode: 'ask',
          goal_id: 'gol_watch_1',
          intent: '巡检主干最新构建状态并汇总异常',
          target_thread_id: 'thread_main',
        },
      });
      expect(rtn.goal_id).toBe('gol_watch_1');
      expect(rtn.thread_id).toBe('thread_main');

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
      expect(spawnedLinkRow).toEqual({
        routine_id: rtn.id,
        goal_id: 'gol_watch_1',
        thread_id: 'thread_main',
      });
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
      const worker = new BuiltInRunWorker(db, store, fakeGateway, undefined, { dataDir: dir });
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
      const slotState: { worker?: BuiltInRunWorker } = {};
      const worker = new BuiltInRunWorker(db, store, fakeGateway, undefined, {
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

  it('reports verified Collection and app-preview evidence without inventing delivery-group claims for mixed or workspace deliverables', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-accept-evidence-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const worker = new BuiltInRunWorker(db, store, {} as ModelGateway, undefined, {
        dataDir: dir,
      });
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'accept-evidence-mixed',
        trace_id: 'tr-accept-evidence',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '混合产物',
        intent: '交付报告、应用和草稿',
        acceptance_criteria: ['交付完整'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      const nowIso = new Date().toISOString();
      mkdirSync(join(dir, 'library'), { recursive: true });
      mkdirSync(join(dir, 'tasks', run.id), { recursive: true });
      writeFileSync(join(dir, 'library', 'lib_report.md'), '# 报告\n\n正文内容。\n', 'utf8');
      writeFileSync(
        join(dir, 'library', 'lib_app.html'),
        '<html><body><h1>应用</h1></body></html>',
        'utf8',
      );
      writeFileSync(
        join(dir, 'library', 'lib_app2.html'),
        '<html><body><h1>应用二</h1></body></html>',
        'utf8',
      );
      writeFileSync(join(dir, 'tasks', run.id, 'notes.md'), '# 草稿\n\n仅在工作区。\n', 'utf8');
      const longScript = `${'const line = "hello";\n'.repeat(650)}console.log("END_MARKER");\n`;
      writeFileSync(join(dir, 'tasks', run.id, 'script.mjs'), longScript, 'utf8');
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
        ).run(
          'lib_report',
          run.id,
          '报告.md',
          'markdown',
          'text/markdown',
          'a'.repeat(64),
          'library/lib_report.md',
          32,
          nowIso,
        );
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
        ).run(
          'lib_app',
          run.id,
          '小应用',
          'html_preview',
          'text/html',
          'b'.repeat(64),
          'library/lib_app.html',
          43,
          nowIso,
        );
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
        ).run(
          'lib_app2',
          run.id,
          '小应用二',
          'html_preview',
          'text/html',
          'c'.repeat(64),
          'library/lib_app2.html',
          44,
          nowIso,
        );
        db.prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
             config_json, created_at, updated_at
           ) VALUES ('brd_test', 'test-app', '测试应用', 'app', 'html_app', 1, 0, 'lib_app', '{}', ?, ?)`,
        ).run(nowIso, nowIso);
        db.prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
             config_json, created_at, updated_at
           ) VALUES ('brd_test2', 'test-app-2', '测试应用二', 'app', 'html_app', 1, 1, 'lib_app2', '{}', ?, ?)`,
        ).run(nowIso, nowIso);
      });
      const collectExcerpts = (
        worker as unknown as {
          collectAcceptanceDeliverableExcerpts: (
            runId: string,
            workspaceSubdir: string,
            artifacts: readonly {
              path: string;
              title: string;
              artifactKind: string;
              mimeType: string;
              libraryItemId?: string;
            }[],
          ) => Array<{ title: string; text: string; evidence?: string }>;
        }
      ).collectAcceptanceDeliverableExcerpts.bind(worker);
      const excerpts = collectExcerpts(run.id, `tasks/${run.id}`, [
        {
          path: 'report.md',
          title: '报告.md',
          artifactKind: 'markdown',
          mimeType: 'text/markdown',
          libraryItemId: 'lib_report',
        },
        {
          path: 'app.html',
          title: '小应用',
          artifactKind: 'html_preview',
          mimeType: 'text/html',
          libraryItemId: 'lib_app',
        },
        {
          path: 'app2.html',
          title: '小应用二',
          artifactKind: 'html_preview',
          mimeType: 'text/html',
          libraryItemId: 'lib_app2',
        },
        {
          path: 'notes.md',
          title: '草稿.md',
          artifactKind: 'markdown',
          mimeType: 'text/markdown',
        },
      ]);
      const report = excerpts.find((e) => e.title === '报告.md');
      const app = excerpts.find((e) => e.title === '小应用');
      const app2 = excerpts.find((e) => e.title === '小应用二');
      const notes = excerpts.find((e) => e.title === '草稿.md');
      expect(report?.evidence).toContain('Collection: stored and visible as "报告.md".');
      expect(report?.evidence).toContain(
        "Host delivery: shown as the run's single delivery-group card.",
      );
      expect(app?.evidence).toContain('Shown as an app preview for "测试应用".');
      expect(app2?.evidence).toContain('Shown as an app preview for "测试应用二".');
      expect(app?.evidence ?? '').not.toMatch(/delivery group/i);
      expect(app2?.evidence ?? '').not.toMatch(/delivery group/i);
      expect(notes?.evidence).toBe(
        'Collection: not clearly published (file present in run workspace only).',
      );
      const scriptExcerpts = collectExcerpts(run.id, `tasks/${run.id}`, [
        {
          path: 'script.mjs',
          title: 'script.mjs',
          artifactKind: 'file',
          mimeType: 'text/javascript',
        },
      ]);
      const script = scriptExcerpts.find((e) => e.title === 'script.mjs');
      expect(script?.evidence).toBe(
        'Collection: not clearly published (file present in run workspace only).',
      );
      expect(script?.text).toContain('摘录裁剪');
      expect(script?.text).toContain('END_MARKER');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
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

describe('ADR-0040 run-creation role and depth enforcement', () => {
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

  it('persists agent_role/parent_run_id and enforces closed dispatch edges and depth <= 2', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const roots = store.spawnRun(baseCommand('role_root_worker'));
      expect(roots.run.agent_role).toBe('worker');
      expect(roots.run.parent_run_id).toBeNull();

      const coordinator = store.spawnRun(
        baseCommand('role_root_coord', { agent_role: 'coordinator' }),
      );
      expect(coordinator.run.agent_role).toBe('coordinator');
      expect(coordinator.run.parent_run_id).toBeNull();

      const childWorker = store.spawnRun(
        baseCommand('role_child_worker', {
          parent_run_id: coordinator.run.id,
          agent_role: 'worker',
        }),
      );
      expect(childWorker.run.agent_role).toBe('worker');
      expect(childWorker.run.parent_run_id).toBe(coordinator.run.id);
      expect(childWorker.run.worker_role).toBe('subagent');

      const childVerifier = store.spawnRun(
        baseCommand('role_child_verifier', {
          parent_run_id: coordinator.run.id,
          agent_role: 'verifier',
        }),
      );
      expect(childVerifier.run.agent_role).toBe('verifier');
      expect(childVerifier.run.parent_run_id).toBe(coordinator.run.id);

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

      // Worker and verifier may never spawn, and coordinator may not spawn coordinator.
      expectRejected(
        () => store.spawnRun(baseCommand('role_worker_child', { parent_run_id: roots.run.id })),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_verifier_child', {
              parent_run_id: childVerifier.run.id,
              agent_role: 'worker',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_coord_child_coord', {
              parent_run_id: coordinator.run.id,
              agent_role: 'coordinator',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|not permitted|denied/,
      );

      // Depth > 2: simulate a malformed depth-2 coordinator row, then reject its child.
      const deepId = 'run_malformed_depth2_coord';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'k_malformed_depth2', 'tr_deep', 'Depth 2 coord', 'react', 'running', 'coordinator', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(deepId, coordinator.run.id);
      });
      expectRejected(
        () =>
          store.spawnRun(
            baseCommand('role_depth3_child', {
              parent_run_id: deepId,
              agent_role: 'worker',
            }),
          ),
        /ERR_AUTH_FORBIDDEN|depth/i,
      );

      // `main` is a Turn role, never a Run role.
      expectRejected(
        () => store.spawnRun(baseCommand('role_main_invalid', { agent_role: 'main' })),
        /ERR_VALIDATION|Invalid SpawnRunCommand/,
      );

      // Built-in SOP runs are worker-role only (no coordinator/verifier SOP fast path).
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
              parent_run_id: coordinator.run.id,
            }),
          ),
        /ERR_VALIDATION|Built-in SOP/,
      );
    } finally {
      db.close();
    }
  });
});
