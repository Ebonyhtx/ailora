import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AiloraError, EvaluatorBudgetStateSchema } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import type { ModelRouteCandidate } from '../llm/catalog.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../worker/adapter.js';
import { BuiltinGeneralWorkerAdapter } from '../worker/builtin-agent.js';
import { createBuiltinWorkerTools } from '../worker/builtin-tools.js';
import {
  estimateMessagesTokens,
  resolveWorkerCompactionThresholds,
} from '../worker/context-compaction.js';
import {
  estimateSerializedToolsTokens,
  executeCleanRoomEvaluator,
  resolveEvaluatorToolChoice,
} from '../worker/evaluator/agent.js';
import { EvaluatorBudgetController } from '../worker/evaluator/budgets.js';

const NOW = '2026-12-31T00:00:00.000Z';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function makeDbAndDir(prefix = 'ailora-batch3-we-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

function insertRun(
  db: DatabaseSync,
  input: {
    readonly id: string;
    readonly maxCostUsd?: number;
    readonly agentRole?: 'worker' | 'verifier';
    readonly parentRunId?: string | null;
    readonly maxRounds?: number;
    readonly status?: string;
  },
): void {
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status,
       max_cost_usd, max_rounds, timeout_ms, agent_role, parent_run_id, created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, ?, 'react', ?, ?, ?, 60000, ?, ?, ?, ?)`,
  ).run(
    input.id,
    `idem_${input.id}`,
    `tr_${input.id}`,
    `Run ${input.id}`,
    input.status ?? 'running',
    input.maxCostUsd ?? 1,
    input.maxRounds ?? 12,
    input.agentRole ?? 'worker',
    input.parentRunId ?? null,
    NOW,
    NOW,
  );
}

function insertModelUsage(
  db: DatabaseSync,
  input: { readonly id: string; readonly runId: string; readonly costUsd: number },
): void {
  db.prepare(
    `INSERT INTO model_usage (
       id, run_id, plane, provider, model, input_tokens, output_tokens,
       cache_read_tokens, latency_ms, cost_usd, created_at, layer
     ) VALUES (?, ?, 'capabilities', 'anthropic', 'claude-sonnet-4-5', 100, 20, 0, 10, ?, ?, 'verifier')`,
  ).run(input.id, input.runId, input.costUsd, NOW);
}

function setTaskMeta(db: DatabaseSync, runId: string, value: Record<string, unknown>): void {
  db.prepare(
    `INSERT INTO run_context (run_id, key, value_json, updated_at)
     VALUES (?, 'task_meta', ?, ?)
     ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(runId, JSON.stringify(value), NOW);
}

function createEvaluatorFixture(options: {
  readonly gateway: ModelGateway;
  readonly maxCostUsd?: number;
  readonly content?: string;
  readonly criteria?: readonly string[];
  readonly maxRounds?: number;
}) {
  const { dir, db } = makeDbAndDir('ailora-batch3-eval-');
  const taskRootRunId = 'run_worker_root';
  const runId = 'run_eval_verify';
  insertRun(db, { id: taskRootRunId, maxCostUsd: options.maxCostUsd ?? 0 });
  insertRun(db, { id: runId, agentRole: 'verifier', maxCostUsd: options.maxCostUsd ?? 0 });

  const content = options.content ?? '# 报告\n\n这是完整可验收内容。\n';
  const contentBuffer = Buffer.from(content, 'utf8');
  const libraryId = 'lib_eval_1';
  const storagePath = 'library/report.md';
  mkdirSync(join(dir, 'library'), { recursive: true });
  writeFileSync(join(dir, storagePath), contentBuffer);
  db.prepare(
    `INSERT INTO library_items (
       id, source_run_id, title, artifact_kind, mime_type, content_hash,
       storage_path, bytes, tags_json, created_at
     ) VALUES (?, ?, 'report.md', 'markdown', 'text/markdown', ?, ?, ?, '[]', ?)`,
  ).run(
    libraryId,
    taskRootRunId,
    sha256(contentBuffer),
    storagePath,
    contentBuffer.byteLength,
    NOW,
  );

  const criteria = [...(options.criteria ?? ['内容完整'])];
  const packet = {
    goal: '核验交付报告',
    criteria,
    verification_route: 'independent_eval',
    artifacts: [
      {
        title: 'report.md',
        kind: 'markdown_document',
        mime_type: 'text/markdown',
        library_item_id: libraryId,
        path_ref: storagePath,
      },
    ],
    deterministic_evidence: [{ check_id: 'carrier.non_empty', status: 'pass' }],
  };
  setTaskMeta(db, runId, {
    evaluator_task_root_run_id: taskRootRunId,
    subject_run_id: taskRootRunId,
    verification_packet: packet,
    budget_tier: 'light',
  });
  mkdirSync(join(dir, 'tasks', runId), { recursive: true });

  const spec: WorkerTaskSpec = {
    runId,
    threadId: 'thread_main',
    traceId: 'tr_eval_batch3',
    title: 'Verify report',
    intent: '核验交付报告',
    mode: 'react',
    adapter: 'builtin',
    agentRole: 'verifier',
    inputRefs: [],
    acceptanceCriteria: criteria,
    workspaceSubdir: `tasks/${runId}`,
    maxRounds: options.maxRounds ?? 6,
    maxCostUsd: options.maxCostUsd ?? 0,
    timeoutMs: 60_000,
    metadata: {
      evaluator_task_root_run_id: taskRootRunId,
      subject_run_id: taskRootRunId,
      verification_packet: packet,
      budget_tier: 'light',
    },
  };

  const ctx: WorkerExecutionContext = {
    db,
    dataDir: dir,
    gateway: options.gateway,
    approvalGate: new ApprovalGate(db),
    abortSignal: new AbortController().signal,
    drainSteers: () => [],
  };

  return { dir, db, spec, ctx, taskRootRunId, runId };
}

