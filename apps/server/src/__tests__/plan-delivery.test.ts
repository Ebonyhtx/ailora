import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { testPresentationText } from './presentation-fixture.js';
import { ApprovalGate } from '../approval/index.js';
import {
  applyWorkerPlanUpdate,
  listRunPlanSteps,
  openAiloraDatabase,
  reopenLastPlanStepForAcceptance,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunWorker, RunStore, projectRunFootprint } from '../orchestrator/index.js';
import type { AcceptancePresentationCallback } from '../orchestrator/acceptance/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  createPersonalityProposal,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  WorkerRegistry,
  createBuiltinWorkerTools,
  type WorkerAdapter,
  type WorkerDeliverable,
  type WorkerExecutionContext,
  type WorkerTaskSpec,
} from '../worker/index.js';

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-wave2-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('wave2-test-master-key');
  vault.setSecret('cred://openai', 'sk-wave2-test');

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
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async (options) => {
          const raw = JSON.stringify(options);
          if (raw.includes('Ailora Clean-Room Evaluator')) {
            const refs = [
              ...raw
                .replace(
                  /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
                  '',
                )
                .matchAll(/ev_[0-9a-f]{24}/g),
            ].map((match) => match[0]);
            const usage = {
              inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 8, text: 8, reasoning: 0 },
            };
            if (refs.length === 0) {
              return {
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'tc_plan_eval_glob',
                    toolName: 'artifact_glob',
                    input: JSON.stringify({ pattern: '*' }),
                  },
                ],
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage,
                warnings: [],
              };
            }
            const ref = refs[refs.length - 1]!;
            return {
              content: [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_plan_eval_verdict',
                  toolName: 'submit_verdict',
                  input: JSON.stringify({
                    verdict: 'pass',
                    summary: '交付物满足客观要求。',
                    evidence_refs: [ref],
                    criteria: [],
                  }),
                },
              ],
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage,
              warnings: [],
            };
          }
          return {
            content: [{ type: 'text', text: '好的。' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
            warnings: [],
          };
        },
        doStream: async () => {
          throw new Error('unused in wave2 harness');
        },
      }),
  });

  return {
    dir,
    db,
    vault,
    gateway,
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spawnBasicRun(
  runStore: RunStore,
  overrides: Partial<{
    key: string;
    title: string;
    workerLabel: string;
    workerRole: 'lead' | 'subagent' | 'scheduled' | 'sop';
  }> = {},
) {
  const spawned = runStore.spawnRun({
    schema_version: '1.0',
    idempotency_key: overrides.key ?? `wave2:${Math.random()}`,
    trace_id: 'tr_wave2',
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: overrides.title ?? '整理三份文档',
    intent: '写出三份 Markdown 文档并收进收藏',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 8,
      max_cost_usd: 1.0,
      timeout_ms: 120_000,
      durability: 'async',
    },
    input_refs: [],
    ...(overrides.workerLabel ? { worker_label: overrides.workerLabel } : {}),
    ...(overrides.workerRole ? { worker_role: overrides.workerRole } : {}),
  });
  return spawned.run;
}

const deliverWithFallback: AcceptancePresentationCallback = async (request) => ({
  deliverToChat: true,
  action: request.runtimeAction,
  safeSummaryKey: request.runtimeSafeSummaryKey,
  includeDeliverables: request.includeDeliverables,
  presentationText: testPresentationText({
    safeSummaryKey: request.runtimeSafeSummaryKey,
    title: request.handoff.presentation_context.title,
    hasDeliverables: request.handoff.presentation_context.has_deliverables,
    isInteractiveApp: request.handoff.presentation_context.is_interactive_app,
    userSafeNotes: request.handoff.presentation_context.user_safe_notes,
    ...(request.reminderDetail ? { reminderDetail: request.reminderDetail } : {}),
  }),
});

