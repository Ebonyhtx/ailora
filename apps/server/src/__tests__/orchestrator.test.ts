import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError, type SopSpec } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  BoundedReactRunner,
  RoutineScheduler,
  RunStore,
  SopDagRunner,
  computeNextCronTimestamp,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
  orderSopSteps,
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
});