describe('Batch-3 Cluster 4: worker & evaluator budgets, thinking toolChoice, and tool-schema compaction', () => {
  describe('3B Target 2: EvaluatorBudgetState unlimited (max_cost_usd <= 0) vs strict finite cap', () => {
    it('accepts nullable hard cost limits in EvaluatorBudgetStateSchema and never treats max_cost_usd = 0 as $0', () => {
      const parsedUnlimited = EvaluatorBudgetStateSchema.parse({
        tier: 'standard',
        elasticity: 1,
        reference: { calls: 80, time_ms: 480_000 },
        soft: { calls: 80, time_ms: 480_000, cost_usd: null },
        hard: { cost_usd: null, remaining_task_usd: null },
        consumed: { calls: 0, cost_usd: 0, time_ms: 0 },
      });
      expect(parsedUnlimited.hard.cost_usd).toBeNull();
      expect(parsedUnlimited.hard.remaining_task_usd).toBeNull();
      expect(
        EvaluatorBudgetStateSchema.safeParse({
          ...parsedUnlimited,
          hard: { cost_usd: -0.01, remaining_task_usd: null },
        }).success,
      ).toBe(false);

      const { db } = makeDbAndDir();
      insertRun(db, { id: 'run_unlimited_root', maxCostUsd: 0 });
      insertRun(db, { id: 'run_unlimited_eval', agentRole: 'verifier', maxCostUsd: 0 });
      setTaskMeta(db, 'run_unlimited_eval', {
        evaluator_task_root_run_id: 'run_unlimited_root',
      });

      const controller = new EvaluatorBudgetController(db, {
        runId: 'run_unlimited_eval',
        tier: 'light',
        taskRootRunId: 'run_unlimited_root',
      });
      expect(controller.stateSnapshot().hard.cost_usd).toBeNull();
      expect(controller.stateSnapshot().hard.remaining_task_usd).toBeNull();

      // Spend real money across multiple calls — unlimited root must continue, never hard_stopped.
      controller.recordToolCall();
      insertModelUsage(db, { id: 'mu_unlim_1', runId: 'run_unlimited_eval', costUsd: 1.25 });
      const decision1 = controller.check(500, 1);
      expect(decision1.action).toBe('continue');
      expect(decision1.state.hard.cost_usd).toBeNull();
      expect(decision1.state.hard.remaining_task_usd).toBeNull();
      expect(decision1.state.checkpoint.state).toBe('none');

      // Raising/clearing a previously stored 0 hard cap when root run has max_cost_usd = 0 recovers cleanly.
      const legacyZeroState = {
        ...decision1.state,
        hard: { cost_usd: 0, remaining_task_usd: 0 },
      };
      db.prepare(
        `UPDATE task_acceptance_state SET evaluator_budget_json = ? WHERE root_run_id = ?`,
      ).run(JSON.stringify(legacyZeroState), 'run_unlimited_root');
      const reloaded = new EvaluatorBudgetController(db, {
        runId: 'run_unlimited_eval',
        tier: 'light',
        taskRootRunId: 'run_unlimited_root',
      });
      const recovered = reloaded.check(800, 1);
      expect(recovered.action).toBe('continue');
      expect(recovered.state.hard.cost_usd).toBeNull();
      expect(recovered.state.hard.remaining_task_usd).toBeNull();

      // Finite hard.max_calls and hard.max_time_ms remain strictly enforced even when dollar cap is null.
      const withFiniteCalls = {
        ...recovered.state,
        hard: { cost_usd: null, remaining_task_usd: null, max_calls: 2 },
      };
      db.prepare(
        `UPDATE task_acceptance_state SET evaluator_budget_json = ? WHERE root_run_id = ?`,
      ).run(JSON.stringify(withFiniteCalls), 'run_unlimited_root');
      const callCapped = new EvaluatorBudgetController(db, {
        runId: 'run_unlimited_eval',
        tier: 'light',
        taskRootRunId: 'run_unlimited_root',
      });
      callCapped.recordToolCall();
      const callStop = callCapped.check(1_000, 2);
      expect(callStop.action).toBe('stop');
      expect(callStop.reason).toBe('hard_budget_exhausted');

      const withFiniteTime = {
        ...recovered.state,
        hard: { cost_usd: null, remaining_task_usd: null, max_time_ms: 5_000 },
      };
      db.prepare(
        `UPDATE task_acceptance_state SET evaluator_budget_json = ? WHERE root_run_id = ?`,
      ).run(JSON.stringify(withFiniteTime), 'run_unlimited_root');
      const timeCapped = new EvaluatorBudgetController(db, {
        runId: 'run_unlimited_eval',
        tier: 'light',
        taskRootRunId: 'run_unlimited_root',
      });
      const timeStop = timeCapped.check(5_000, 2);
      expect(timeStop.action).toBe('stop');
      expect(timeStop.reason).toBe('hard_budget_exhausted');
    });

    it('still strictly enforces positive max_cost_usd > 0 across recursive subtree spend', () => {
      const { db } = makeDbAndDir();
      insertRun(db, { id: 'run_capped_root', maxCostUsd: 0.1 });
      insertRun(db, { id: 'run_capped_child', parentRunId: 'run_capped_root', maxCostUsd: 0.1 });
      insertRun(db, { id: 'run_capped_eval', agentRole: 'verifier', maxCostUsd: 0.1 });
      setTaskMeta(db, 'run_capped_eval', { evaluator_task_root_run_id: 'run_capped_root' });
      insertModelUsage(db, { id: 'mu_cap_1', runId: 'run_capped_child', costUsd: 0.06 });
      insertModelUsage(db, { id: 'mu_cap_2', runId: 'run_capped_eval', costUsd: 0.04 });

      const controller = new EvaluatorBudgetController(db, {
        runId: 'run_capped_eval',
        tier: 'standard',
        taskRootRunId: 'run_capped_root',
      });
      expect(controller.stateSnapshot().hard.cost_usd).toBeCloseTo(0);
      expect(controller.stateSnapshot().hard.remaining_task_usd).toBeCloseTo(0);
      const decision = controller.check(100, 1);
      expect(decision.action).toBe('stop');
      expect(decision.reason).toBe('hard_budget_exhausted');
      expect(decision.state.checkpoint.state).toBe('hard_stopped');
    });
  });

  describe('3D Target 2: noteUserAddition() survives subsequent check() recalculations', () => {
    it('preserves user-added soft dollar budget across subsequent rounds with lower average cost', () => {
      const { db } = makeDbAndDir();
      insertRun(db, { id: 'run_add_root', maxCostUsd: 10 });
      insertRun(db, { id: 'run_add_eval', agentRole: 'verifier', maxCostUsd: 10 });
      setTaskMeta(db, 'run_add_eval', { evaluator_task_root_run_id: 'run_add_root' });

      const controller = new EvaluatorBudgetController(db, {
        runId: 'run_add_eval',
        tier: 'light', // reference calls = 30
        elasticity: 0.5, // initial soft.calls = 15
        taskRootRunId: 'run_add_root',
      });

      // Round 1 establishes a soft cost threshold: 1 call @ $0.04 -> soft.cost_usd = 0.04 * 15 = $0.60.
      controller.recordToolCall();
      insertModelUsage(db, { id: 'mu_add_1', runId: 'run_add_eval', costUsd: 0.04 });
      const r1 = controller.check(100, 1);
      expect(r1.action).toBe('continue');
      expect(r1.state.soft.cost_usd).toBeCloseTo(0.6);

      // User adds $2.00 soft budget -> soft.cost_usd becomes $2.60, user_added.cost_usd = $2.00.
      controller.noteUserAddition(2.0);
      expect(controller.stateSnapshot().soft.cost_usd).toBeCloseTo(2.6);
      expect(controller.stateSnapshot().user_added.cost_usd).toBeCloseTo(2.0);

      // Subsequent round has tiny incremental cost ($0.001) so raw avg * soft.calls would shrink well below $2.60.
      // check() MUST NOT overwrite or shrink the manually added $2.60 soft budget.
      controller.recordToolCall();
      insertModelUsage(db, { id: 'mu_add_2', runId: 'run_add_eval', costUsd: 0.001 });
      const r2 = controller.check(200, 2);
      expect(r2.action).toBe('continue');
      expect(r2.state.soft.cost_usd ?? 0).toBeGreaterThanOrEqual(2.6);
      expect(r2.state.user_added.cost_usd).toBeCloseTo(2.0);
    });

    it('incorporates user_added.cost_usd when noteUserAddition() ran while soft.cost_usd was still null', () => {
      const { db } = makeDbAndDir();
      insertRun(db, { id: 'run_add_early_root', maxCostUsd: 10 });
      insertRun(db, { id: 'run_add_early_eval', agentRole: 'verifier', maxCostUsd: 10 });
      setTaskMeta(db, 'run_add_early_eval', { evaluator_task_root_run_id: 'run_add_early_root' });

      const controller = new EvaluatorBudgetController(db, {
        runId: 'run_add_early_eval',
        tier: 'light',
        elasticity: 0.5, // soft.calls = 15 -> +30 after user addition = 45
        taskRootRunId: 'run_add_early_root',
      });
      expect(controller.stateSnapshot().soft.cost_usd).toBeNull();
      controller.noteUserAddition(1.5);
      expect(controller.stateSnapshot().user_added.cost_usd).toBeCloseTo(1.5);

      controller.recordToolCall();
      insertModelUsage(db, { id: 'mu_early_1', runId: 'run_add_early_eval', costUsd: 0.01 });
      const r1 = controller.check(100, 1);
      // avg ($0.01) * soft.calls (45) + user_added ($1.50) = $1.95.
      expect(r1.state.soft.cost_usd).toBeCloseTo(1.95);
    });
  });

  describe('3B Target 1: evaluator Anthropic thinking toolChoice coordination & recovery', () => {
    it('selects toolChoice="auto" for Anthropic extended/adaptive thinking routes and "required" otherwise', () => {
      const baseRoute = {
        baseUrl: 'https://api.anthropic.com/v1',
        credentialHandle: 'cred://anthropic',
        inputCostPer1M: 3,
        outputCostPer1M: 15,
      };
      const anthropicThinking: ModelRouteCandidate = {
        ...baseRoute,
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
        capabilities: { reasoning: true },
      };
      const anthropicAdaptive: ModelRouteCandidate = {
        ...baseRoute,
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        capabilities: { reasoning: true },
      };
      const anthropicOff: ModelRouteCandidate = {
        ...baseRoute,
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'off',
        capabilities: { reasoning: true },
      };
      const openaiReasoning: ModelRouteCandidate = {
        ...baseRoute,
        provider: 'openai',
        apiProtocol: 'openai_responses',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-5',
        reasoningEffort: 'high',
        capabilities: { reasoning: true },
      };

      expect(resolveEvaluatorToolChoice(anthropicThinking)).toBe('auto');
      expect(resolveEvaluatorToolChoice(anthropicAdaptive)).toBe('auto');
      expect(resolveEvaluatorToolChoice(anthropicOff)).toBe('required');
      expect(resolveEvaluatorToolChoice(openaiReasoning)).toBe('required');
      expect(resolveEvaluatorToolChoice(null)).toBe('required');
    });

    it('uses toolChoice="auto" on Anthropic thinking routes and recovers cleanly from a prose-only round to submit_verdict', async () => {
      const seenChoices: unknown[] = [];
      let callCount = 0;
      const anthropicThinkingRoute: ModelRouteCandidate = {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        modelId: 'claude-sonnet-4-5',
        credentialHandle: 'cred://anthropic',
        reasoningEffort: 'high',
        capabilities: { reasoning: true },
        inputCostPer1M: 3,
        outputCostPer1M: 15,
      };
      const fakeGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          route: anthropicThinkingRoute,
          inferred: { contextWindow: 200_000 },
        }),
        generateText: async (req: Record<string, unknown>) => {
          callCount += 1;
          seenChoices.push(req['toolChoice']);
          if (callCount === 1) {
            // Simulate Anthropic thinking returning prose without a tool call under toolChoice='auto'.
            return {
              text: 'I reviewed the preview and it looks complete.',
              responseMessages: [
                {
                  role: 'assistant',
                  content: [
                    { type: 'reasoning', text: 'Checking preview evidence...' },
                    { type: 'text', text: 'I reviewed the preview and it looks complete.' },
                  ],
                },
              ],
            };
          }
          const messages = req['messages'] as Array<{ role: string; content: unknown }>;
          const firstText = String(messages[0]?.content ?? '');
          const refMatch = /ev_[a-f0-9]{24}/.exec(firstText);
          expect(refMatch).toBeTruthy();
          const previewRef = refMatch![0]!;
          const tools = req['tools'] as Record<
            string,
            { execute: (input: unknown) => Promise<unknown> }
          >;
          const verdictInput = {
            verdict: 'pass',
            summary: 'Verified against preview.',
            criteria: [{ criterion: '内容完整', status: 'satisfied', evidence_refs: [previewRef] }],
            evidence_refs: [previewRef],
          };
          const out = await tools['submit_verdict']!.execute(verdictInput);
          return {
            text: '',
            responseMessages: [
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'call_sv_1',
                    toolName: 'submit_verdict',
                    input: verdictInput,
                  },
                ],
              },
              {
                role: 'tool',
                content: [
                  {
                    type: 'tool-result',
                    toolCallId: 'call_sv_1',
                    toolName: 'submit_verdict',
                    output: { type: 'json', value: out },
                  },
                ],
              },
            ],
          };
        },
      } as unknown as ModelGateway;

      const fx = createEvaluatorFixture({ gateway: fakeGateway, maxCostUsd: 0 });
      const res = await executeCleanRoomEvaluator(fx.spec, fx.ctx);
      expect(res.status).toBe('completed');
      expect(res.acceptancePassed).toBe(true);
      expect(seenChoices).toEqual(['auto', 'auto']);
    });

    it('downgrades toolChoice from "required" to "auto" once when catalog classifies thinking_tool_choice_conflict (even with generic message) or raw forces-tool error', async () => {
      const scenarios = [
        {
          label: 'structured catalog details.reason without keywords in message',
          error: new AiloraError('ERR_LLM_INVALID', 'Upstream HTTP 400 invalid request', {
            details: { reason: 'thinking_tool_choice_conflict' },
          }),
        },
        {
          label: 'raw message mentioning thinking + forces tool',
          error: new AiloraError(
            'ERR_LLM_INVALID',
            'Thinking may not be enabled when request forces tool execution',
          ),
        },
      ];

      for (const scenario of scenarios) {
        const seenChoices: unknown[] = [];
        let callCount = 0;
        const fakeGateway = {
          isTierReady: () => true,
          getPrimaryRouteMeta: () => ({
            route: null,
            inferred: { contextWindow: 128_000 },
          }),
          generateText: async (req: Record<string, unknown>) => {
            callCount += 1;
            seenChoices.push(req['toolChoice']);
            if (callCount === 1) {
              throw scenario.error;
            }
            const messages = req['messages'] as Array<{ role: string; content: unknown }>;
            const previewRef = /ev_[a-f0-9]{24}/.exec(String(messages[0]?.content ?? ''))![0]!;
            const tools = req['tools'] as Record<
              string,
              { execute: (input: unknown) => Promise<unknown> }
            >;
            const verdictInput = {
              verdict: 'pass',
              summary: 'Verified after downgrade.',
              criteria: [
                { criterion: '内容完整', status: 'satisfied', evidence_refs: [previewRef] },
              ],
              evidence_refs: [previewRef],
            };
            const out = await tools['submit_verdict']!.execute(verdictInput);
            return {
              text: '',
              responseMessages: [
                {
                  role: 'assistant',
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: 'call_sv_2',
                      toolName: 'submit_verdict',
                      input: verdictInput,
                    },
                  ],
                },
                {
                  role: 'tool',
                  content: [
                    {
                      type: 'tool-result',
                      toolCallId: 'call_sv_2',
                      toolName: 'submit_verdict',
                      output: { type: 'json', value: out },
                    },
                  ],
                },
              ],
            };
          },
        } as unknown as ModelGateway;

        const fx = createEvaluatorFixture({ gateway: fakeGateway, maxCostUsd: 0 });
        const res = await executeCleanRoomEvaluator(fx.spec, fx.ctx);
        expect(res.status, scenario.label).toBe('completed');
        expect(res.acceptancePassed, scenario.label).toBe(true);
        expect(seenChoices, scenario.label).toEqual(['required', 'auto']);
      }
    });
  });

  describe('3E Target 2: worker & evaluator compaction includes serialized tool-schema tokens', () => {
    it('estimates realistic token overhead for worker (31/32 tools) and evaluator (11 tools) schemas', () => {
      expect(estimateSerializedToolsTokens({})).toBe(0);
      const { dir, db } = makeDbAndDir('ailora-batch3-schemas-');
      insertRun(db, { id: 'run_w_schema', maxCostUsd: 1 });
      mkdirSync(join(dir, 'tasks', 'run_w_schema'), { recursive: true });
      const dummyGateway = { isTierReady: () => true } as unknown as ModelGateway;
      const baseCtx: WorkerExecutionContext = {
        db,
        dataDir: dir,
        gateway: dummyGateway,
        approvalGate: new ApprovalGate(db),
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      };
      const workerSpec: WorkerTaskSpec = {
        runId: 'run_w_schema',
        threadId: 'thread_main',
        traceId: 'tr_w_schema',
        title: 'Schema check',
        intent: 'Check schemas',
        mode: 'react',
        adapter: 'builtin',
        agentRole: 'worker',
        inputRefs: [],
        acceptanceCriteria: [],
        workspaceSubdir: 'tasks/run_w_schema',
        maxRounds: 2,
        maxCostUsd: 1,
        timeoutMs: 30_000,
      };
      const { tools: workerTools } = createBuiltinWorkerTools(workerSpec, baseCtx);
      const workerToolTokens = estimateSerializedToolsTokens(workerTools);
      // Worker exposes 31+ rich tool schemas (~5k-12k tokens).
      expect(Object.keys(workerTools).length).toBeGreaterThanOrEqual(31);
      expect(workerToolTokens).toBeGreaterThan(3_000);

      const evalFx = createEvaluatorFixture({ gateway: dummyGateway });
      const { tools: evalTools } = createBuiltinWorkerTools(evalFx.spec, evalFx.ctx);
      const evalToolTokens = estimateSerializedToolsTokens(evalTools);
      expect(Object.keys(evalTools).length).toBe(11);
      expect(evalToolTokens).toBeGreaterThan(1_000);
      expect(workerToolTokens).toBeGreaterThan(evalToolTokens);
    });

    it('triggers evaluator compaction earlier once serialized evaluator tool schemas push total past 70% threshold', async () => {
      const dummyGateway = { isTierReady: () => true } as unknown as ModelGateway;
      const probeFx = createEvaluatorFixture({ gateway: dummyGateway });
      const { tools: probeTools } = createBuiltinWorkerTools(probeFx.spec, probeFx.ctx);
      const toolSchemaTokens = estimateSerializedToolsTokens(probeTools);

      // Choose a contextWindow whose 70% trigger sits ABOVE (systemPrompt + messages) alone
      // yet BELOW (systemPrompt + toolSchemaTokens + messages) after 2 tool exchanges.
      const observedMessagesPerCall: Array<Array<{ role: string; content: unknown }>> = [];
      let promptPlusMessagesAfterRound2 = 0;
      let systemOnlyTokens = 0;
      // Pick contextWindow so triggerTokens is ~ (systemPrompt + messages + 0.5 * toolSchemaTokens).
      // First calculate actual system prompt size + ~4,500 tokens of 2 tool outputs.
      const payloadChunk = 'verify_output_line_'.repeat(300); // ~1,500 tokens per tool result
      // Rough baseline: systemPrompt (~1,100) + userPrompt (~600) + 2 tool turns (~3,200) = ~4,900.
      // With toolSchemaTokens (~2,200+), total ~7,100+. Pick contextWindow so trigger = 5,800 (window ~8,300).
      const chosenWindow = Math.ceil((5_000 + Math.floor(toolSchemaTokens * 0.45)) / 0.7);
      const thresholds = resolveWorkerCompactionThresholds(chosenWindow);

      let step = 0;
      const fakeGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          route: null,
          inferred: { contextWindow: chosenWindow },
        }),
        generateText: async (req: Record<string, unknown>) => {
          step += 1;
          const msgs = (req['messages'] as Array<{ role: string; content: unknown }>).map((m) => ({
            role: m.role,
            content: m.content,
          }));
          observedMessagesPerCall.push(msgs);
          const systemText = String(req['system'] ?? '');
          systemOnlyTokens = estimateMessagesTokens([], systemText);
          const tools = req['tools'] as Record<
            string,
            { execute: (input: unknown) => Promise<unknown> }
          >;
          if (step <= 2) {
            // Execute a real read-only tool so state.toolCalls increments and evidence grows.
            await tools['artifact_glob']!.execute({ pattern: '*', limit: 10 });
            const nextMsgs = [
              ...msgs,
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: `call_g_${step}`,
                    toolName: 'artifact_glob',
                    input: { pattern: '*', limit: 10 },
                  },
                ],
              },
              {
                role: 'tool',
                content: [
                  {
                    type: 'tool-result',
                    toolCallId: `call_g_${step}`,
                    toolName: 'artifact_glob',
                    output: { type: 'text', value: `${payloadChunk}#${step}` },
                  },
                ],
              },
            ];
            if (step === 2) {
              promptPlusMessagesAfterRound2 = estimateMessagesTokens(nextMsgs as never, systemText);
            }
            return {
              text: '',
              responseMessages: nextMsgs.slice(msgs.length),
            };
          }
          const previewRef = /ev_[a-f0-9]{24}/.exec(String(msgs[0]?.content ?? ''))![0]!;
          const verdictInput = {
            verdict: 'pass',
            summary: 'Compacted and verified.',
            criteria: [{ criterion: '内容完整', status: 'satisfied', evidence_refs: [previewRef] }],
            evidence_refs: [previewRef],
          };
          const out = await tools['submit_verdict']!.execute(verdictInput);
          return {
            text: '',
            responseMessages: [
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'call_sv_compact',
                    toolName: 'submit_verdict',
                    input: verdictInput,
                  },
                ],
              },
              {
                role: 'tool',
                content: [
                  {
                    type: 'tool-result',
                    toolCallId: 'call_sv_compact',
                    toolName: 'submit_verdict',
                    output: { type: 'json', value: out },
                  },
                ],
              },
            ],
          };
        },
      } as unknown as ModelGateway;

      const fx = createEvaluatorFixture({ gateway: fakeGateway, maxCostUsd: 0, maxRounds: 5 });
      const result = await executeCleanRoomEvaluator(fx.spec, fx.ctx);
      expect(result.status).toBe('completed');
      expect(step).toBe(3);
      // Confirm this test truly exercises the tool-schema delta:
      // without tool schemas it was BELOW triggerTokens, WITH tool schemas it exceeded triggerTokens.
      expect(promptPlusMessagesAfterRound2).toBeLessThan(thresholds.triggerTokens);
      expect(promptPlusMessagesAfterRound2 + toolSchemaTokens).toBeGreaterThan(
        thresholds.triggerTokens,
      );
      expect(systemOnlyTokens).toBeGreaterThan(0);
      // Round 3 MUST receive compacted messages containing `<evaluator_context_compaction`.
      const round3Serialized = JSON.stringify(observedMessagesPerCall[2]);
      expect(round3Serialized).toContain('<evaluator_context_compaction');
    });

    it('triggers worker persistent conversation compaction when serialized worker tool schemas push total past 70% threshold', async () => {
      const { dir, db } = makeDbAndDir('ailora-batch3-worker-compact-');
      const runId = 'run_worker_compact_1';
      insertRun(db, { id: runId, maxCostUsd: 0 });
      mkdirSync(join(dir, 'tasks', runId), { recursive: true });
      writeFileSync(join(dir, 'tasks', runId, 'note.txt'), 'hello workspace\n', 'utf8');

      const dummyGateway = { isTierReady: () => true } as unknown as ModelGateway;
      const spec: WorkerTaskSpec = {
        runId,
        threadId: 'thread_main',
        traceId: 'tr_w_compact',
        title: 'Worker compaction schema test',
        intent: 'Read note.txt and finish.',
        mode: 'react',
        adapter: 'builtin',
        agentRole: 'worker',
        inputRefs: [],
        acceptanceCriteria: [],
        workspaceSubdir: `tasks/${runId}`,
        maxRounds: 4,
        maxCostUsd: 0,
        timeoutMs: 60_000,
      };
      const probeTools = createBuiltinWorkerTools(spec, {
        db,
        dataDir: dir,
        gateway: dummyGateway,
        approvalGate: new ApprovalGate(db),
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      }).tools;
      const workerToolTokens = estimateSerializedToolsTokens(probeTools);

      // Build contextWindow so triggerTokens sits ABOVE (systemPrompt + messages) alone
      // yet BELOW (systemPrompt + workerToolTokens + messages) after round 1.
      const largeToolResult = 'workspace_content_chunk_'.repeat(350); // ~2,200 tokens
      const chosenWindow = Math.ceil((5_500 + Math.floor(workerToolTokens * 0.45)) / 0.7);
      const thresholds = resolveWorkerCompactionThresholds(chosenWindow);

      const seenCalls: Array<{
        readonly system: string;
        readonly messages: Array<{ role: string; content: unknown }>;
      }> = [];
      let tokensWithoutToolsAfterRound1 = 0;
      let step = 0;
      const fakeGateway = {
        isTierReady: () => true,
        getPrimaryRouteMeta: () => ({
          route: null,
          inferred: { contextWindow: chosenWindow },
        }),
        generateText: async (req: Record<string, unknown>) => {
          step += 1;
          const systemText = String(req['system'] ?? '');
          const msgs = (req['messages'] as Array<{ role: string; content: unknown }>).map((m) => ({
            role: m.role,
            content: m.content,
          }));
          seenCalls.push({ system: systemText, messages: msgs });
          const tools = req['tools'] as Record<
            string,
            { execute: (input: unknown) => Promise<unknown> }
          >;
          if (step === 1) {
            await tools['read']!.execute({ path: 'note.txt' });
            const appended = [
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'w_call_1',
                    toolName: 'read',
                    input: { path: 'note.txt' },
                  },
                ],
              },
              {
                role: 'tool',
                content: [
                  {
                    type: 'tool-result',
                    toolCallId: 'w_call_1',
                    toolName: 'read',
                    output: { type: 'text', value: largeToolResult },
                  },
                ],
              },
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'w_call_2',
                    toolName: 'read',
                    input: { path: 'note.txt' },
                  },
                ],
              },
              {
                role: 'tool',
                content: [
                  {
                    type: 'tool-result',
                    toolCallId: 'w_call_2',
                    toolName: 'read',
                    output: { type: 'text', value: largeToolResult },
                  },
                ],
              },
            ];
            tokensWithoutToolsAfterRound1 = estimateMessagesTokens(
              [...msgs, ...appended] as never,
              systemText,
            );
            return { text: '', responseMessages: appended };
          }
          await tools['finish']!.execute({
            summary: 'Done reading note.txt.',
            deliverable_paths: [],
          });
          return { text: 'Done reading note.txt.', responseMessages: [] };
        },
      } as unknown as ModelGateway;

      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(spec, {
        db,
        dataDir: dir,
        gateway: fakeGateway,
        approvalGate: new ApprovalGate(db),
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(result.status).toBe('completed');
      expect(step).toBe(2);
      // Prove tool schemas pushed it across triggerTokens where system+messages alone would NOT have!
      expect(tokensWithoutToolsAfterRound1).toBeLessThan(thresholds.triggerTokens);
      expect(tokensWithoutToolsAfterRound1 + workerToolTokens).toBeGreaterThan(
        thresholds.triggerTokens,
      );
      expect(JSON.stringify(seenCalls[1]?.messages)).toContain('<conversation_compaction');
    });
  });
});