describe('Wave 2 — plan state machine, WATCH projection & delivery groups', () => {
  it('runs update_plan transitions, links evidence, maps awaiting_approval to blocked, and projects worker groups', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:plan' });
      expect(run.worker_id).toBe(run.id);
      expect(run.worker_role).toBe('lead');

      const created = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        workerId: run.id,
        input: {
          steps: [
            { title: '拟出三份文档的题纲', summary: '确定春夏秋三篇的角度' },
            { title: '写完春篇', acceptance_criterion: '正文完整并保存' },
            { title: '写完夏篇', acceptance_criterion: '正文完整并保存' },
            { title: '写完秋篇', acceptance_criterion: '正文完整并保存' },
            { title: '核对并收进收藏', acceptance_criterion: '三份都在收藏里' },
          ],
        },
      });
      expect(created.plan_version).toBe(1);
      expect(created.steps).toHaveLength(5);
      expect(created.steps[0]?.status).toBe('running');
      expect(created.steps[1]?.status).toBe('pending');

      // Advance to step 2 by 1-based number; first becomes done, second running.
      const advanced = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: { advance_to: '2' },
      });
      expect(advanced.steps[0]?.status).toBe('done');
      expect(advanced.steps[0]?.finished_at).toBeTruthy();
      expect(advanced.steps[1]?.status).toBe('running');

      // Link a run_steps evidence row to the currently running plan step.
      const stepId = 'step_ev_1';
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, status, idempotency_key,
               error_code, detail_md, meta_json, started_at, finished_at,
               plan_step_id, worker_id, tool_name, output_ref
             ) VALUES (?, ?, 0, '写完春篇', 'worker.write', 'succeeded', 'wk_ev_1',
               NULL, '已写入《春.md》', NULL, ?, ?, ?, ?, 'write', '春.md')`,
          )
          .run(
            stepId,
            run.id,
            '2026-12-14T08:00:00.000Z',
            '2026-12-14T08:01:00.000Z',
            advanced.steps[1]!.id,
            run.id,
          );
      });

      // Add a child/subagent run with its own plan to verify worker grouping.
      const child = spawnBasicRun(runStore, {
        key: 'wave2:child',
        title: '子任务：配图',
        workerLabel: '子智能体·配图',
        workerRole: 'subagent',
      });
      withImmediateTx(h.db, () => {
        h.db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(run.id, child.id);
      });
      applyWorkerPlanUpdate(h.db, {
        runId: child.id,
        workerId: child.id,
        input: { steps: [{ title: '画三张小插图' }] },
      });

      runStore.transitionRun(run.id, 'running');
      const projected = projectRunFootprint(h.db, run.id);
      expect(projected).not.toBeNull();
      expect(projected?.has_plan).toBe(true);
      expect(projected?.plan.total).toBe(5);
      expect(projected?.plan.done).toBe(1);
      expect(projected?.plan.running).toBe(1);
      expect(projected?.steps[1]?.evidence).toHaveLength(1);
      expect(projected?.steps[1]?.evidence[0]?.output_ref).toBe('春.md');
      expect(projected?.workers.map((w) => w.label)).toContain('子智能体·配图');
      expect(projected?.child_runs[0]?.has_plan).toBe(true);

      // While awaiting approval, a running plan step projects as blocked.
      h.db
        .prepare(
          `INSERT INTO approvals (
             id, run_id, card_message_id, idempotency_key, connector, destination,
             use_case, impact_summary, scope, risk_tier, status, created_at
           ) VALUES ('apr_wait', ?, 'card_wait', 'apr_wait', 'email', 'a@example.com',
             'send', '发一封确认信', 'once', 'low', 'pending', ?)`,
        )
        .run(run.id, new Date().toISOString());
      runStore.transitionRun(run.id, 'awaiting_approval');
      const blockedProjection = projectRunFootprint(h.db, run.id);
      expect(blockedProjection?.steps[1]?.status).toBe('blocked');

      // Terminal completion finalizes running -> done and leaves pending skipped.
      runStore.transitionRun(run.id, 'running');
      runStore.transitionRun(run.id, 'completed', { acceptanceStatus: 'passed' });
      const doneSteps = listRunPlanSteps(h.db, run.id);
      expect(doneSteps[1]?.status).toBe('done');
      expect(doneSteps.slice(2).every((s) => s.status === 'skipped')).toBe(true);
      const finalProjection = projectRunFootprint(h.db, run.id);
      expect(finalProjection?.acceptance_status).toBe('passed');
    } finally {
      h.cleanup();
    }
  });

  it('allocates globally unique plan step ids when a new run reuses model-chosen ids', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const runA = spawnBasicRun(runStore, { key: 'wave2:plan-ids-a', title: '第一份计划' });
      const plannedA = applyWorkerPlanUpdate(h.db, {
        runId: runA.id,
        input: {
          steps: [
            { id: 's1', title: '写第一篇文章', status: 'done' },
            { id: 's2', title: '写第二篇文章', status: 'pending' },
          ],
        },
      });
      expect(plannedA.steps.map((step) => step.id)).toEqual(['s1', 's2']);

      const runB = spawnBasicRun(runStore, { key: 'wave2:plan-ids-b', title: '第二份计划' });
      const plannedB = applyWorkerPlanUpdate(h.db, {
        runId: runB.id,
        input: {
          steps: [
            { id: 's1', title: '写一个小脚本', status: 'done' },
            { id: 's2', title: '写一份说明' },
          ],
        },
      });
      expect(plannedB.steps).toHaveLength(2);
      expect(plannedB.steps[0]?.title).toBe('写一个小脚本');
      expect(plannedB.steps[1]?.title).toBe('写一份说明');
      expect(plannedB.steps[0]?.status).toBe('done');
      const idsB = plannedB.steps.map((step) => step.id);
      expect(new Set(idsB).size).toBe(2);
      for (const id of idsB) expect(['s1', 's2']).not.toContain(id);
      expect(listRunPlanSteps(h.db, runA.id).map((step) => step.id)).toEqual(['s1', 's2']);

      // The returned ids remain usable for incremental updates in the second run.
      const patched = applyWorkerPlanUpdate(h.db, {
        runId: runB.id,
        input: { update_steps: [{ step: idsB[1]!, status: 'done' }] },
      });
      expect(patched.steps[1]?.status).toBe('done');

      // Stale model ids work through persisted aliases for incremental plan commands too.
      const advancedByAlias = applyWorkerPlanUpdate(h.db, {
        runId: runB.id,
        input: { advance_to: 's2' },
      });
      expect(advancedByAlias.steps[1]?.id).toBe(idsB[1]);
      expect(advancedByAlias.steps[1]?.status).toBe('running');

      // A model that reuses its old id in a full steps rewrite still matches by stable title.
      const staleRewrite = applyWorkerPlanUpdate(h.db, {
        runId: runB.id,
        input: {
          steps: [
            { id: 's1', title: '写一个小脚本', status: 'done' },
            { id: 's2', title: '写一份说明', status: 'done' },
          ],
        },
      });
      expect(staleRewrite.steps.map((step) => step.id)).toEqual(idsB);

      // Parallel "running" statuses are normalized to one active step instead of failing.
      const runC = spawnBasicRun(runStore, { key: 'wave2:plan-ids-c', title: '并行计划' });
      const normalized = applyWorkerPlanUpdate(h.db, {
        runId: runC.id,
        input: {
          steps: [
            { title: '写第一篇', status: 'running' },
            { title: '写第二篇', status: 'running' },
            { title: '一起交付', status: 'pending' },
          ],
        },
      });
      expect(normalized.steps.map((step) => step.status)).toEqual([
        'running',
        'pending',
        'pending',
      ]);
    } finally {
      h.cleanup();
    }
  });

  it('projects old runs without plan via whitelisted human evidence fallback', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:legacy', title: '旧任务' });
      withImmediateTx(h.db, () => {
        const insert = h.db.prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             detail_md, started_at, finished_at, output_ref
           ) VALUES (?, ?, ?, ?, ?, 'succeeded', ?, '旧记录', ?, ?, ?)`,
        );
        const started = '2026-12-14T08:00:00.000Z';
        const finished = '2026-12-14T08:01:00.000Z';
        insert.run(
          'step_legacy_1',
          run.id,
          0,
          '旧执行步骤',
          'worker.read',
          'wk_legacy_1',
          started,
          finished,
          '旧记录.md',
        );
        insert.run(
          'step_start',
          run.id,
          1,
          '开始任务',
          'worker.start',
          'wk_start',
          started,
          finished,
          null,
        );
        insert.run(
          'step_done',
          run.id,
          2,
          '任务完成',
          'worker.complete',
          'wk_complete',
          started,
          finished,
          null,
        );
        insert.run(
          'step_result',
          run.id,
          3,
          '写入 RESULT.md',
          'worker.write',
          'wk_result',
          started,
          finished,
          `tasks/${run.id}/RESULT.md`,
        );
        insert.run(
          'step_nested_result',
          run.id,
          4,
          '写入 notes/result.md',
          'worker.write',
          'wk_nested_result',
          started,
          finished,
          'notes/result.md',
        );
      });
      const projection = projectRunFootprint(h.db, run.id);
      expect(projection?.has_plan).toBe(false);
      expect(projection?.steps).toHaveLength(0);
      expect(projection?.legacy_steps).toHaveLength(2);
      expect(projection?.legacy_steps.map((s) => s.name)).toEqual([
        '旧执行步骤',
        '写入 notes/result.md',
      ]);
      expect(JSON.stringify(projection)).not.toMatch(/worker\.start|worker\.complete|RESULT\.md/);
    } finally {
      h.cleanup();
    }
  });

  it('filters internal evidence from plan steps server-side', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:plan-whitelist', title: '计划过滤' });
      applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        workerId: run.id,
        input: { steps: [{ title: '写正文' }] },
      });
      const planStep = h.db
        .prepare('SELECT id FROM run_plan_steps WHERE run_id = ? LIMIT 1')
        .get(run.id) as { id: string };
      withImmediateTx(h.db, () => {
        const insert = h.db.prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             detail_md, started_at, finished_at, plan_step_id, output_ref
           ) VALUES (?, ?, ?, ?, ?, 'succeeded', ?, '细节', ?, ?, ?, ?)`,
        );
        const started = '2026-12-14T08:00:00.000Z';
        const finished = '2026-12-14T08:01:00.000Z';
        insert.run(
          'ev_human',
          run.id,
          0,
          '写入《春.md》',
          'worker.write',
          'wk_human',
          started,
          finished,
          planStep.id,
          '春.md',
        );
        insert.run(
          'ev_start',
          run.id,
          1,
          '开始',
          'worker.start',
          'wk_ev_start',
          started,
          finished,
          planStep.id,
          null,
        );
        insert.run(
          'ev_result',
          run.id,
          2,
          'RESULT.md 归档',
          'worker.write',
          'wk_ev_result',
          started,
          finished,
          planStep.id,
          'RESULT.md',
        );
        insert.run(
          'ev_nested_result',
          run.id,
          3,
          '写入 notes/result.md',
          'worker.write',
          'wk_ev_nested',
          started,
          finished,
          planStep.id,
          'notes/result.md',
        );
        insert.run(
          'ev_name_result',
          run.id,
          4,
          '写入 RESULT.md',
          'worker.write',
          'wk_ev_name_result',
          started,
          finished,
          planStep.id,
          null,
        );
        insert.run(
          'ev_nested_unicode',
          run.id,
          5,
          '写入 笔记/result.md',
          'worker.write',
          'wk_ev_nested_unicode',
          started,
          finished,
          planStep.id,
          '笔记/result.md',
        );
        insert.run(
          'ev_nested_backslash',
          run.id,
          6,
          '写入 notes\\result.md',
          'worker.write',
          'wk_ev_nested_backslash',
          started,
          finished,
          planStep.id,
          'notes/result.md',
        );
        insert.run(
          'ev_bak_result',
          run.id,
          7,
          '写入 RESULT.md.bak',
          'worker.write',
          'wk_ev_bak_result',
          started,
          finished,
          planStep.id,
          'RESULT.md.bak',
        );
        insert.run(
          'ev_dot_task_result',
          run.id,
          8,
          '归档任务',
          'worker.write',
          'wk_ev_dot_task_result',
          started,
          finished,
          planStep.id,
          `tasks/${run.id}/./RESULT.md`,
        );
        insert.run(
          'ev_nested_punct_cn',
          run.id,
          9,
          '写入 笔记（终稿）/result.md',
          'worker.write',
          'wk_ev_nested_punct_cn',
          started,
          finished,
          planStep.id,
          '笔记（终稿）/result.md',
        );
        insert.run(
          'ev_nested_punct_ascii',
          run.id,
          10,
          '写入 notes (final)/result.md',
          'worker.write',
          'wk_ev_nested_punct_ascii',
          started,
          finished,
          planStep.id,
          'notes (final)/result.md',
        );
        insert.run(
          'ev_nested_emoji',
          run.id,
          11,
          '写入 notes📁/result.md',
          'worker.write',
          'wk_ev_nested_emoji',
          started,
          finished,
          planStep.id,
          'notes📁/result.md',
        );
      });
      const projection = projectRunFootprint(h.db, run.id);
      expect(projection?.steps[0]?.evidence.map((e) => e.id)).toEqual([
        'ev_human',
        'ev_nested_result',
        'ev_nested_unicode',
        'ev_nested_backslash',
        'ev_bak_result',
        'ev_nested_punct_cn',
        'ev_nested_punct_ascii',
        'ev_nested_emoji',
      ]);
    } finally {
      h.cleanup();
    }
  });

  it('exposes update_plan on builtin worker tools and persists ordered steps', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:tool' });
      const spec: WorkerTaskSpec = {
        runId: run.id,
        threadId: 'thread_main',
        traceId: 'tr_wave2',
        title: '写三份文档',
        intent: '写三份文档',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: `tasks/${run.id}`,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
        inputRefs: [],
      };
      const ctx: WorkerExecutionContext = {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: new ApprovalGate(h.db),
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        workerId: run.id,
      };
      const { tools } = createBuiltinWorkerTools(spec, ctx);
      type Exec = (input: unknown) => Promise<unknown>;
      const exec = (t: unknown, input: unknown) => (t as { execute: Exec }).execute(input);

      const res1 = (await exec(tools.update_plan, {
        steps: [{ title: '列提纲' }, { title: '写正文' }, { title: '收进收藏' }],
      })) as { ok: boolean; plan_version: number; steps: Array<{ status: string }> };
      expect(res1.ok).toBe(true);
      expect(res1.plan_version).toBe(1);
      expect(res1.steps.map((s) => s.status)).toEqual(['running', 'pending', 'pending']);

      const res2 = (await exec(tools.update_plan, {
        complete_current: true,
        advance_to: '写正文',
        add_steps: [{ title: '补一张流程图', after: '写正文' }],
      })) as { ok: boolean; steps: Array<{ id: string; title: string; status: string }> };
      expect(res2.ok).toBe(true);
      expect(res2.steps.map((s) => s.title)).toEqual([
        '列提纲',
        '写正文',
        '补一张流程图',
        '收进收藏',
      ]);
      expect(res2.steps.map((s) => s.status)).toEqual(['done', 'running', 'pending', 'pending']);

      const res3 = (await exec(tools.update_plan, {
        update_steps: [
          { step: '补一张流程图', status: 'blocked' },
          { step: '写正文', status: 'done' },
        ],
        remove_steps: ['列提纲'],
        advance_to: '收进收藏',
      })) as { ok: boolean; steps: Array<{ title: string; status: string }> };
      expect(res3.ok).toBe(true);
      expect(res3.steps.map((s) => s.title)).toEqual(['写正文', '补一张流程图', '收进收藏']);
      expect(res3.steps.map((s) => s.status)).toEqual(['done', 'blocked', 'running']);

      const bad = (await exec(tools.update_plan, { advance_to: '不存在的步骤' })) as {
        ok: boolean;
        error?: string;
      };
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain('not found');

      // Text stats let writing tasks verify length without shell; unavailable shell never
      // records a failed step in Footprint.
      const writeRes = (await exec(tools.write, {
        path: 'essay.md',
        content: '夜色很好。\n\n第二段。',
      })) as { ok: boolean };
      expect(writeRes.ok).toBe(true);
      const readRes = (await exec(tools.read, { path: 'essay.md' })) as {
        ok: boolean;
        stats: {
          chars: number;
          non_whitespace_chars: number;
          cjk_chars: number;
          words: number;
          lines: number;
          paragraphs: number;
        };
      };
      expect(readRes.ok).toBe(true);
      expect(readRes.stats).toEqual({
        chars: 11,
        non_whitespace_chars: 9,
        cjk_chars: 7,
        words: 0,
        lines: 3,
        paragraphs: 2,
      });
      const beforeSteps = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ?').get(run.id) as {
          cnt: number;
        }
      ).cnt;
      const shellRes = (await exec(tools.shell, {
        command: 'python3 -c "print(1)"',
      })) as { ok: boolean; unavailable?: boolean; error?: string };
      expect(shellRes.ok).toBe(false);
      expect(shellRes.unavailable).toBe(true);
      expect(shellRes.error).toContain('read returns');
      const afterSteps = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ?').get(run.id) as {
          cnt: number;
        }
      ).cnt;
      expect(afterSteps).toBe(beforeSteps);
    } finally {
      h.cleanup();
    }
  });

  it('projects model control markup out of update_plan text before persistence and footprint projection', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:plan-projection' });
      const spec: WorkerTaskSpec = {
        runId: run.id,
        threadId: 'thread_main',
        traceId: 'tr_plan_projection',
        title: '整理提纲',
        intent: '整理提纲',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: `tasks/${run.id}`,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
        inputRefs: [],
      };
      const ctx: WorkerExecutionContext = {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: new ApprovalGate(h.db),
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        workerId: run.id,
      };
      const { tools } = createBuiltinWorkerTools(spec, ctx);
      type Exec = (input: unknown) => Promise<unknown>;
      const exec = (t: unknown, input: unknown) => (t as { execute: Exec }).execute(input);

      const dirtyTitle = '整理提纲</summary> <|｜DSML｜| parameter name="x">["a"]';
      const created = (await exec(tools.update_plan, {
        steps: [
          {
            title: dirtyTitle,
            summary: '<think>hidden</think>可见摘要',
            acceptance_criterion: '标准</summary>',
          },
        ],
      })) as { ok: boolean };
      expect(created.ok).toBe(true);
      const row = h.db
        .prepare(
          'SELECT title, summary, acceptance_criterion FROM run_plan_steps WHERE run_id = ? LIMIT 1',
        )
        .get(run.id) as { title: string; summary: string; acceptance_criterion: string };
      expect(row.title).toContain('整理提纲');
      expect(row.title).not.toMatch(/DSML|<\/summary>|<think>/i);
      expect(row.summary).toContain('可见摘要');
      expect(row.summary).not.toMatch(/hidden|<\/summary>|<think>/i);
      expect(row.acceptance_criterion).toContain('标准');
      expect(row.acceptance_criterion).not.toContain('</summary>');

      const updated = (await exec(tools.update_plan, {
        update_steps: [
          {
            step: dirtyTitle,
            title: '改写<think>内部</think>提纲</summary>',
            summary: '改写摘要</summary>',
          },
        ],
      })) as { ok: boolean };
      expect(updated.ok).toBe(true);
      const after = h.db
        .prepare('SELECT title, summary FROM run_plan_steps WHERE run_id = ? LIMIT 1')
        .get(run.id) as { title: string; summary: string };
      expect(after.title).toBe('改写提纲');
      expect(after.summary).toBe('改写摘要');

      const footprint = projectRunFootprint(h.db, run.id);
      expect(footprint?.plan.current_step_title).toBe('改写提纲');
      expect(JSON.stringify(footprint)).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
    } finally {
      h.cleanup();
    }
  });

  it('publishes one delivery_group block on the assistant message for multi-file deliverables', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const registry = new WorkerRegistry();
      let publishCount = 3;
      const fakeAdapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Fake Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          const artifacts: WorkerDeliverable[] = [];
          for (let i = 0; i < publishCount; i += 1) {
            const pub = ctx.deskBridge?.publishLibraryItem({
              runId: spec.runId,
              title: `文档${i + 1}.md`,
              artifactKind: 'markdown',
              mimeType: 'text/markdown',
              bytes: Buffer.from(`# 文档${i + 1}\n`, 'utf8'),
            });
            artifacts.push({
              path: pub?.storagePath ?? '',
              title: `文档${i + 1}.md`,
              artifactKind: 'markdown' as const,
              mimeType: 'text/markdown',
              bytes: 12,
              ...(pub ? { libraryItemId: pub.libraryItemId } : {}),
            });
          }
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '三份文档都写好了。',
            artifacts,
            acceptancePassed: true,
          };
        },
      };
      registry.register(fakeAdapter);
      const worker = new RunWorker(h.db, runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
      });
      const run = spawnBasicRun(runStore, {
        key: 'wave2:delivery',
        title: '写三份文档',
        workerLabel: 'Ailora',
      });
      await worker.drainQueuedRuns(3);
      const rows = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at DESC",
        )
        .all(run.id) as Array<{ content_json: string }>;
      expect(rows.length).toBeGreaterThanOrEqual(1);
      const payload = JSON.parse(rows[0]!.content_json) as {
        text?: string;
        blocks?: Array<{
          type: string;
          items?: Array<{ library_item_id: string; kind: string; worker_label?: string }>;
        }>;
        attachments?: unknown[];
      };
      const group = payload.blocks?.find((b) => b.type === 'delivery_group');
      expect(group).toBeTruthy();
      expect(group?.items).toHaveLength(3);
      expect(group?.items?.every((it) => it.kind === 'markdown')).toBe(true);
      expect(group?.items?.[0]?.worker_label).toBe('Ailora');
      // Release N no longer writes the legacy attachments mirror; delivery_group is canonical.
      expect(payload.attachments).toBeUndefined();
      // Prose reply and delivery group are separate chat bubbles.
      expect(rows).toHaveLength(2);
      const textOnly = rows
        .map(
          (row) =>
            JSON.parse(row.content_json) as {
              text?: string;
              blocks?: unknown[];
              attachments?: unknown[];
            },
        )
        .find((p) => p.blocks === undefined);
      expect(textOnly?.text).toBe('「写三份文档」已经做好了，成品放在下面的卡片里。');
      expect(textOnly?.attachments).toBeUndefined();
      expect(payload.text).toBe('');

      publishCount = 10;
      const run10 = spawnBasicRun(runStore, { key: 'wave2:delivery10', title: '写十份文档' });
      await worker.drainQueuedRuns(3);
      const rows10 = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at DESC",
        )
        .all(run10.id) as Array<{ content_json: string }>;
      const payload10 = JSON.parse(rows10[0]!.content_json) as {
        blocks?: Array<{ type: string; items?: unknown[] }>;
      };
      const group10 = payload10.blocks?.find((b) => b.type === 'delivery_group');
      expect(group10?.items).toHaveLength(10);
    } finally {
      h.cleanup();
    }
  });

  it('surfaces deliverables in their own bubble even when acceptance fails, and dedupes rewrites by path', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const spawned = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'wave2:failed-with-deliverable',
        trace_id: 'tr_wave2_failed_delivery',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '三篇彼此完全无关的短篇随笔（中文）',
        intent: '写三篇短篇随笔',
        acceptance_criteria: ['篇幅适中'],
        mode: 'react',
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 120_000,
          durability: 'async',
        },
        input_refs: [],
      });
      let publishCalls = 0;
      let executeCalls = 0;
      const adapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Drafting Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          publishCalls += 1;
          executeCalls += 1;
          const content = Buffer.from(`# 随笔\n\n第 ${publishCalls} 稿。\n`, 'utf8');
          const pub = ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title: '三篇随笔.md',
            artifactKind: 'markdown',
            mimeType: 'text/markdown',
            bytes: content,
            tags: ['worker_deliverable'],
            sourcePath: '三篇随笔.md',
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '三篇随笔已经写好。',
            artifacts: [
              {
                path: '三篇随笔.md',
                title: '三篇随笔.md',
                artifactKind: 'markdown' as const,
                mimeType: 'text/markdown',
                bytes: content.byteLength,
                ...(pub ? { libraryItemId: pub.libraryItemId } : {}),
              },
            ],
            acceptancePassed: true,
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(adapter);
      const worker = new RunWorker(h.db, runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
        watchObserver: {
          inspectCarrierFloor: async () => ({
            passed: false,
            status: 'failed' as const,
            note: 'carrier failed:deliverable_defect:第三篇字数略少，还没达到约定要求',
            acceptance_evidence: [
              {
                check_id: 'carrier.file_readable' as const,
                kind: 'deterministic' as const,
                status: 'failed' as const,
                summary_ref: '第三篇字数略少，还没达到约定要求',
              },
            ],
            checks: [
              {
                check_id: 'carrier.file_readable' as const,
                kind: 'deterministic' as const,
                status: 'failed' as const,
                summary_ref: '第三篇字数略少，还没达到约定要求',
                failure_class: 'deliverable_defect' as const,
              },
            ],
            failure_class: 'deliverable_defect' as const,
            carrier_floor_used: true as const,
          }),
        },
      });
      await worker.drainQueuedRuns(3);
      const runRow = h.db
        .prepare('SELECT status, summary_md FROM runs WHERE id = ?')
        .get(spawned.run.id) as {
        status: string;
        summary_md: string;
      };
      expect(runRow.status).toBe('failed');
      expect(runRow.summary_md).toBe(
        '「三篇彼此完全无关的短篇随笔（中文）」已经做好了一部分，成品放在下面的卡片里；还有一处没能完全达到约定，我先如实停在这里。',
      );
      // Internal check notes never leak into the user-facing presentation.
      expect(runRow.summary_md).not.toContain('第三篇字数略少');
      // ADR-0069 Phase 3: carrier failure -> fuse-bounded repair (2 no-progress repairs) -> degrade with deliverables.
      expect(executeCalls).toBe(3);
      const taskState = h.db
        .prepare(
          'SELECT defect_repair_attempts, idempotency_keys_json FROM task_acceptance_state WHERE root_run_id = ?',
        )
        .get(spawned.run.id) as
        { defect_repair_attempts: number; idempotency_keys_json: string } | undefined;
      expect(taskState?.defect_repair_attempts).toBe(2);
      expect((JSON.parse(taskState?.idempotency_keys_json ?? '[]') as string[]).length).toBe(2);
      const repairDecisions = h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE run_id = ? AND action = 'repair'",
        )
        .get(spawned.run.id) as { cnt: number };
      expect(repairDecisions.cnt).toBe(2);
      const rows = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at ASC",
        )
        .all(spawned.run.id) as Array<{ content_json: string }>;
      expect(rows).toHaveLength(2);
      const textPayload = JSON.parse(rows[0]!.content_json) as { text?: string };
      expect(textPayload.text).toContain('已经做好了一部分');
      const deliveryPayload = JSON.parse(rows[1]!.content_json) as {
        blocks?: Array<{ type: string; items?: Array<{ title: string }> }>;
        attachments?: unknown[];
      };
      const group = deliveryPayload.blocks?.find((b) => b.type === 'delivery_group');
      expect(group?.items).toHaveLength(1);
      expect(group?.items?.[0]?.title).toBe('三篇随笔.md');
      expect(deliveryPayload.attachments).toBeUndefined();
      const libCount = h.db
        .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
        .get(spawned.run.id) as { cnt: number };
      expect(libCount.cnt).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('keeps a living checklist: revises steps, preserves ids, supports 100 steps, and finalizes pending on failure', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:living-plan' });
      const created = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: { steps: [{ title: '起稿' }, { title: '润色' }, { title: '装进收藏' }] },
      });
      const [draft, polish, publish] = created.steps;
      expect(draft?.status).toBe('running');

      // Revise the full list as reality changes: keep ids, reorder, drop obsolete steps, add new.
      const revised = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: {
          steps: [
            { id: draft!.id, title: '起稿与结构' },
            { id: publish!.id, title: '装进收藏' },
            { title: '补一版插图' },
          ],
        },
      });
      expect(revised.plan_version).toBeGreaterThan(created.plan_version);
      expect(revised.steps.map((s) => s.title)).toEqual(['起稿与结构', '装进收藏', '补一版插图']);
      expect(revised.steps[0]?.id).toBe(draft!.id);
      expect(revised.steps[0]?.status).toBe('running');
      expect(revised.steps[2]?.status).toBe('pending');
      expect(listRunPlanSteps(h.db, run.id).some((s) => s.id === polish!.id)).toBe(false);

      // Jump to a later step; the prior running step closes as done.
      const jumped = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: { advance_to: '装进收藏' },
      });
      expect(jumped.steps.map((s) => s.status)).toEqual(['done', 'running', 'pending']);

      // Edit statuses, including blocked and reopening finished work.
      const patched = applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: {
          update_steps: [
            { step: '补一版插图', status: 'blocked' },
            { step: '起稿与结构', status: 'running' },
            { step: '装进收藏', summary: '检查封面与标题' },
          ],
        },
      });
      expect(patched.steps.map((s) => s.status)).toEqual(['running', 'done', 'blocked']);
      expect(patched.steps[1]?.summary).toBe('检查封面与标题');

      // The active pointer can jump straight to a blocked step and reopen it.
      applyWorkerPlanUpdate(h.db, { runId: run.id, input: { advance_to: '补一版插图' } });
      let steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'running']);

      applyWorkerPlanUpdate(h.db, { runId: run.id, input: { complete_current: true } });
      reopenLastPlanStepForAcceptance(h.db, run.id);
      steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'running']);

      // Large, long-horizon task plans scale to 100 steps and reject more than that.
      const longRun = spawnBasicRun(runStore, { key: 'wave2:long-plan' });
      const longSteps = Array.from({ length: 100 }, (_, i) => ({ title: `阶段 ${i + 1}` }));
      const createdLong = applyWorkerPlanUpdate(h.db, {
        runId: longRun.id,
        input: { steps: longSteps },
      });
      expect(createdLong.steps).toHaveLength(100);
      expect(createdLong.steps[99]?.seq).toBe(99);
      expect(() =>
        applyWorkerPlanUpdate(h.db, {
          runId: longRun.id,
          input: { add_steps: [{ title: '第 101 步' }] },
        }),
      ).toThrow(/at most 100/);
      expect(() =>
        applyWorkerPlanUpdate(h.db, {
          runId: longRun.id,
          input: {
            update_steps: [
              { step: '阶段 1', status: 'running' },
              { step: '阶段 2', status: 'running' },
            ],
          },
        }),
      ).not.toThrow();

      runStore.transitionRun(run.id, 'running');
      runStore.transitionRun(run.id, 'failed', { reason: 'boom' });
      steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'failed']);
    } finally {
      h.cleanup();
    }
  });

  it('deduplicates reopened deliverables and delivers only the latest copy per title', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const registry = new WorkerRegistry();
      const adapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Reopen Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title: '灯亮着的时候.md',
            artifactKind: 'markdown',
            mimeType: 'text/markdown',
            bytes: Buffer.from('# 旧稿\n', 'utf8'),
          });
          await new Promise((resolve) => setTimeout(resolve, 8));
          ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title: '灯亮着的时候.md',
            artifactKind: 'markdown',
            mimeType: 'text/markdown',
            bytes: Buffer.from('# 新稿\n', 'utf8'),
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '写好了。',
            artifacts: [],
            acceptancePassed: true,
          };
        },
      };
      registry.register(adapter);
      const worker = new RunWorker(h.db, runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
      });
      const run = spawnBasicRun(runStore, { key: 'wave2:dedupe-delivery', title: '写一篇文章' });
      await worker.drainQueuedRuns(3);
      const rows = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at ASC",
        )
        .all(run.id) as Array<{ content_json: string }>;
      expect(rows).toHaveLength(2);
      const delivery = JSON.parse(rows[1]!.content_json) as {
        blocks?: Array<{
          type: string;
          items?: Array<{ title: string; bytes: number }>;
        }>;
      };
      const group = delivery.blocks?.find((b) => b.type === 'delivery_group');
      expect(group?.items).toHaveLength(1);
      expect(group?.items?.[0]?.bytes).toBe(Buffer.byteLength('# 新稿\n', 'utf8'));
    } finally {
      h.cleanup();
    }
  });

  it('includes personality proposals in the requests ledger and serves clean detail for approvals, cards & proposals', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const steward = new MemorySteward(h.db, h.gateway);
      const projector = new IdentityAndMarkdownProjector(h.db, steward);
      projector.syncIdentityDocs();
      const wsHub = new RealtimeWsHub(h.db);
      const router = new MainTurnRouter(h.db, runStore, steward, h.gateway, wsHub, undefined, {
        dataDir: h.dir,
        projector,
      });
      const auth = new AuthAndPairingService(h.db);
      const approvalGate = new ApprovalGate(h.db);
      const attentionGate = new AttentionGate(h.db);
      const { app } = createInteractionApp({
        db: h.db,
        dataDir: h.dir,
        auth,
        wsHub,
        router,
        runStore,
        approvalGate,
        steward,
        projector,
        attentionGate,
        gateway: h.gateway,
      });

      const inviteRes = await app.request('/api/pairing/invites', {
        method: 'POST',
        body: '{}',
      });
      const invite = (await inviteRes.json()) as { invite_id: string; one_time_secret: string };
      const redeemRes = await app.request('/api/pairing/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          invite_id: invite.invite_id,
          one_time_secret: invite.one_time_secret,
          device_name: 'Wave2 Test',
          platform: 'web',
        }),
      });
      const cookie = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const headers = {
        cookie,
        host: 'ailora.local',
        origin: 'https://ailora.local',
        'content-type': 'application/json',
      };
      const authedApp = {
        request: (path: string, init?: RequestInit) =>
          app.request(path, {
            ...init,
            headers: {
              ...headers,
              ...((init?.headers as Record<string, string> | undefined) ?? {}),
            },
          }),
      };

      const run = spawnBasicRun(runStore, { key: 'wave2:requests', title: '发一封确认信' });
      const nowIso = new Date().toISOString();
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO approvals (
               id, run_id, card_message_id, idempotency_key, connector, destination,
               use_case, impact_summary, script_preview, scope, risk_tier, status,
               expires_at, created_at
             ) VALUES ('apr_req', ?, 'card_req_msg', 'apr_req_key', 'email',
               'friend@example.com', 'send_digest', '把本周书单寄给朋友', 'send email',
               'once', 'medium', 'pending', '2027-01-01T00:00:00.000Z', ?)`,
          )
          .run(run.id, nowIso);
        h.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, created_at)
             VALUES ('card_req_msg', 'thread_main', 'card', ?, ?)`,
          )
          .run(
            JSON.stringify({
              id: 'card_req_msg',
              kind: 'approval',
              title: '把本周书单寄给朋友',
              status: 'pending',
              expires_at: '2027-01-01T00:00:00.000Z',
            }),
            nowIso,
          );
        // Structured question card
        h.db
          .prepare(
            `INSERT INTO interaction_cards (
               id, thread_id, message_id, card_kind, title, questions_json, status,
               blocks_presence, expires_at, created_at, updated_at
             ) VALUES ('crd_req', 'thread_main', 'msg_req_card', 'question', '挑一盏灯',
               ?, 'answered', 0, NULL, ?, ?)`,
          )
          .run(
            JSON.stringify([
              {
                id: 'q1',
                prompt: '今晚想用哪盏灯？',
                kind: 'single_select',
                required: true,
                options: [
                  { id: 'warm', label: '暖黄纸灯' },
                  { id: 'white', label: '素白台灯' },
                ],
              },
            ]),
            nowIso,
            nowIso,
          );
        h.db
          .prepare(
            `UPDATE interaction_cards SET answers_json = ?, resolved_at = ? WHERE id = 'crd_req'`,
          )
          .run(JSON.stringify({ q1: 'warm' }), nowIso);
        h.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, created_at)
             VALUES ('msg_req_card', 'thread_main', 'card', ?, ?)`,
          )
          .run(
            JSON.stringify({
              id: 'msg_req_card',
              card_kind: 'question',
              title: '挑一盏灯',
              prompt: '今晚想用哪盏灯？',
              status: 'answered',
            }),
            nowIso,
          );
      });

      const proposal = createPersonalityProposal({
        db: h.db,
        docKey: 'SOUL.md',
        proposedContentMd: '# 心性\n\n静水流深，偶尔也添一点俏皮。',
        reason: '最近聊天里希望我多一点玩笑',
        threadId: 'thread_main',
      });
      expect(proposal.ok).toBe(true);
      const proposalId = proposal.proposal_id!;

      const listRes = await authedApp.request('/api/requests');
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as {
        items: Array<{ id: string; source_kind: string; status: string }>;
      };
      expect(list.items.some((it) => it.id === 'apr_req' && it.source_kind === 'approval')).toBe(
        true,
      );
      expect(list.items.some((it) => it.id === 'msg_req_card' && it.source_kind === 'card')).toBe(
        true,
      );
      expect(list.items.some((it) => it.id === proposalId && it.source_kind === 'proposal')).toBe(
        true,
      );

      const approvalDetailRes = await authedApp.request('/api/requests/apr_req');
      expect(approvalDetailRes.status).toBe(200);
      const approvalDetail = (await approvalDetailRes.json()) as {
        source_kind: string;
        approval: { scope: string; risk_tier: string; connector: string };
        run: { id: string; title: string } | null;
      };
      expect(approvalDetail.source_kind).toBe('approval');
      expect(approvalDetail.approval.scope).toBe('once');
      expect(approvalDetail.approval.risk_tier).toBe('medium');
      expect(approvalDetail.run?.id).toBe(run.id);

      const cardDetailRes = await authedApp.request('/api/requests/msg_req_card');
      expect(cardDetailRes.status).toBe(200);
      const cardDetail = (await cardDetailRes.json()) as {
        source_kind: string;
        questions: Array<{ prompt: string; options: Array<{ label: string }> }>;
        answers: Record<string, string>;
        decided_at: string | null;
      };
      expect(cardDetail.source_kind).toBe('card');
      expect(cardDetail.questions[0]?.prompt).toBe('今晚想用哪盏灯？');
      expect(cardDetail.answers).toEqual({ q1: 'warm' });
      expect(cardDetail.decided_at).toBeTruthy();

      const proposalDetailRes = await authedApp.request(`/api/requests/${proposalId}`);
      expect(proposalDetailRes.status).toBe(200);
      const proposalDetail = (await proposalDetailRes.json()) as {
        source_kind: string;
        proposal: { doc_key: string; diff_md: string; reason_md: string; status: string };
      };
      expect(proposalDetail.source_kind).toBe('proposal');
      expect(proposalDetail.proposal.doc_key).toBe('SOUL.md');
      expect(proposalDetail.proposal.diff_md).toContain('俏皮');
      expect(proposalDetail.proposal.status).toBe('pending');
    } finally {
      h.cleanup();
    }
  });
});
