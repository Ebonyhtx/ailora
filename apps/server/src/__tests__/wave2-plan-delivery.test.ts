import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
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
  DualModeTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { BuiltInRunWorker, RunStore, projectRunFootprint } from '../orchestrator/index.js';
import {
  AttentionTriageEngine,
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
        doGenerate: async () => ({
          content: [{ type: 'text', text: '好的。' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 4, reasoning: 0 },
          },
          warnings: [],
        }),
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

  it('projects old runs without plan via has_plan=false fallback while retaining raw execution records', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:legacy', title: '旧任务' });
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, status, idempotency_key,
               detail_md, started_at, finished_at
             ) VALUES ('step_legacy_1', ?, 0, '旧执行步骤', 'worker.read', 'succeeded',
               'wk_legacy_1', '旧记录', ?, ?)`,
          )
          .run(run.id, '2026-12-14T08:00:00.000Z', '2026-12-14T08:01:00.000Z');
      });
      const projection = projectRunFootprint(h.db, run.id);
      expect(projection?.has_plan).toBe(false);
      expect(projection?.steps).toHaveLength(0);
      expect(projection?.legacy_steps).toHaveLength(1);
      expect(projection?.legacy_steps[0]?.name).toBe('旧执行步骤');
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
      })) as { ok: boolean; steps: Array<{ status: string }> };
      expect(res2.ok).toBe(true);
      expect(res2.steps.map((s) => s.status)).toEqual(['done', 'running', 'pending']);

      const bad = (await exec(tools.update_plan, { advance_to: '不存在的步骤' })) as {
        ok: boolean;
        error?: string;
      };
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain('not found');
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
      const worker = new BuiltInRunWorker(h.db, runStore, h.gateway, undefined, {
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
      // Legacy attachments mirror the same items for older clients.
      expect(payload.attachments).toHaveLength(3);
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
      expect(textOnly?.text).toBe('三份文档都写好了。');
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

  it('keeps one stable checklist across retries, rejects skip/replace, and finalizes pending steps on failure', () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const run = spawnBasicRun(runStore, { key: 'wave2:stable-plan' });
      applyWorkerPlanUpdate(h.db, {
        runId: run.id,
        input: { steps: [{ title: '起稿' }, { title: '润色' }, { title: '装进收藏' }] },
      });
      expect(() =>
        applyWorkerPlanUpdate(h.db, {
          runId: run.id,
          input: { steps: [{ title: '新计划' }] },
        }),
      ).toThrow(/already exists/);
      expect(() =>
        applyWorkerPlanUpdate(h.db, {
          runId: run.id,
          input: { advance_to: '3' },
        }),
      ).toThrow(/Advance in order/);
      applyWorkerPlanUpdate(h.db, { runId: run.id, input: { advance_to: '2' } });
      let steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'running', 'pending']);

      applyWorkerPlanUpdate(h.db, { runId: run.id, input: { complete_current: true } });
      reopenLastPlanStepForAcceptance(h.db, run.id);
      steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'running', 'pending']);

      runStore.transitionRun(run.id, 'running');
      runStore.transitionRun(run.id, 'failed', { reason: 'boom' });
      steps = listRunPlanSteps(h.db, run.id);
      expect(steps.map((s) => s.status)).toEqual(['done', 'failed', 'skipped']);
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
      const worker = new BuiltInRunWorker(h.db, runStore, h.gateway, undefined, {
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
      projector.syncThreeIdentityDocs();
      const wsHub = new RealtimeWsHub(h.db);
      const router = new DualModeTurnRouter(h.db, runStore, steward, h.gateway, wsHub, undefined, {
        dataDir: h.dir,
        projector,
      });
      const auth = new AuthAndPairingService(h.db);
      const approvalGate = new ApprovalGate(h.db);
      const triage = new AttentionTriageEngine(h.db);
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
        triage,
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
