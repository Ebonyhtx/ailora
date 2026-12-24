import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asSchema } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { MainTurnResponseSchema, getToolDefinition, type ActionReceipt } from '@ailora/protocol';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  ActionReceiptLedger,
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
  runCompatCutover,
  wrapToolsWithActionReceipts,
} from '../interaction/index.js';
import {
  AILORA_DIRECT_TURN_RESPONSE_CONTRACT,
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
import { toolsForProfile } from '../interaction/tool-metadata.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import {
  AILORA_HANDBOOK_VERSION,
  AILORA_SELF_HANDBOOK,
  buildSelfManifestText,
  resolveAvatarAssetManifest,
} from '../interaction/self-handbook.js';
import {
  buildStructuredTurnCorrectionPrompt,
  validateMainTurnResponse,
} from '../interaction/receipt-invariants.js';
import { resolveTurnControl } from '../interaction/turn-control.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore, projectRunFootprint } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  buildLegacyEpisodeFromSummary,
  estimateTextTokens,
  insertEpisode,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

type StreamChunkList = Array<Record<string, unknown>>;

function rawTextStream(text: string): StreamChunkList {
  return [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 12, text: 12, reasoning: 0 },
      },
    },
  ];
}

function textStream(
  text: string,
  actionClaims: readonly { receipt_id: string; claim_kind: string }[] = [],
): StreamChunkList {
  return rawTextStream(JSON.stringify({ action_claims: actionClaims, reply_text: text }));
}

function toolCallStream(toolName: string, input: unknown): StreamChunkList {
  return [
    {
      type: 'tool-call',
      toolCallId: `tc_${toolName}_1`,
      toolName,
      input: JSON.stringify(input),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: {
        inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
    },
  ];
}

function multiToolCallStream(
  calls: readonly { readonly id: string; readonly toolName: string; readonly input: unknown }[],
): StreamChunkList {
  return [
    ...calls.map((call) => ({
      type: 'tool-call',
      toolCallId: call.id,
      toolName: call.toolName,
      input: JSON.stringify(call.input),
    })),
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: {
        inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
    },
  ];
}

function createManualStream(): {
  readonly stream: ReadableStream;
  push(chunk: unknown): void;
  close(): void;
} {
  let controller!: ReadableStreamDefaultController<unknown>;
  const stream = new ReadableStream<unknown>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    stream: stream as unknown as ReadableStream,
    push(chunk) {
      controller.enqueue(chunk);
    },
    close() {
      controller.close();
    },
  };
}

function finishChunks(): Record<string, unknown>[] {
  return [
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
    },
  ];
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for test condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createAgentTestCtx(options: {
  readonly streams: readonly StreamChunkList[];
  readonly generates?: readonly string[];
  readonly openStream?: (callIndex: number) => Promise<ReadableStream>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-agent-core-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('agent-core-test-master-key');
  vault.setSecret('cred://openai', 'sk-test-key');

  let streamIndex = 0;
  const generateQueue = [...(options.generates ?? [])];
  const streamRequests: unknown[] = [];
  let llmCalls = 0;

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
        doGenerate: async () => {
          llmCalls += 1;
          const text = generateQueue.shift() ?? '好的。';
          return {
            content: [{ type: 'text', text }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
            warnings: [],
          };
        },
        doStream: async (request: unknown) => {
          llmCalls += 1;
          streamRequests.push(request);
          const callIndex = streamIndex;
          streamIndex += 1;
          if (options.openStream) {
            const stream = await options.openStream(callIndex);
            return { stream: stream as never };
          }
          const chunks = options.streams[callIndex] ?? textStream('好的。');
          return {
            stream: simulateReadableStream({ chunks: chunks as never }),
          };
        },
      }),
  });

  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  projector.syncIdentityDocs();
  const wsHub = new RealtimeWsHub(db);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    dataDir: dir,
    projector,
  });
  const auth = new AuthAndPairingService(db);
  const approvalGate = new ApprovalGate(db);
  const attentionGate = new AttentionGate(db);
  const { app } = createInteractionApp({
    db,
    dataDir: dir,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
  });

  return {
    dir,
    db,
    router,
    app,
    projector,
    steward,
    wsHub,
    streamRequests,
    llmCalls: () => llmCalls,
    cleanup: () => {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function getAuthHeaders(app: {
  request: (path: string, init?: RequestInit) => Response | Promise<Response>;
}): Promise<Record<string, string>> {
  const inviteRes = await app.request('/api/pairing/invites', { method: 'POST', body: '{}' });
  const invite = (await inviteRes.json()) as { invite_id: string; one_time_secret: string };
  const redeemRes = await app.request('/api/pairing/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      invite_id: invite.invite_id,
      one_time_secret: invite.one_time_secret,
      device_name: 'Agent Core Test',
      platform: 'web',
    }),
  });
  expect(redeemRes.status).toBe(200);
  const cookie = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return {
    cookie,
    host: 'ailora.local',
    origin: 'https://ailora.local',
    'content-type': 'application/json',
  };
}

describe('Wave 1 — One Agent Core, Turn profile, delegate_worker & post-turn validator', () => {
  it('routes a three-Markdown request through one self-contained delegate_worker Task', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('delegate_worker', {
          goal: '写三份 Markdown 文档：春、夏、秋，每份约 200 字，并保存到收藏。',
          acceptance_criteria: ['三份文档各一个文件', '全部保存到收藏'],
          deliverables: [
            { kind: 'file', description: '春.md' },
            { kind: 'file', description: '夏.md' },
            { kind: 'file', description: '秋.md' },
          ],
        }),
        textStream('好，我这就去写，写完放进收藏里。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我写三份 MD 文件，主题是春夏秋，放进收藏。',
      });
      expect(outcome.kind).toBe('direct_reply');
      const runs = ctx.db.prepare('SELECT * FROM runs').all() as Array<{
        id: string;
        title: string;
        status: string;
        worker_adapter: string;
      }>;
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe('queued');
      expect(runs[0]?.worker_adapter).toBe('builtin');
      expect(runs[0]?.title).toBe('三份 Markdown 文档：春、夏、秋');

      const metaRow = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runs[0]!.id) as { value_json: string };
      const meta = JSON.parse(metaRow.value_json) as {
        task_kind: string;
        intent: string;
        delegate: {
          goal: string;
          acceptance_criteria: string[];
          deliverables: Array<{ kind: string; description: string }>;
        };
      };
      expect(meta.task_kind).toBe('document');
      expect(meta.delegate.acceptance_criteria).toEqual(['三份文档各一个文件', '全部保存到收藏']);
      expect(meta.delegate.deliverables).toHaveLength(3);
      expect(meta.intent).toContain('Acceptance criteria:');
      expect(meta.intent).toContain('Deliverables:');
      expect(meta.intent).toContain('春.md');
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('好，我这就去写，写完放进收藏里。');
      expect(reply.text).not.toContain('已经交办到台下了');
      const receipt = ctx.db
        .prepare(
          'SELECT tool_name, status, effect_kind, run_id, safe_summary_key, turn_id FROM action_receipts',
        )
        .get() as {
        tool_name: string;
        status: string;
        effect_kind: string;
        run_id: string;
        safe_summary_key: string;
        turn_id: string;
      };
      expect(receipt).toEqual({
        tool_name: 'delegate_worker',
        status: 'ok',
        effect_kind: 'task_delegated',
        run_id: runs[0]!.id,
        safe_summary_key: 'task_delegated',
        turn_id: outcome.streamId,
      });
    } finally {
      ctx.cleanup();
    }
  });

  it('delegates three requested apps to three separate interactive-app Tasks', async () => {
    const apps = [
      { title: '读书清单', goal: '创建一个应用「读书清单」：可以添加、勾选和删除想读的书。' },
      { title: '饮水记录', goal: '创建一个应用「饮水记录」：记录每天喝了几杯水。' },
      { title: '番茄钟', goal: '创建一个应用「番茄钟」：25 分钟专注计时器，可暂停和重置。' },
    ] as const;
    const ctx = createAgentTestCtx({
      streams: [
        multiToolCallStream(
          apps.map((app, index) => ({
            id: `tc_app_${index}`,
            toolName: 'delegate_worker',
            input: {
              goal: app.goal,
              acceptance_criteria: [`打开后标题是「${app.title}」`, '核心操作可交互'],
              deliverables: [{ kind: 'app', description: app.title }],
            },
          })),
        ),
        textStream('好，三个应用我分别安排下去了，做好会各自放到桌前。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我创建三个应用：读书清单、饮水记录和番茄钟。',
      });
      expect(outcome.kind).toBe('direct_reply');
      const runs = ctx.db.prepare('SELECT * FROM runs ORDER BY rowid').all() as Array<{
        id: string;
        title: string;
        status: string;
      }>;
      expect(runs).toHaveLength(3);
      expect(new Set(runs.map((run) => run.id)).size).toBe(3);
      const goals: string[] = [];
      for (const [index, run] of runs.entries()) {
        expect(run.status).toBe('queued');
        const metaRow = ctx.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(run.id) as { value_json: string };
        const meta = JSON.parse(metaRow.value_json) as {
          task_kind: string;
          delegate: { goal: string; deliverables: Array<{ kind: string }> };
        };
        expect(meta.task_kind).toBe('interactive_app');
        expect(meta.delegate.goal).toBe(apps[index]!.goal);
        expect(meta.delegate.deliverables).toEqual([
          { kind: 'app', description: apps[index]!.title },
        ]);
        goals.push(meta.delegate.goal);
        expect(run.title.length).toBeGreaterThan(0);
      }
      expect(new Set(goals).size).toBe(3);
    } finally {
      ctx.cleanup();
    }
  });

  it('isolates project_apps briefs from the main-authored project summary so one app style cannot leak into siblings', async () => {
    const apps = [
      {
        key: 'corridor-light',
        title: '楼道里的灯',
        goal: '创建应用「楼道里的灯」：夜晚楼道感应灯的小故事与开关互动。',
      },
      {
        key: 'river-letter',
        title: '河边的信',
        goal: '创建应用「河边的信」：把河岸四季写成可翻阅的信笺。',
      },
      {
        key: 'clock-shop',
        title: '修表铺',
        goal: '创建应用「修表铺」：给旧钟表上弦、调时的安静小工具。',
      },
    ] as const;
    const userRequest =
      '帮我把这三篇文章分别做成三个小应用，每篇保持自己的气质，不要都做成一样的风格。';
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('delegate_worker', {
          goal: '把《楼道里的灯》做成应用，建议整体使用暗调底色和冷峻的黑夜氛围。',
          project_apps: apps,
        }),
        textStream('好，三个应用我分别交下去了，每篇会按自己的气质来做。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: userRequest,
      });
      expect(outcome.kind).toBe('direct_reply');
      const runs = ctx.db.prepare('SELECT id, title FROM runs ORDER BY rowid').all() as Array<{
        id: string;
        title: string;
      }>;
      expect(runs).toHaveLength(3);
      for (const [index, run] of runs.entries()) {
        const metaRow = ctx.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(run.id) as { value_json: string };
        const meta = JSON.parse(metaRow.value_json) as { delegate: { goal: string } };
        expect(meta.delegate.goal).toContain(apps[index]!.goal);
        expect(meta.delegate.goal).toContain(userRequest);
        expect(meta.delegate.goal).not.toContain('暗调底色');
        expect(meta.delegate.goal).not.toContain('楼道里的灯》做成应用');
        for (const sibling of apps) {
          if (sibling.key === apps[index]!.key) continue;
          expect(meta.delegate.goal).not.toContain(sibling.title);
        }
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps steer_worker runtime input schema in parity with the protocol registry including redo', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_steer_parity',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const registry = getToolDefinition('steer_worker');
      expect(registry).toBeDefined();
      expect(registry!.description).toContain('interrupted');
      expect(registry!.description).toContain('redo');
      const runtimeSchema = (
        tools.steer_worker as unknown as {
          inputSchema: { safeParse: (value: unknown) => { success: boolean } };
        }
      ).inputSchema;
      const registrySchema = registry!.inputSchema as unknown as {
        safeParse: (value: unknown) => { success: boolean };
      };
      const samples: unknown[] = [
        { action: 'redo' },
        { run_id: 'run_1', action: 'resume', instruction: '继续' },
        { action: 'steer', instruction: '补充要求' },
        {
          action: 'steer',
          instruction: '补充要求',
          acceptance_criteria: ['新要求'],
          verification_brief: {
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
            artifact_kinds: ['markdown_document'],
          },
        },
        { action: 'steer', acceptance_criteria: ['仅标准'] },
        { action: 'steer', verification_brief: { bogus: true } },
        { action: 'bogus' },
        { action: 'redo', instruction: 'x'.repeat(2001) },
        { action: 'redo', run_id: '' },
      ];
      for (const sample of samples) {
        expect(runtimeSchema.safeParse(sample).success).toBe(
          registrySchema.safeParse(sample).success,
        );
      }
      expect(runtimeSchema.safeParse({ action: 'redo' }).success).toBe(true);
      expect(runtimeSchema.safeParse({ action: 'bogus' }).success).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it('dispatches non-worker delegated roles only through built-in profiles', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_role_delegate',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{
          ok: boolean;
          run_id?: string;
          error_code?: string;
          agent_role?: string;
        }>;
      };
      const externalDenied = await delegate.execute(
        { goal: '核实交付物', agent_role: 'verifier', worker_profile: 'codex' },
        { toolCallId: 'tc_role_ext_denied', messages: [] },
      );
      expect(externalDenied.ok).toBe(false);
      expect(externalDenied.error_code).toBe('ERR_VALIDATION');
      expect(externalDenied.run_id).toBeUndefined();

      const verifier = await delegate.execute(
        { goal: '只读核实交付物是否满足约定', agent_role: 'verifier' },
        { toolCallId: 'tc_role_verifier', messages: [] },
      );
      // Standalone verifier tool dispatch is rejected: verifier runs are created by the
      // acceptance pipeline against a subject run/manifest, never as orphan root tasks.
      expect(verifier.ok).toBe(false);
      expect(verifier.error_code).toBe('ERR_VALIDATION');
      expect(verifier.run_id).toBeUndefined();
      const runCount = (
        ctx.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'").get() as {
          cnt: number;
        }
      ).cnt;
      expect(runCount).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('forces interactive route flags and counts declared artifact kinds in delegate_worker', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_route_flag_delegate',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id?: string; error_code?: string; error?: string }>;
      };
      const app = await delegate.execute(
        {
          goal: '创建一个应用「读书清单」：记录想读的书。',
          deliverables: [{ kind: 'app', description: '读书清单' }],
          route_flags: { interactive_semantics: false },
        },
        { toolCallId: 'tc_route_flag_app', messages: [] },
      );
      expect(app.ok).toBe(true);
      expect(app.run_id).toBeTruthy();
      const appRun = ctx.db
        .prepare(
          'SELECT verification_route, route_rule_id, route_reason_codes_json, verification_brief_json FROM runs WHERE id = ?',
        )
        .get(app.run_id!) as {
        verification_route: string;
        route_rule_id: string;
        route_reason_codes_json: string;
        verification_brief_json: string;
      };
      expect(appRun.verification_route).toBe('independent_eval');
      expect(appRun.route_rule_id).toBe('R-EVAL-01');
      expect(JSON.parse(appRun.route_reason_codes_json)).toContain('interactive_semantics');
      const appBrief = JSON.parse(appRun.verification_brief_json) as {
        flags?: { interactive_semantics?: boolean };
      };
      expect(appBrief.flags?.interactive_semantics).toBe(true);

      const declared = await delegate.execute(
        { goal: '整理一份结果', artifact_kind: ' json_data ' },
        { toolCallId: 'tc_route_flag_artifact_kind', messages: [] },
      );
      expect(declared.ok).toBe(true);
      const declaredRun = ctx.db
        .prepare(
          'SELECT verification_route, route_rule_id, verification_brief_json FROM runs WHERE id = ?',
        )
        .get(declared.run_id!) as {
        verification_route: string;
        route_rule_id: string;
        verification_brief_json: string;
      };
      const declaredBrief = JSON.parse(declaredRun.verification_brief_json) as {
        deliverable_count?: number;
        artifact_kind?: string;
      };
      expect(declaredBrief.deliverable_count).toBe(1);
      expect(declaredBrief.artifact_kind).toBe('json_data');
      expect(declaredRun.verification_route).toBe('surface_only');
      expect(declaredRun.route_rule_id).toBe('R-SURFACE-01');
    } finally {
      ctx.cleanup();
    }
  });

  it('projects control markup from delegated goals, titles, criteria and task metadata', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_projection_delegate',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{
          ok: boolean;
          run_id?: string;
          run_ids?: string[];
          error_code?: string;
          error?: string;
        }>;
      };
      const single = await delegate.execute(
        {
          goal: '写一份夜色笔记</summary><think>hidden</think>并整理',
          acceptance_criteria: ['内容完整</summary>'],
        },
        { toolCallId: 'tc_projection_single', messages: [] },
      );
      expect(single.ok).toBe(true);
      expect(single.run_id).toBeTruthy();
      const singleRow = ctx.db
        .prepare('SELECT title, acceptance_criteria_json FROM runs WHERE id = ?')
        .get(single.run_id!) as { title: string; acceptance_criteria_json: string };
      expect(singleRow.title).toContain('夜色笔记');
      expect(singleRow.title).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
      expect(singleRow.acceptance_criteria_json).toContain('内容完整');
      expect(singleRow.acceptance_criteria_json).not.toMatch(/<\/summary>|<think>|hidden/i);
      const singleMeta = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(single.run_id!) as { value_json: string };
      const singleCheckpoint = ctx.db
        .prepare(
          'SELECT state_json FROM run_checkpoints WHERE run_id = ? ORDER BY step_index ASC LIMIT 1',
        )
        .get(single.run_id!) as { state_json: string };
      expect(JSON.stringify({ singleRow, singleMeta, singleCheckpoint })).not.toMatch(
        /DSML|<\/summary>|<think>|hidden/i,
      );
      expect(JSON.stringify(projectRunFootprint(ctx.db, single.run_id!))).not.toMatch(
        /DSML|<\/summary>|<think>|hidden/i,
      );

      const apps = await delegate.execute(
        {
          goal: '统一整理',
          project_apps: [
            {
              key: 'night-notes',
              title: '夜间笔记</summary><|｜DSML｜| parameter name="x">["a"]',
              goal: '做一个应用</summary><think>hidden</think>',
            },
          ],
        },
        { toolCallId: 'tc_projection_apps', messages: [] },
      );
      expect(apps.ok).toBe(true);
      expect(apps.run_ids).toHaveLength(1);
      const appRow = ctx.db
        .prepare('SELECT title FROM runs WHERE id = ?')
        .get(apps.run_ids![0]!) as { title: string };
      expect(appRow.title).toContain('夜间笔记');
      expect(appRow.title).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
      const appMeta = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(apps.run_ids![0]!) as { value_json: string };
      expect(appMeta.value_json).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
      expect(JSON.stringify(projectRunFootprint(ctx.db, apps.run_ids![0]!))).not.toMatch(
        /DSML|<\/summary>|<think>|hidden/i,
      );

      type ExecTool = {
        execute?: (args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
      };
      const watchOut = (await (tools.manage_watch as ExecTool).execute!(
        {
          action: 'create',
          kind: 'goal',
          title: '追踪夜空</summary><think>hidden</think>',
          subtitle: '观察云层</summary><|｜DSML｜| parameter name="x">["a"]',
        },
        {},
      )) as { ok: boolean; goal_id: string };
      expect(watchOut.ok).toBe(true);
      const goalRow = ctx.db
        .prepare('SELECT title, subtitle FROM goals WHERE id = ?')
        .get(watchOut.goal_id) as { title: string; subtitle: string | null };
      expect(goalRow.title).toContain('追踪夜空');
      expect(JSON.stringify(goalRow)).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);

      const commitOut = (await (tools.manage_commitment as ExecTool).execute!(
        {
          action: 'create_recurring',
          kind: 'agent',
          permission_mode: 'ask',
          cron_expr: '0 9 * * *',
          title: '晨间整理</summary><think>hidden</think>',
          reminder_text: '整理昨天记录</summary><|｜DSML｜| parameter name="x">["a"]',
          track_in_watch: true,
          goal_title: '每日整理</summary><think>hidden</think>',
          goal_subtitle: '说明</summary><think>hidden</think>',
        },
        {},
      )) as { ok: boolean; routine_id: string; goal_id: string | null };
      expect(commitOut.ok).toBe(true);
      const routineRow = ctx.db
        .prepare('SELECT title, config_json FROM routines WHERE id = ?')
        .get(commitOut.routine_id) as { title: string; config_json: string };
      const linkedGoal = ctx.db
        .prepare('SELECT title, subtitle FROM goals WHERE id = ?')
        .get(commitOut.goal_id) as { title: string; subtitle: string | null };
      expect(routineRow.title).toContain('晨间整理');
      expect(linkedGoal.title).toContain('每日整理');
      expect(JSON.stringify({ routineRow, linkedGoal })).not.toMatch(
        /DSML|<\/summary>|<think>|hidden/i,
      );
    } finally {
      ctx.cleanup();
    }
  });

  it('blocks a parallel manage_watch goal create while a tracked routine_setup slip is pending', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_pending_routine_watch_guard',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      type ExecTool = {
        execute?: (args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
      };
      const commitment = (await (tools.manage_commitment as ExecTool).execute!(
        {
          action: 'create_recurring',
          kind: 'agent',
          cron_expr: '0 8 * * *',
          title: '每日 AI 头条简报',
          source_text: '每天早上 8:00 发一份 AI 头条简报，同时在关注里建一个追踪目标。',
          track_in_watch: true,
          goal_title: '每日 AI 头条追踪',
          goal_subtitle: '持续跟进每天的 AI 头条',
        },
        {},
      )) as {
        ok: boolean;
        pending_authorization?: boolean;
        will_create_goal?: boolean;
      };
      expect(commitment.ok).toBe(true);
      expect(commitment.pending_authorization).toBe(true);
      expect(commitment.will_create_goal).toBe(true);
      expect(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

      const watch = (await (tools.manage_watch as ExecTool).execute!(
        {
          action: 'create',
          kind: 'goal',
          title: '每日 AI 头条追踪',
          subtitle: '持续跟进每天的 AI 头条',
        },
        {},
      )) as { ok: boolean; error?: string };
      expect(watch.ok).toBe(false);
      expect(watch.error).toContain('pending routine confirmation');
      expect(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

      // An expired pending slip no longer blocks a legitimate new Watch goal.
      ctx.db
        .prepare(
          `UPDATE interaction_cards SET expires_at = ?
           WHERE card_kind = 'routine_setup' AND status = 'pending'`,
        )
        .run(new Date(Date.now() - 60_000).toISOString());
      const watchAfterExpiry = (await (tools.manage_watch as ExecTool).execute!(
        {
          action: 'create',
          kind: 'goal',
          title: '每日 AI 头条追踪',
          subtitle: '持续跟进每天的 AI 头条',
        },
        {},
      )) as { ok: boolean; error?: string };
      expect(watchAfterExpiry.ok).toBe(true);
      expect(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 1 });
    } finally {
      ctx.cleanup();
    }
  });

  it('derives route decisions from projected acceptance criteria and never persists control markup', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const store = new RunStore(ctx.db);
      const noisyOnly = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'agent-core-route-projection-noise',
        trace_id: 'tr_route_projection_noise',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '简单文档</summary><think>hidden</think>',
        intent: '写一份简单文档</summary><think>hidden</think>',
        acceptance_criteria: ['</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          check_criteria: [{ check_id: 'doc.file_exists' }],
        },
      }).run;
      expect(noisyOnly.verification_route).toBe('independent_eval');
      expect(noisyOnly.route_rule_id).toBe('R-EVAL-01');
      expect(noisyOnly.title).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
      expect(noisyOnly.acceptance_criteria_json).toBe('[]');

      const meaningful = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'agent-core-route-projection-meaningful',
        trace_id: 'tr_route_projection_meaningful',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '带核验文档',
        intent: '写一份带核验的文档',
        acceptance_criteria: ['保留事实</summary><think>hidden</think>'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          check_criteria: [{ check_id: 'doc.file_exists' }],
        },
      }).run;
      expect(meaningful.verification_route).toBe('independent_eval');
      expect(meaningful.route_rule_id).toBe('R-EVAL-01');
      expect(meaningful.acceptance_criteria_json).toContain('保留事实');
      expect(JSON.stringify(meaningful)).not.toMatch(/DSML|<\/summary>|<think>|hidden/i);
      expect(JSON.stringify(projectRunFootprint(ctx.db, meaningful.id))).not.toMatch(
        /DSML|<\/summary>|<think>|hidden/i,
      );
    } finally {
      ctx.cleanup();
    }
  });

  it('resolves unique near-match library context refs and fails closed on unknown refs', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const realId = 'lib_4907398e-2373-4d79-804d-de29cb1ad5dc';
      ctx.db
        .prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, 'markdown', 'text/markdown', 'hash', 'library/test.md', 10, '[]', ?)`,
        )
        .run(realId, '冬晨的物候', new Date().toISOString());
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_context_refs',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id?: string; error_code?: string; error?: string }>;
      };
      const typo = 'lib_4907398e-2373-4d79-8044-de29cb1ad5dc';
      const annotated = `Collection item ${realId}（markdown 文档《冬晨的物候》）`;
      const resolved = await delegate.execute(
        { goal: '把原文收进应用', context_refs: [typo, realId, annotated] },
        { toolCallId: 'tc_refs_ok', messages: [] },
      );
      expect(resolved.ok).toBe(true);
      const metaRow = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(resolved.run_id!) as { value_json: string };
      const meta = JSON.parse(metaRow.value_json) as {
        input_refs: string[];
        delegate: { context_refs: string[] };
      };
      expect(meta.input_refs).toEqual([realId]);
      expect(meta.delegate.context_refs).toEqual([realId]);

      const unknown = await delegate.execute(
        { goal: '把原文收进应用', context_refs: ['lib_totally_unknown_item'] },
        { toolCallId: 'tc_refs_bad', messages: [] },
      );
      expect(unknown.ok).toBe(false);
      expect(unknown.error_code).toBe('ERR_VALIDATION');
      expect(unknown.error).toContain('lib_totally_unknown_item');
    } finally {
      ctx.cleanup();
    }
  });

  it('detects multi-app wording in delegated task kind inference', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_multi_app_kind',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id: string }>;
      };
      const res = await delegate.execute(
        { goal: '创建三个相互独立的轻快应用之一：静心清单。' },
        { toolCallId: 'tc_multi_kind', messages: [] },
      );
      expect(res.ok).toBe(true);
      const metaRow = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(res.run_id) as { value_json: string };
      expect((JSON.parse(metaRow.value_json) as { task_kind: string }).task_kind).toBe(
        'interactive_app',
      );
    } finally {
      ctx.cleanup();
    }
  });

  it('scopes worker steering/inspection to the current thread and requires explicit trash targets', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const store = new RunStore(ctx.db);
      const baseRun = {
        schema_version: '1.0' as const,
        trace_id: 'tr_scope',
        acceptance_criteria: [],
        mode: 'react' as const,
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async' as const,
        },
        input_refs: [],
      };
      const nowIso = new Date().toISOString();
      ctx.db
        .prepare(
          `INSERT INTO threads (id, kind, title, created_at, updated_at)
           VALUES ('thread_other', 'branch', '另一条支线', ?, ?)`,
        )
        .run(nowIso, nowIso);
      const other = store.spawnRun({
        ...baseRun,
        idempotency_key: 'scope_other',
        thread_id: 'thread_other',
        session_key: 'ailora:web:thread_other',
        title: 'Other thread task',
        intent: 'other thread work',
      });
      const own = store.spawnRun({
        ...baseRun,
        idempotency_key: 'scope_own',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: 'Own thread task',
        intent: 'own thread work',
      });
      ctx.db
        .prepare(
          `INSERT INTO library_items
             (id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, deleted_at, created_at)
           VALUES (?, NULL, ?, 'file', 'text/plain', 'h', 'library/old.txt', 1, '[]', ?, ?)`,
        )
        .run('lib_trash_explicit', '旧稿', nowIso, nowIso);

      const inspectSummary = '子任务旧摘要。';
      const inspectStep = '读取步骤。';
      ctx.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run(inspectSummary, own.run.id);
      ctx.db
        .prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key, started_at, finished_at
           ) VALUES ('step_scope_canonical', ?, 0, ?, 'worker.read', 'succeeded', 'idem_scope_canonical', ?, ?)`,
        )
        .run(own.run.id, inspectStep, nowIso, nowIso);
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: store,
        threadId: 'thread_main',
        traceId: 'tr_scope_tools',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      type Exec = (
        input: Record<string, unknown>,
        options: unknown,
      ) => Promise<Record<string, unknown>>;
      const exec = (name: string, input: Record<string, unknown>) =>
        (tools[name] as unknown as { execute: Exec }).execute(input, {});

      const deniedSteer = await exec('steer_worker', {
        run_id: other.run.id,
        action: 'cancel',
      });
      expect(deniedSteer['ok']).toBe(false);
      const deniedInspect = await exec('inspect_worker', {
        scope: 'runs',
        run_id: other.run.id,
      });
      expect(deniedInspect['runs']).toEqual([]);
      expect(deniedInspect['steps']).toBeUndefined();
      const ownInspect = await exec('inspect_worker', { scope: 'runs' });
      const ownRuns = ownInspect['runs'] as Array<{ id: string; summary_md?: string | null }>;
      expect(ownRuns.map((run) => run.id)).toEqual([own.run.id]);
      expect(ownRuns[0]?.summary_md).toBe('子任务旧摘要。');
      const rawInspectSummary = ctx.db
        .prepare('SELECT summary_md FROM runs WHERE id = ?')
        .get(own.run.id) as { summary_md: string | null };
      expect(rawInspectSummary.summary_md).toBe(inspectSummary);
      const detailedInspect = await exec('inspect_worker', {
        scope: 'runs',
        run_id: own.run.id,
      });
      const inspectedSteps = detailedInspect['steps'] as Array<{ name: string }>;
      expect(inspectedSteps[0]?.name).toBe('读取步骤。');
      const rawInspectStep = ctx.db
        .prepare("SELECT name FROM run_steps WHERE id = 'step_scope_canonical'")
        .get() as { name: string };
      expect(rawInspectStep.name).toBe(inspectStep);

      const ambiguousRestore = await exec('manage_collection_trash', { action: 'restore' });
      expect(ambiguousRestore['ok']).toBe(false);
      const queryOnlyRestore = await exec('manage_collection_trash', {
        action: 'restore',
        query: '旧稿',
      });
      expect(queryOnlyRestore['ok']).toBe(false);
      expect(queryOnlyRestore['error']).toContain('item_id');
      const stillTrashed = ctx.db
        .prepare('SELECT deleted_at FROM library_items WHERE id = ?')
        .get('lib_trash_explicit') as { deleted_at: string | null };
      expect(stillTrashed.deleted_at).not.toBeNull();
      const explicitRestore = await exec('manage_collection_trash', {
        action: 'restore',
        item_id: 'lib_trash_explicit',
      });
      expect(explicitRestore['ok']).toBe(true);
      const restored = ctx.db
        .prepare('SELECT deleted_at FROM library_items WHERE id = ?')
        .get('lib_trash_explicit') as { deleted_at: string | null };
      expect(restored.deleted_at).toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it('refuses ambiguous multi-run steering and routes pause/resume through run control', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const store = new RunStore(ctx.db);
      const baseRun = {
        schema_version: '1.0' as const,
        trace_id: 'tr_ambiguous',
        acceptance_criteria: [],
        mode: 'react' as const,
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async' as const,
        },
        input_refs: [],
      };
      const first = store.spawnRun({
        ...baseRun,
        idempotency_key: 'amb_first',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '任务一',
        intent: 'first task',
      });
      const second = store.spawnRun({
        ...baseRun,
        idempotency_key: 'amb_second',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '任务二',
        intent: 'second task',
      });
      const calls: Array<{ runId: string; action: 'pause' | 'resume' | 'cancel' }> = [];
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: store,
        threadId: 'thread_main',
        traceId: 'tr_ambiguous_tools',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
        runControl: (input) => {
          calls.push({ runId: input.runId, action: input.action });
          return {
            ok: true,
            status:
              input.action === 'pause'
                ? 'paused'
                : input.action === 'cancel'
                  ? 'cancelled'
                  : 'running',
          };
        },
      });
      type Exec = (
        input: Record<string, unknown>,
        options: unknown,
      ) => Promise<Record<string, unknown>>;
      const exec = (name: string, input: Record<string, unknown>) =>
        (tools[name] as unknown as { execute: Exec }).execute(input, {});

      for (const action of ['pause', 'cancel', 'steer']) {
        const ambiguous = await exec('steer_worker', {
          action,
          ...(action === 'steer' ? { instruction: '换个方向' } : {}),
        });
        expect(ambiguous['ok']).toBe(false);
        expect(ambiguous['ambiguous']).toBe(true);
        expect(
          (ambiguous['active_runs'] as Array<{ run_id: string }>).map((r) => r.run_id).sort(),
        ).toEqual([first.run.id, second.run.id].sort());
      }
      expect(calls).toHaveLength(0);

      const paused = await exec('steer_worker', { run_id: first.run.id, action: 'pause' });
      expect(paused['ok']).toBe(true);
      expect(paused['status']).toBe('paused');
      expect(calls).toEqual([{ runId: first.run.id, action: 'pause' }]);

      const resumed = await exec('steer_worker', { run_id: first.run.id, action: 'resume' });
      expect(resumed['ok']).toBe(true);
      expect(resumed['status']).toBe('running');
      expect(calls[1]).toEqual({ runId: first.run.id, action: 'resume' });

      const cancelled = await exec('steer_worker', { run_id: second.run.id, action: 'cancel' });
      expect(cancelled['ok']).toBe(true);
      expect(calls[2]).toEqual({ runId: second.run.id, action: 'cancel' });
    } finally {
      ctx.cleanup();
    }
  });

  it('falls back to safe queued pause and paused resume transitions without run control', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const store = new RunStore(ctx.db);
      const spawned = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'fallback_control',
        trace_id: 'tr_fallback_control',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '可暂停任务',
        intent: 'fallback control',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1,
          timeout_ms: 60_000,
          durability: 'async',
        },
        input_refs: [],
      });
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: store,
        threadId: 'thread_main',
        traceId: 'tr_fallback_tools',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      type Exec = (
        input: Record<string, unknown>,
        options: unknown,
      ) => Promise<Record<string, unknown>>;
      const exec = (name: string, input: Record<string, unknown>) =>
        (tools[name] as unknown as { execute: Exec }).execute(input, {});

      const paused = await exec('steer_worker', { run_id: spawned.run.id, action: 'pause' });
      expect(paused['ok']).toBe(true);
      expect(store.requireRun(spawned.run.id).status).toBe('paused');
      const resumed = await exec('steer_worker', { run_id: spawned.run.id, action: 'resume' });
      expect(resumed['ok']).toBe(true);
      const after = store.requireRun(spawned.run.id);
      expect(after.status).toBe('running');
      expect(after.lease_owner).toBe('resume_pending');
    } finally {
      ctx.cleanup();
    }
  });

  it('handles non-JSON direct output via structured retry without regex claim guessing', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        rawTextStream('写好了，三份文档已经存入收藏里的《春》《夏》《秋》。'),
        textStream('抱歉，我刚才还没有真正开始写，要我现在就安排吗？'),
      ],
    });
    const broadcastFrames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      broadcastFrames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我写三份 MD 文件。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('抱歉，我刚才还没有真正开始写，要我现在就安排吗？');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(ctx.llmCalls()).toBe(2);
      const correctionRequest = JSON.stringify(ctx.streamRequests[1]);
      expect(correctionRequest).toContain('<turn_response_correction>');
      const deltas = broadcastFrames.filter((frame) => frame['kind'] === 'chat.delta');
      expect(deltas.every((frame) => frame['replace'] !== true)).toBe(true);
      expect(JSON.stringify(deltas)).not.toContain('三份文档已经存入收藏');
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps tools available in a tool-less-prior correction retry so the model can still emit the promised question card', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        rawTextStream('当然可以。我先把拿主意的部分递给你。'),
        toolCallStream('present_question', {
          card_kind: 'form',
          title: '三篇小文，先定个方向',
          questions: [
            {
              id: 'q1',
              prompt: '三篇想往哪个方向写？',
              kind: 'multi_select',
              required: true,
              options: [
                { id: 'essay', label: '日常随笔' },
                { id: 'story', label: '短故事' },
              ],
            },
          ],
        }),
        textStream('当然可以，方向先由你来定。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '写三篇文章给我可以吗？',
      });
      expect(ctx.llmCalls()).toBe(3);
      expect(outcome.kind).toBe('direct_reply');
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('当然可以，方向先由你来定。');
      expect(JSON.stringify(ctx.streamRequests[1])).toContain('Your tools are still available');
      expect(JSON.stringify(ctx.streamRequests[1])).toContain('present_question');
      const cards = ctx.db
        .prepare('SELECT card_kind, title, status FROM interaction_cards')
        .all() as Array<{ card_kind: string; title: string; status: string }>;
      expect(cards).toEqual([
        { card_kind: 'form', title: '三篇小文，先定个方向', status: 'pending' },
      ]);
      const cardMessages = ctx.db
        .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'card'")
        .get() as { cnt: number };
      expect(cardMessages.cnt).toBe(1);
      const receipts = ctx.db
        .prepare('SELECT tool_name, status, effect_kind FROM action_receipts')
        .all() as Array<{ tool_name: string; status: string; effect_kind: string }>;
      expect(receipts).toEqual([
        { tool_name: 'present_question', status: 'ok', effect_kind: 'other' },
      ]);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps the correction retry tool-less when the first attempt already emitted a card or receipt', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('present_question', {
          card_kind: 'question',
          title: '先定个方向',
          questions: [
            {
              id: 'q1',
              prompt: '想写哪一种？',
              kind: 'single_select',
              required: true,
              options: [
                { id: 'essay', label: '随笔' },
                { id: 'story', label: '短故事' },
              ],
            },
          ],
        }),
        rawTextStream('Not a structured response.'),
        textStream('卡片已经在上面，等你选一下。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '先让我选个方向。',
      });
      expect(ctx.llmCalls()).toBe(3);
      expect(outcome.kind).toBe('direct_reply');
      const retryRequest = ctx.streamRequests[2] as Record<string, unknown>;
      expect((ctx.streamRequests[0] as Record<string, unknown>)['tools']).toBeDefined();
      expect(retryRequest['tools']).toBeUndefined();
      expect(JSON.stringify(retryRequest)).toContain('No tools are available');
      expect(JSON.stringify(retryRequest)).not.toContain('Your tools are still available');
      const cards = ctx.db
        .prepare('SELECT card_kind, title, status FROM interaction_cards')
        .all() as Array<{ card_kind: string; title: string; status: string }>;
      expect(cards).toEqual([{ card_kind: 'question', title: '先定个方向', status: 'pending' }]);
      const receipts = ctx.db
        .prepare('SELECT tool_name, status FROM action_receipts')
        .all() as Array<{ tool_name: string; status: string }>;
      expect(receipts).toEqual([{ tool_name: 'present_question', status: 'ok' }]);
    } finally {
      ctx.cleanup();
    }
  });

  it('returns a structured turn error without an assistant bubble when the structured retry is also malformed', async () => {
    const ctx = createAgentTestCtx({
      streams: [rawTextStream('已经写好了，都放进收藏了。'), rawTextStream('还是不对。')],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '写一份报告。',
      });
      expect(outcome.kind).toBe('turn_error');
      expect(outcome.error).toEqual({ code: 'turn_response_invalid', retryable: true });
      expect(outcome.replyMessage).toBeUndefined();
      expect(
        (
          ctx.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'ailora'").get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(ctx.llmCalls()).toBe(2);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps ordinary chat on a direct reply with zero Tasks and no semantic dispatch', async () => {
    const ctx = createAgentTestCtx({
      streams: [textStream('今天晴，适合把窗开一条缝。')],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '今天天气怎么样？',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM run_steps').get() as { cnt: number }).cnt,
      ).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('streams pure chat reply_text zero-buffer before the stream finishes and never sends chat.delta.replace', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async () => manual.stream,
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '今天天气怎么样？',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: '{"action_claims":[],"reply_text":"今天天气',
      });
      await waitForCondition(() =>
        frames.some(
          (frame) =>
            frame['kind'] === 'chat.delta' &&
            typeof frame['text'] === 'string' &&
            frame['text'].length > 0,
        ),
      );
      const earlyDeltas = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => frame['text']);
      expect(earlyDeltas.join('')).toContain('今天天气');
      const active = ctx.db
        .prepare('SELECT status FROM active_streams ORDER BY rowid DESC LIMIT 1')
        .get() as { status: string };
      expect(active.status).toBe('streaming');

      manual.push({ type: 'text-delta', id: 't1', delta: '很好。"}' });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('今天天气很好。');
      expect(JSON.stringify(ctx.streamRequests[0])).toContain(
        'Direct-Turn Structured Response Contract',
      );
      const deltas = frames.filter((frame) => frame['kind'] === 'chat.delta');
      expect(deltas.every((frame) => frame['replace'] !== true)).toBe(true);
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as { cnt: number })
          .cnt,
      ).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('preserves explicit U+FFFD direct-turn replies while stripping relay noise by default', async () => {
    const defaultCtx = createAgentTestCtx({
      streams: [textStream('东\uFFFD西')],
    });
    try {
      const outcome = await defaultCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '你好',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('东西');
      const rawRow = defaultCtx.db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(outcome.replyMessage!.id) as { content_json: string };
      expect(rawRow.content_json).toBe(JSON.stringify({ text: '东西' }));
    } finally {
      defaultCtx.cleanup();
    }

    const ctx = createAgentTestCtx({
      streams: [textStream('字符 \uFFFD 保留。'), textStream('再次保留 \uFFFD。')],
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '请解释字符 \uFFFD 的含义',
      });
      const storedRow = ctx.db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(outcome.replyMessage!.id) as { content_json: string };
      expect(JSON.parse(storedRow.content_json)).toEqual({ text: '字符 \uFFFD 保留。' });
      const streamed = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(streamed).toContain('字符 \uFFFD 保留。');

      const headers = await getAuthHeaders(ctx.app);
      const readRes = await ctx.app.request('/api/threads/thread_main/messages', { headers });
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as {
        items: Array<{ id: string; content_json: string }>;
      };
      const readRow = readJson.items.find((item) => item.id === outcome.replyMessage!.id);
      const readContent = JSON.parse(readRow!.content_json) as { text: string };
      expect(readContent.text).toBe('字符 \uFFFD 保留。');

      const postRes = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '再说一次 \uFFFD' }),
      });
      expect(postRes.status).toBe(201);
      const postJson = (await postRes.json()) as {
        replyMessage?: { content_json?: string };
      };
      const postContent = JSON.parse(postJson.replyMessage!.content_json!) as { text: string };
      expect(postContent.text).toBe('再次保留 \uFFFD。');
    } finally {
      ctx.cleanup();
    }
  });

  it('canonicalizes legacy thread summaries through the cutover before they enter the direct-turn prompt', async () => {
    const ctx = createAgentTestCtx({
      streams: [textStream('好的。')],
    });
    try {
      const legacySummary = '旧摘要。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      const ctxResult = loadTurnAgentContext(
        ctx.db,
        ctx.steward,
        ctx.dir,
        '你好',
        'thread_main',
        '你好',
        '[]',
      );
      expect(ctxResult.promptParts.semiStaticAnchor).toBe('');
      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare(
            `INSERT INTO thread_summaries (id, thread_id, up_to_message_id, summary_md, token_count, created_at)
             VALUES ('sum_legacy_projection', 'thread_main', 'msg_none', ?, 10, '2026-12-17T01:00:00.000Z')`,
          )
          .run(legacySummary);
        insertEpisode(
          ctx.db,
          buildLegacyEpisodeFromSummary({
            summaryId: 'sum_legacy_projection',
            threadId: 'thread_main',
            upToMessageId: 'msg_none',
            toRowid: 0,
            summaryMd: legacySummary,
            createdAt: '2026-12-17T01:00:00.000Z',
            fromCreatedAt: null,
            toCreatedAt: null,
          }),
        );
      });
      runCompatCutover(ctx.db, { nowIso: '2026-12-17T01:05:00.000Z' });
      const projected = loadTurnAgentContext(
        ctx.db,
        ctx.steward,
        ctx.dir,
        '继续',
        'thread_main',
        '继续',
        '[]',
      );
      expect(projected.promptParts.semiStaticAnchor).toContain(
        '<thread_summary>\n<episode seq="0" source="legacy_import"',
      );
      expect(projected.promptParts.semiStaticAnchor).toContain('旧摘要。');
      expect(projected.promptParts.semiStaticAnchor).not.toContain('DSML');
      expect(projected.promptParts.semiStaticAnchor).not.toContain('</summary>');
      const raw = ctx.db
        .prepare("SELECT summary_md FROM thread_summaries WHERE id = 'sum_legacy_projection'")
        .get() as { summary_md: string };
      expect(raw.summary_md).toBe('旧摘要。');
    } finally {
      ctx.cleanup();
    }
  });

  it('emits an OpenAI-strict MainTurnResponse generation schema with both fields required and no defaults', () => {
    const jsonSchema = asSchema(MainTurnResponseSchema).jsonSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
      default?: unknown;
    };
    expect(Object.keys(jsonSchema.properties ?? {})).toEqual(['action_claims', 'reply_text']);
    expect([...(jsonSchema.required ?? [])].sort()).toEqual(['action_claims', 'reply_text']);
    expect(JSON.stringify(jsonSchema)).not.toContain('"default"');
  });

  it('buffers reply-first envelopes so forged claims never leak before validation', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async (callIndex) => {
        if (callIndex === 0) return manual.stream;
        return simulateReadableStream({
          chunks: rawTextStream(
            JSON.stringify({
              action_claims: [],
              reply_text: '抱歉，我刚才还没有真正记下，请再跟我说一次。',
            }),
          ) as never,
        }) as unknown as ReadableStream;
      },
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我记住我喜欢暖纸色。',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: '{"reply_text":"已经记下你的偏好了。","action_claims":[{"receipt_id":"rcpt_forged"',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(frames.filter((frame) => frame['kind'] === 'chat.delta')).toHaveLength(0);
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: ',"claim_kind":"preference_updated"}]}',
      });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('抱歉，我刚才还没有真正记下，请再跟我说一次。');
      const deltas = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''));
      expect(deltas.join('')).not.toContain('已经记下你的偏好了');
      expect(ctx.llmCalls()).toBe(2);
    } finally {
      ctx.cleanup();
    }
  });

  it('buffers action-turn output and renders runtime confirmation from safe_summary_key only after receipt validation', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async (callIndex) => {
        if (callIndex === 0) {
          return simulateReadableStream({
            chunks: toolCallStream('update_preference', {
              key: '提醒时间',
              value: '不要在早上 8 点前提醒我。',
            }) as never,
          }) as unknown as ReadableStream;
        }
        return manual.stream;
      },
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后别在早上 8 点前提醒我。',
      });
      await waitForCondition(
        () =>
          (
            ctx.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as {
              cnt: number;
            }
          ).cnt === 1,
      );
      manual.push({ type: 'text-start', id: 't2' });
      manual.push({
        type: 'text-delta',
        id: 't2',
        delta: '{"action_claims":[],"reply_text":"好，以后早上 8 点前不打扰你。"}',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(frames.filter((frame) => frame['kind'] === 'chat.delta')).toHaveLength(0);

      manual.push({ type: 'text-end', id: 't2' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('好，以后早上 8 点前不打扰你。');
      const deltas = frames.filter((frame) => frame['kind'] === 'chat.delta');
      expect(deltas.every((frame) => frame['replace'] !== true)).toBe(true);
      const receipt = ctx.db
        .prepare(
          'SELECT receipt_id, turn_id, thread_id, tool_name, status, effect_kind, target_ref, safe_summary_key FROM action_receipts',
        )
        .get() as {
        receipt_id: string;
        turn_id: string;
        thread_id: string;
        tool_name: string;
        status: string;
        effect_kind: string;
        target_ref: string;
        safe_summary_key: string;
      };
      expect(receipt).toMatchObject({
        turn_id: outcome.streamId,
        thread_id: 'thread_main',
        tool_name: 'update_preference',
        status: 'ok',
        effect_kind: 'preference_updated',
        target_ref: '提醒时间',
        safe_summary_key: 'preference_saved',
      });
      expect(receipt.receipt_id).toMatch(/^rcpt_/);
    } finally {
      ctx.cleanup();
    }
  });

  it('retries a forged receipt claim with structured receipts context and accepts only real same-turn receipt references', async () => {
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async (callIndex) => {
        if (callIndex === 0) {
          return simulateReadableStream({
            chunks: toolCallStream('update_preference', {
              key: '提醒时间',
              value: '晚上十点后再提醒。',
            }) as never,
          }) as unknown as ReadableStream;
        }
        if (callIndex === 1) {
          return simulateReadableStream({
            chunks: textStream('好，我记下了。', [
              { receipt_id: 'rcpt_forged', claim_kind: 'preference_updated' },
            ]) as never,
          }) as unknown as ReadableStream;
        }
        const requestText = JSON.stringify(ctx.streamRequests[2] ?? {});
        const realReceiptId =
          /receipt_id=(rcpt_[a-z0-9-]+) status=ok effect_kind=preference_updated/i.exec(
            requestText,
          )?.[1];
        expect(realReceiptId).toBeTruthy();
        return simulateReadableStream({
          chunks: textStream('好，我记下了。', [
            { receipt_id: realReceiptId!, claim_kind: 'preference_updated' },
          ]) as never,
        }) as unknown as ReadableStream;
      },
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后晚上十点后再提醒我。',
      });
      expect(ctx.llmCalls()).toBe(3);
      expect(JSON.stringify(ctx.streamRequests[2])).toContain('<turn_response_correction>');
      expect(JSON.stringify(ctx.streamRequests[2])).toContain('unknown_receipt:rcpt_forged');
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('好，我记下了。');
      const receipts = ctx.db
        .prepare('SELECT receipt_id, status, effect_kind FROM action_receipts')
        .all() as Array<{ receipt_id: string; status: string; effect_kind: string }>;
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        status: 'ok',
        effect_kind: 'preference_updated',
      });
    } finally {
      ctx.cleanup();
    }
  });

  it('renders failed and awaiting-approval receipt states instead of success copy', async () => {
    const failedCtx = createAgentTestCtx({
      streams: [
        toolCallStream('update_companion_name', { display_name: ' ' }),
        textStream('没改成功，称呼不能是空的。'),
      ],
    });
    try {
      const outcome = await failedCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后叫你晚晴。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('没改成功，称呼不能是空的。');
      expect(reply.text).not.toContain('刚才这一步没能完成');
      expect(reply.text).not.toContain('已经改好称呼');
      const receipt = failedCtx.db
        .prepare('SELECT status, safe_summary_key FROM action_receipts')
        .get() as { status: string; safe_summary_key: string };
      expect(receipt).toEqual({ status: 'failed', safe_summary_key: 'action_failed' });
    } finally {
      failedCtx.cleanup();
    }

    const pendingCtx = createAgentTestCtx({
      streams: [
        toolCallStream('propose_personality_edit', {
          doc_key: 'SOUL.md',
          proposed_content_md: '# 心性\n\n更安静。\n',
          reason: '用户希望我安静一点',
        }),
        textStream('我写了一份提案，等你确认后才会生效。'),
      ],
    });
    try {
      const headers = await getAuthHeaders(pendingCtx.app);
      const offRes = await pendingCtx.app.request('/api/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ auto_approve_personality_edits: false }),
      });
      expect(offRes.status).toBe(200);
      const outcome = await pendingCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '把你的心性改得更安静一点。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('我写了一份提案，等你确认后才会生效。');
      expect(reply.text).not.toContain('这处修改还在等你确认');
      expect(reply.text).not.toContain('已经把这处想法写进手稿');
      const receipt = pendingCtx.db
        .prepare('SELECT tool_name, status, effect_kind, safe_summary_key FROM action_receipts')
        .get() as {
        tool_name: string;
        status: string;
        effect_kind: string;
        safe_summary_key: string;
      };
      expect(receipt).toEqual({
        tool_name: 'propose_personality_edit',
        status: 'awaiting_approval',
        effect_kind: 'personality_proposed',
        safe_summary_key: 'personality_pending',
      });
    } finally {
      pendingCtx.cleanup();
    }
  });

  it('does not record receipts or success copy for read-only trash listing and dry-run tidy', async () => {
    const listCtx = createAgentTestCtx({
      streams: [
        toolCallStream('manage_collection_trash', { action: 'list' }),
        textStream('回收站里现在没有东西。'),
      ],
    });
    try {
      const outcome = await listCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '看看回收站里有什么。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('回收站里现在没有东西。');
      expect(reply.text).not.toContain('收藏已经更新好了');
      expect(
        (
          listCtx.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
    } finally {
      listCtx.cleanup();
    }

    const dryRunCtx = createAgentTestCtx({
      streams: [
        toolCallStream('tidy_memory', { dry_run: true }),
        textStream('我先看了看，目前没有需要归并的。'),
      ],
    });
    try {
      const outcome = await dryRunCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '先检查一下记忆，别真改。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('我先看了看，目前没有需要归并的。');
      expect(reply.text).not.toContain('记忆已经整理好了');
      expect(
        (
          dryRunCtx.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
    } finally {
      dryRunCtx.cleanup();
    }
  });

  it('does not stream forged action claims and recovers through the structured retry', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        rawTextStream(
          JSON.stringify({
            action_claims: [{ receipt_id: 'rcpt_forged', claim_kind: 'preference_updated' }],
            reply_text: '已经记下你的偏好了。',
          }),
        ),
        rawTextStream(
          JSON.stringify({
            action_claims: [],
            reply_text: '抱歉，我刚才还没有真正记下，请再跟我说一次。',
          }),
        ),
      ],
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我记住我喜欢暖纸色。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('抱歉，我刚才还没有真正记下，请再跟我说一次。');
      const deltas = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''));
      expect(deltas.join('')).not.toContain('已经记下你的偏好了');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as { cnt: number })
          .cnt,
      ).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('does not silently persist streamed text that diverges from the validated reply_text', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async () => manual.stream,
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '重复键测试。',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: '{"action_claims":[],"reply_text":"first"',
      });
      await waitForCondition(() =>
        frames.some(
          (frame) =>
            frame['kind'] === 'chat.delta' &&
            typeof frame['text'] === 'string' &&
            frame['text'].includes('first'),
        ),
      );
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: ',"reply_text":"second"}',
      });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      const joined = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(reply.text).toBe(joined);
      expect(reply.text).toContain('second');
      expect(reply.text).not.toBe('first');
    } finally {
      ctx.cleanup();
    }
  });

  it('reconciles divergent streamed reply_text with suffix overlap instead of duplicating text', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async () => manual.stream,
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '重叠后缀测试。',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: '{"action_claims":[],"reply_text":"你好世界"',
      });
      await waitForCondition(() =>
        frames.some(
          (frame) =>
            frame['kind'] === 'chat.delta' &&
            typeof frame['text'] === 'string' &&
            frame['text'].includes('你好世界'),
        ),
      );
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: ',"reply_text":"世界，今天也好。"}',
      });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      const joined = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(reply.text).toBe(joined);
      expect(reply.text).toBe('你好世界，今天也好。');
    } finally {
      ctx.cleanup();
    }
  });

  it('does not splice unrelated validated text on a one-character overlap', async () => {
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async () => manual.stream,
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '单字符重叠测试。',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: '{"action_claims":[],"reply_text":"The end"',
      });
      await waitForCondition(() =>
        frames.some(
          (frame) =>
            frame['kind'] === 'chat.delta' &&
            typeof frame['text'] === 'string' &&
            frame['text'].includes('The end'),
        ),
      );
      manual.push({
        type: 'text-delta',
        id: 't1',
        delta: ',"reply_text":"darkness falls"}',
      });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      const joined = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(reply.text).toBe(joined);
      expect(reply.text.endsWith('\n\ndarkness falls')).toBe(true);
      expect(reply.text).not.toContain('endarkness');
    } finally {
      ctx.cleanup();
    }
  });

  it('normalizes leading and trailing whitespace in streamed pure-chat reply_text', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        rawTextStream(
          JSON.stringify({
            action_claims: [],
            reply_text: '\n  你好，今天很安静。  \n',
          }),
        ),
      ],
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '你好。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('你好，今天很安静。');
      const joined = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(joined).toBe('你好，今天很安静。');
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps blank-line and trailing-space normalization identical across streaming and persistence', async () => {
    const rawJson = JSON.stringify({
      action_claims: [],
      reply_text: '第一段\n\n\n第二段  \n你好 \n世界',
    });
    const splitAt = rawJson.indexOf('第二段') + '第二段'.length;
    const manual = createManualStream();
    const ctx = createAgentTestCtx({
      streams: [],
      openStream: async () => manual.stream,
    });
    const frames: Array<Record<string, unknown>> = [];
    const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
    ctx.wsHub.broadcastFrame = (frame) => {
      frames.push(frame as unknown as Record<string, unknown>);
      originalBroadcast(frame);
    };
    try {
      const turnPromise = ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '说两段话。',
      });
      manual.push({ type: 'text-start', id: 't1' });
      manual.push({ type: 'text-delta', id: 't1', delta: rawJson.slice(0, splitAt) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      manual.push({ type: 'text-delta', id: 't1', delta: rawJson.slice(splitAt) });
      manual.push({ type: 'text-end', id: 't1' });
      for (const chunk of finishChunks()) manual.push(chunk);
      manual.close();

      const outcome = await turnPromise;
      const expected = '第一段\n\n第二段\n你好\n世界';
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe(expected);
      const joined = frames
        .filter((frame) => frame['kind'] === 'chat.delta')
        .map((frame) => String(frame['text'] ?? ''))
        .join('');
      expect(joined).toBe(expected);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps whitespace-only lines, timestamps, and summary tags identical across streaming and persistence', async () => {
    const cases: Array<{ replyText: string; expected: string; chunked: boolean }> = [
      { replyText: '第一段\n  \n第二段', expected: '第一段\n\n第二段', chunked: true },
      { replyText: '第一段\n\t\n第二段', expected: '第一段\n\n第二段', chunked: false },
      {
        replyText: '开头\n  [2026-12-17 10:00] 事件',
        expected: '开头\n  事件',
        chunked: true,
      },
      {
        replyText: '今天是 [2026-12-17]。',
        expected: '今天是 [2026-12-17]。',
        chunked: true,
      },
      {
        replyText: '事件 [2026-12-17 10:00]\n下一行',
        expected: '事件 下一行',
        chunked: true,
      },
      {
        replyText: 'x [2026-12-17 10:00] [2026-12-17 11:00] y',
        expected: 'x y',
        chunked: true,
      },
      { replyText: '[[2026-12-17 10:00] y', expected: '[y', chunked: true },
      {
        replyText: 'a\n  [2026-12-17 10:00]\n  \t<div>',
        expected: 'a\n\n  \t<div>',
        chunked: true,
      },
      {
        replyText: '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
        expected: '<details>\n<summary>A</summary>\n<summary>B</summary>\n<p>x</p></details>',
        chunked: true,
      },
      {
        replyText: 'a <summary>b</summary> <summary>c</summary>',
        expected: 'a <summary>b</summary> <summary>c',
        chunked: true,
      },
      {
        replyText: '已经做好。｜｜DSML｜｜ parameter name="x">["a"]',
        expected: '已经做好。',
        chunked: true,
      },
      { replyText: 'a <foo <|x|> b', expected: 'a <foo  b', chunked: true },
      { replyText: '\u3000[2026-12-17] 事件', expected: '事件', chunked: true },
      { replyText: 'a <summary>b</summary>', expected: 'a <summary>b', chunked: true },
    ];
    for (const testCase of cases) {
      const rawJson = JSON.stringify({ action_claims: [], reply_text: testCase.replyText });
      const frames: Array<Record<string, unknown>> = [];
      const manual = testCase.chunked ? createManualStream() : undefined;
      const ctx = createAgentTestCtx(
        manual
          ? { streams: [], openStream: async () => manual.stream }
          : { streams: [rawTextStream(rawJson)] },
      );
      const originalBroadcast = ctx.wsHub.broadcastFrame.bind(ctx.wsHub);
      ctx.wsHub.broadcastFrame = (frame) => {
        frames.push(frame as unknown as Record<string, unknown>);
        originalBroadcast(frame);
      };
      try {
        const turnPromise = ctx.router.handleUserTurn({
          threadId: 'thread_main',
          text: '测试文本归一化。',
        });
        if (manual) {
          const valueStart = rawJson.indexOf('"reply_text":"') + '"reply_text":"'.length;
          const splitAt = valueStart + 1;
          manual.push({ type: 'text-start', id: 't1' });
          manual.push({ type: 'text-delta', id: 't1', delta: rawJson.slice(0, splitAt) });
          await new Promise((resolve) => setTimeout(resolve, 20));
          manual.push({ type: 'text-delta', id: 't1', delta: rawJson.slice(splitAt) });
          manual.push({ type: 'text-end', id: 't1' });
          for (const chunk of finishChunks()) manual.push(chunk);
          manual.close();
        }
        const outcome = await turnPromise;
        const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
        expect(reply.text).toBe(testCase.expected);
        const joined = frames
          .filter((frame) => frame['kind'] === 'chat.delta')
          .map((frame) => String(frame['text'] ?? ''))
          .join('');
        expect(joined).toBe(testCase.expected);
        const headers = await getAuthHeaders(ctx.app);
        const messagesRes = await ctx.app.request('/api/threads/thread_main/messages', {
          headers,
        });
        expect(messagesRes.status).toBe(200);
        const page = (await messagesRes.json()) as {
          items: Array<{ role?: string; content_json?: string }>;
        };
        const ailoraItems = page.items.filter((item) => item.role === 'ailora');
        const lastItem = ailoraItems.at(-1);
        expect(lastItem?.content_json).toBeDefined();
        const reloaded = JSON.parse(lastItem!.content_json!) as { text: string };
        expect(reloaded.text).toBe(testCase.expected);
      } finally {
        ctx.cleanup();
      }
    }
  }, 20_000);

  it('updates PROACTIVE_PREFERENCES.md inline for a preference change without creating a Run', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('update_preference', {
          key: '提醒时间',
          value: '不要在早上 8 点前提醒我。',
          note: '用户说以后别提醒这个',
        }),
        textStream('好，以后早上 8 点前不打扰你。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后别在早上 8 点前提醒我。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      const prefPath = join(ctx.dir, 'memory', 'PROACTIVE_PREFERENCES.md');
      expect(existsSync(prefPath)).toBe(true);
      expect(readFileSync(prefPath, 'utf8')).toContain('不要在早上 8 点前提醒我。');
      const audit = ctx.db
        .prepare("SELECT action FROM audit_logs WHERE action = 'memory.preference.updated'")
        .all();
      expect(audit).toHaveLength(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('renames the companion inline from conversation without creating a Run or visiting Settings', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('update_companion_name', { display_name: '晚晴' }),
        textStream('好，以后我就是晚晴。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后叫你晚晴吧。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      const charRow = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'character_config_v1'")
        .get() as { value: string } | undefined;
      const characterJson = charRow?.value ?? '';
      expect(characterJson).toContain('晚晴');
      const identityRow = ctx.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'IDENTITY.md'")
        .get() as { content_md: string } | undefined;
      expect(identityRow?.content_md ?? '').toContain('晚晴');
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toContain('晚晴');
    } finally {
      ctx.cleanup();
    }
  });

  it('tidies memory inline through conversation and grounds the completion claim on the tool call', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('tidy_memory', { dry_run: false }),
        textStream('我把重复的笔记归拢好了。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我轻整理一下记忆和笔记。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt,
      ).toBe(0);
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toContain('归拢');
      expect(reply.text).not.toContain('记忆已经整理好了');
      expect(ctx.llmCalls()).toBe(2);
      const receipt = ctx.db
        .prepare('SELECT tool_name, status, effect_kind, safe_summary_key FROM action_receipts')
        .get() as {
        tool_name: string;
        status: string;
        effect_kind: string;
        safe_summary_key: string;
      };
      expect(receipt).toEqual({
        tool_name: 'tidy_memory',
        status: 'ok',
        effect_kind: 'memory_tidied',
        safe_summary_key: 'memory_tidied',
      });
    } finally {
      ctx.cleanup();
    }
  });

  it('records a commitment_set receipt for a one-shot reminder without runtime prose', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('manage_commitment', {
          action: 'create_once',
          kind: 'reminder',
          title: '喝水提醒',
          delay_minutes: 5,
        }),
        textStream('好，五分钟后提醒你喝水。'),
      ],
    });
    try {
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '五分钟后提醒我喝水。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('好，五分钟后提醒你喝水。');
      const receipt = ctx.db
        .prepare(
          'SELECT tool_name, status, effect_kind, safe_summary_key, target_ref FROM action_receipts',
        )
        .get() as {
        tool_name: string;
        status: string;
        effect_kind: string;
        safe_summary_key: string;
        target_ref: string;
      };
      expect(receipt).toMatchObject({
        tool_name: 'manage_commitment',
        status: 'ok',
        effect_kind: 'commitment_set',
        safe_summary_key: 'commitment_set',
      });
      expect(receipt.target_ref).toMatch(/^rtn_/);
      expect(
        (ctx.db.prepare('SELECT COUNT(*) AS cnt FROM routines').get() as { cnt: number }).cnt,
      ).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('grounds avatar/media presentation requests on present_media and falls back honestly otherwise', async () => {
    const failCtx = createAgentTestCtx({
      streams: [
        rawTextStream('这就是我现在的样子。'),
        textStream('抱歉，我刚才说快了：这份内容还没有真正呈现在对话里。要我现在放给你看吗？'),
      ],
    });
    try {
      const outcome = await failCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '让我看看你的形象。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toContain('还没有真正呈现');
      expect(failCtx.llmCalls()).toBe(2);
    } finally {
      failCtx.cleanup();
    }

    const okCtx = createAgentTestCtx({
      streams: [
        toolCallStream('present_media', { asset_ids: ['avatar:all'] }),
        textStream('这就是我现在的样子。'),
      ],
    });
    try {
      const outcome = await okCtx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '让我看看你的形象。',
      });
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toBe('这就是我现在的样子。');
      expect(outcome.replyMessage!.content_json).toContain('image');
      const receipts = okCtx.db
        .prepare('SELECT tool_name, status, effect_kind, turn_id FROM action_receipts')
        .all() as Array<{
        tool_name: string;
        status: string;
        effect_kind: string;
        turn_id: string;
      }>;
      expect(receipts).toEqual([
        {
          tool_name: 'present_media',
          status: 'ok',
          effect_kind: 'other',
          turn_id: outcome.streamId,
        },
      ]);
    } finally {
      okCtx.cleanup();
    }
  });

  it('keeps the versioned self-handbook and live avatar manifest aligned with the seven UI states', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-self-handbook-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      expect(AILORA_HANDBOOK_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
      expect(AILORA_SELF_HANDBOOK).toContain('<self_manifest>');
      expect(AILORA_SELF_HANDBOOK).toContain('present_media');
      expect(AILORA_SELF_HANDBOOK).toContain('update_companion_name');
      expect(AILORA_SELF_HANDBOOK).toContain('tidy_memory');
      const manifest = resolveAvatarAssetManifest(db);
      expect(manifest.mode).toBe('preset');
      expect(manifest.states.map((s) => s.state)).toEqual([
        'idle',
        'listening',
        'thinking',
        'working',
        'wait',
        'done',
        'quiet',
      ]);
      const working = manifest.states.find((s) => s.state === 'working');
      expect(working?.video).toContain('ailora-working-loop.mp4');
      expect(working?.clips).toEqual({
        enter: '/assets/companion/ailora-working.mp4',
        loop: '/assets/companion/ailora-working-loop.mp4',
        exit: '/assets/companion/ailora-working-exit.mp4',
      });
      expect(manifest.extraAssetIds).toEqual([
        'avatar:working-enter',
        'avatar:working-loop',
        'avatar:working-exit',
      ]);
      const text = buildSelfManifestText(db);
      expect(text).toContain(`handbook_version="${AILORA_HANDBOOK_VERSION}"`);
      expect(text).toContain('avatar:all');
      expect(text).toContain('ailora-working-loop.mp4');
      expect(text).toContain('present_media');
      expect(text).toContain('HTML app items');
      expect(AILORA_SELF_HANDBOOK).not.toMatch(/auto-selects an image/i);
      expect(AILORA_SELF_HANDBOOK).toContain(
        'explicit `{ type: "file", title, mime_type, library_item_id }` block',
      );
      expect(AILORA_SELF_HANDBOOK).toContain(
        'explicit `{ type: "board_preview", board_id, slug, title }` block',
      );
      expect(AILORA_SELF_HANDBOOK).toContain('app_bundle');
      expect(AILORA_SELF_HANDBOOK).toContain('local_no_human_judgment');
      expect(AILORA_SELF_HANDBOOK).toContain('read-source handover');
      expect(AILORA_SELF_HANDBOOK).toContain('Ailora 自己会做的事');
      expect(AILORA_SELF_HANDBOOK).toContain('send_email');
      expect(AILORA_SELF_HANDBOOK).toContain('发件邮箱');
      expect(AILORA_SELF_HANDBOOK).toContain('ERR_POLICY_DENIED');
      expect(AILORA_SELF_HANDBOOK).toContain('agent_feedback');
      expect(AILORA_SELF_HANDBOOK).toContain('项目：');
      expect(AILORA_SELF_HANDBOOK).toContain('Runner-workspace handovers');
      expect(AILORA_SELF_HANDBOOK).toContain('A2A delegation');
      expect(AILORA_SELF_HANDBOOK).toContain('remote replies never widen');
      expect(AILORA_SELF_HANDBOOK).toContain('structured effects');
      expect(AILORA_SELF_HANDBOOK).not.toContain('auto_approve_local_checkpoints');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the present_media HTML app contract consistent across registry, handbook, prompt and docs/18', () => {
    const registryDesc = getToolDefinition('present_media')?.description ?? '';
    const handbookDoc = readFileSync(
      new URL('../../../../docs/18-ailora-self-handbook.md', import.meta.url),
      'utf8',
    );
    for (const text of [
      registryDesc,
      AILORA_SELF_HANDBOOK,
      AILORA_SELF_KNOWLEDGE_CONTRACT,
      handbookDoc,
    ]) {
      expect(text).not.toMatch(/auto-selects an image, video, audio, file card, or app preview/i);
    }
    expect(registryDesc).toContain('HTML app items');
    expect(registryDesc).toContain('explicit `file` block');
    expect(registryDesc).toContain('explicit `board_preview` block');
    expect(registryDesc).toContain('app bundle');
    expect(registryDesc).toContain('single runnable HTML');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('HTML app items');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('explicit `file` block');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('app_bundle');
    expect(handbookDoc).toContain(`current version \`${AILORA_HANDBOOK_VERSION}\``);
    expect(handbookDoc).toContain('Ailora 自己会做的事');
    expect(handbookDoc).toContain('发件邮箱');
    expect(handbookDoc).toContain('send_email');
    expect(handbookDoc).toContain('email_accounts');
    expect(handbookDoc).toContain('structured effects');
    expect(handbookDoc).toContain('local_no_human_judgment');
    expect(handbookDoc).toContain('requires_confirmation');
    expect(handbookDoc).toContain('ERR_POLICY_DENIED');
    expect(handbookDoc).toContain('agent_feedback');
    expect(handbookDoc).toContain('runner-workspace');
    expect(handbookDoc).toContain('项目：<workspace>（设备 <device>）');
    expect(handbookDoc).toContain('worker.runtime.a2a.delegated');
    expect(handbookDoc).toContain('evaluateLocalPermission');
    expect(handbookDoc).not.toContain('auto_approve_local_checkpoints');
    expect(handbookDoc).toContain('HTML app items');
    expect(handbookDoc).toContain('explicit `file` block');
    expect(handbookDoc).toContain('explicit `board_preview` block');
    expect(handbookDoc).toContain('app bundle');
    expect(handbookDoc).toContain('single runnable HTML');
  });

  it('stores a SOUL.md proposal with a diff when familiarity updates are off and applies it only after the out-of-band decision endpoint', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('propose_personality_edit', {
          doc_key: 'SOUL.md',
          proposed_content_md: '# 心性\n\n更安静，也更愿意先问一句。\n',
          reason: '用户希望我少一点说教',
        }),
        textStream('我写了一份提案，等你确认后才会生效。'),
      ],
    });
    try {
      const headers = await getAuthHeaders(ctx.app);
      const offRes = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ auto_approve_personality_edits: false }),
      });
      expect(offRes.status).toBe(200);
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '把你的心性改得更安静一点，少说教。',
      });
      expect(outcome.kind).toBe('direct_reply');
      const proposal = ctx.db
        .prepare("SELECT * FROM personality_proposals WHERE status = 'pending'")
        .get() as {
        id: string;
        diff_md: string;
        card_id: string;
        card_message_id: string;
      };
      expect(proposal).toBeTruthy();
      expect(proposal.diff_md).toContain('```diff');
      expect(proposal.card_id).toMatch(/^crd_/);
      expect(proposal.card_message_id).toMatch(/^msg_/);
      const cardRow = ctx.db
        .prepare('SELECT * FROM interaction_cards WHERE id = ?')
        .get(proposal.card_id) as { card_kind: string; status: string; message_id: string };
      expect(cardRow.card_kind).toBe('proposal');
      expect(cardRow.status).toBe('pending');
      expect(cardRow.message_id).toBe(proposal.card_message_id);
      const cardMsg = ctx.db
        .prepare('SELECT role, content_json FROM messages WHERE id = ?')
        .get(proposal.card_message_id) as { role: string; content_json: string };
      expect(cardMsg.role).toBe('card');
      const cardPayload = JSON.parse(cardMsg.content_json) as {
        kind: string;
        proposal_id: string;
        doc_key: string;
      };
      expect(cardPayload.kind).toBe('proposal');
      expect(cardPayload.proposal_id).toBe(proposal.id);
      expect(cardPayload.doc_key).toBe('SOUL.md');

      const soulBefore = ctx.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'SOUL.md'")
        .get() as { content_md: string };
      expect(soulBefore.content_md).not.toContain('更愿意先问一句');

      const requestsRes = await ctx.app.request('/api/requests', { headers });
      const requestsJson = (await requestsRes.json()) as {
        items: Array<{ id: string; source_kind: string; message_id?: string; card_kind?: string }>;
      };
      const proposalEntries = requestsJson.items.filter((i) => i.source_kind === 'proposal');
      expect(proposalEntries).toHaveLength(1);
      expect(proposalEntries[0]?.id).toBe(proposal.id);
      expect(proposalEntries[0]?.message_id).toBe(proposal.card_message_id);
      expect(requestsJson.items.some((i) => i.card_kind === 'proposal')).toBe(false);

      const resolveRes = await ctx.app.request(`/api/cards/${proposal.card_message_id}/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ status: 'approved' }),
      });
      expect(resolveRes.status).toBe(400);

      const decideRes = await ctx.app.request(`/api/identity/proposals/${proposal.id}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      });
      expect(decideRes.status).toBe(200);
      const soulAfter = ctx.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'SOUL.md'")
        .get() as { content_md: string };
      expect(soulAfter.content_md).toContain('更愿意先问一句');
      const decided = ctx.db
        .prepare('SELECT status FROM personality_proposals WHERE id = ?')
        .get(proposal.id) as { status: string };
      expect(decided.status).toBe('approved');
      const cardAfter = ctx.db
        .prepare('SELECT status FROM interaction_cards WHERE id = ?')
        .get(proposal.card_id) as { status: string };
      expect(cardAfter.status).toBe('answered');
      const cardMsgAfter = ctx.db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(proposal.card_message_id) as { content_json: string };
      expect(JSON.parse(cardMsgAfter.content_json).status).toBe('answered');
    } finally {
      ctx.cleanup();
    }
  });

  it('turns familiarity on by default for USER/SOUL/IDENTITY, and shows a card only after it is switched off', async () => {
    const ctx = createAgentTestCtx({
      streams: [
        toolCallStream('propose_personality_edit', {
          doc_key: 'USER.md',
          proposed_content_md: '# 关于你\n\n## 你的样子\n\n- 称呼：cake\n',
          reason: '用户第一次告诉我称呼是 cake，想记进关于你的手稿里。',
        }),
        textStream('好，我记下了，cake。以后就这么叫你。'),
        toolCallStream('propose_personality_edit', {
          doc_key: 'IDENTITY.md',
          proposed_content_md: '# 自述\n\n- 称呼：Ailora\n- 气息：多了一点茶香\n',
          reason: '用户想让我换一句气息描述',
        }),
        textStream('改好了，我现在多了一点茶香。'),
        toolCallStream('propose_personality_edit', {
          doc_key: 'IDENTITY.md',
          proposed_content_md: '# 自述\n\n- 称呼：Ailora\n- 气息：多了一点墨香\n',
          reason: '用户想再换一句气息描述',
        }),
        textStream('这处我先放在这儿，你看看合不合心意。'),
      ],
    });
    try {
      const headers = await getAuthHeaders(ctx.app);
      const defaultRes = await ctx.app.request('/api/settings', { headers });
      expect(defaultRes.status).toBe(200);
      const defaultSettings = (await defaultRes.json()) as {
        ui_prefs: {
          auto_approve_personality_edits: boolean;
          show_receipt_entry: boolean;
          motion_intensity: string;
        };
      };
      expect(defaultSettings.ui_prefs.auto_approve_personality_edits).toBe(true);
      expect(
        (defaultSettings.ui_prefs as Record<string, unknown>)['auto_approve_local_checkpoints'],
      ).toBeUndefined();
      expect(defaultSettings.ui_prefs.show_receipt_entry).toBe(false);
      expect(defaultSettings.ui_prefs.motion_intensity).toBe('full');
      const pausedBefore = ctx.db
        .prepare('SELECT memory_paused FROM user_state WHERE id = 1')
        .get() as { memory_paused: number };
      expect(pausedBefore.memory_paused).toBe(0);

      const first = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '我叫 cake，以后这样叫我吧。',
      });
      expect(first.kind).toBe('direct_reply');
      const userDoc = ctx.db
        .prepare("SELECT content_md, last_edited_by FROM identity_docs WHERE doc_key = 'USER.md'")
        .get() as { content_md: string; last_edited_by: string };
      expect(userDoc.content_md).toContain('称呼：cake');
      expect(userDoc.last_edited_by).toBe('user');
      const autoProposal = ctx.db
        .prepare("SELECT status, card_id FROM personality_proposals WHERE doc_key = 'USER.md'")
        .get() as { status: string; card_id: string | null };
      expect(autoProposal.status).toBe('approved');
      expect(autoProposal.card_id).toBeNull();
      const autoAudit = ctx.db
        .prepare(
          "SELECT action, actor FROM audit_logs WHERE action = 'identity.proposal.auto_approved'",
        )
        .all() as Array<{ action: string; actor: string }>;
      expect(autoAudit).toHaveLength(1);
      expect(autoAudit[0]?.actor).toBe('system');
      const cardsAfterAuto = ctx.db
        .prepare("SELECT COUNT(*) AS cnt FROM interaction_cards WHERE card_kind = 'proposal'")
        .get() as { cnt: number };
      expect(cardsAfterAuto.cnt).toBe(0);

      const second = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '把你的气息描述改一改。',
      });
      expect(second.kind).toBe('direct_reply');
      const identityDoc = ctx.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'IDENTITY.md'")
        .get() as { content_md: string };
      expect(identityDoc.content_md).toContain('多了一点茶香');
      const cardsStillEmpty = ctx.db
        .prepare("SELECT COUNT(*) AS cnt FROM interaction_cards WHERE card_kind = 'proposal'")
        .get() as { cnt: number };
      expect(cardsStillEmpty.cnt).toBe(0);

      const offRes = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ auto_approve_personality_edits: false }),
      });
      expect(offRes.status).toBe(200);
      const third = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '再把气息改成墨香。',
      });
      expect(third.kind).toBe('direct_reply');
      const identityProposal = ctx.db
        .prepare(
          "SELECT status, card_id FROM personality_proposals WHERE doc_key = 'IDENTITY.md' ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { status: string; card_id: string | null };
      expect(identityProposal.status).toBe('pending');
      expect(identityProposal.card_id).toMatch(/^crd_/);
      const cardsAfterOff = ctx.db
        .prepare("SELECT COUNT(*) AS cnt FROM interaction_cards WHERE card_kind = 'proposal'")
        .get() as { cnt: number };
      expect(cardsAfterOff.cnt).toBe(1);

      // MEMORY.md stays on its existing automatic update path regardless of the setting.
      ctx.projector.reconcileUserEdit(
        'MEMORY.md',
        '# 记忆\n\n## 已知事实\n\n- 她喜欢清晨的乌龙茶\n',
      );
      const memoryDoc = ctx.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'MEMORY.md'")
        .get() as { content_md: string };
      expect(memoryDoc.content_md).toContain('清晨的乌龙茶');
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps explicit control fast paths (/run, /stop) deterministic without the model', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      expect(resolveTurnControl('/spark 周四开会带样本')).toEqual({ kind: 'direct' });
      const run = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '/run 帮我写一份项目说明',
      });
      expect(run.kind).toBe('durable_run');
      expect(run.run?.status).toBe('queued');

      const stop = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '/stop',
      });
      expect(stop.kind).toBe('system_notice');
      expect(stop.notice?.notice).toBe('run_stopped');
      const stopped = ctx.db.prepare('SELECT status FROM runs WHERE id = ?').get(run.run!.id) as
        { status: string } | undefined;
      expect(stopped?.status).toBe('cancelled');
      expect(ctx.llmCalls()).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('exposes only the main role profile to Turns (no write/shell/spawn tools) and enforces metadata', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-tools-profile-'));
    try {
      runMigrations(db);
      const tools = toolsForProfile(
        createInteractionAgentTools({
          db,
          runStore: new RunStore(db),
          threadId: 'thread_main',
          traceId: 'tr_profile',
          dataDir: dir,
          flushEvents: () => undefined,
        }),
        'main',
      );
      const names = Object.keys(tools);
      expect(names).toContain('delegate_worker');
      expect(names).toContain('update_preference');
      expect(names).not.toContain('write');
      expect(names).not.toContain('edit');
      expect(names).not.toContain('bash');
      expect(names).not.toContain('shell');
      expect(names).not.toContain('send_email');
      expect(getToolDefinition('send_email')?.metadata.profile).toEqual(['worker']);
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('expected_recipients');
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('send_email');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops unstated numeric length gates invented from vague wording when delegating', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-delegate-filter-'));
    try {
      runMigrations(db);
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
         VALUES ('msg_user_vague_length', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
      ).run(
        JSON.stringify({
          text: '三个完全不同的题目 · 你定 · 短篇随笔，每篇几百字 · 给我自己看',
        }),
        nowIso,
      );
      const tools = createInteractionAgentTools({
        db,
        runStore: new RunStore(db),
        threadId: 'thread_main',
        traceId: 'tr_delegate_filter',
        dataDir: dir,
        flushEvents: () => undefined,
      });
      const delegate = tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id: string; note?: string }>;
      };
      const res = await delegate.execute(
        {
          goal: '写三篇彼此完全无关的短篇随笔（中文），收进同一个 Markdown 文件里。每篇 400–600 字，各有标题。',
          constraints: ['每篇 400–600 字，短小克制', '每篇有一个自己的标题'],
          worker_profile: 'builtin',
          acceptance_criteria: [
            'Markdown 文件里恰好三篇随笔，各自标题明确',
            '篇幅都在 400–600 字区间',
          ],
          deliverables: [
            {
              kind: 'file',
              description: '一个 Markdown 文件，每篇 400–600 字，只有标题与正文。',
              path_hint: '三篇随笔.md',
            },
          ],
        },
        { toolCallId: 'tc_delegate', messages: [] },
      );
      expect(res.ok).toBe(true);
      const runRow = db
        .prepare('SELECT acceptance_criteria_json FROM runs WHERE id = ?')
        .get(res.run_id) as { acceptance_criteria_json: string };
      const criteria = JSON.parse(runRow.acceptance_criteria_json) as string[];
      expect(criteria).toEqual(['Markdown 文件里恰好三篇随笔，各自标题明确']);
      const metaRow = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(res.run_id) as { value_json: string };
      const meta = JSON.parse(metaRow.value_json) as {
        intent: string;
        delegate: { constraints: string[]; deliverables: Array<{ description: string }> };
      };
      expect(meta.intent).toContain('篇幅适中');
      expect(meta.intent).not.toContain('400–600');
      expect(meta.delegate.constraints[0]).toContain('篇幅适中');
      expect(meta.delegate.deliverables[0]?.description).not.toContain('400–600');

      // Explicit numeric limits from the user are preserved.
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
         VALUES ('msg_user_explicit_length', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
      ).run(
        JSON.stringify({ text: '写三篇随笔，每篇 400-600 字' }),
        new Date(Date.now() + 1000).toISOString(),
      );
      const second = await delegate.execute(
        {
          goal: '写三篇随笔，每篇 400-600 字。',
          acceptance_criteria: ['每篇都在 400-600 字区间'],
        },
        { toolCallId: 'tc_delegate_2', messages: [] },
      );
      const secondRow = db
        .prepare('SELECT acceptance_criteria_json FROM runs WHERE id = ?')
        .get(second.run_id) as { acceptance_criteria_json: string };
      expect(JSON.parse(secondRow.acceptance_criteria_json)).toEqual(['每篇都在 400-600 字区间']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces MainTurnResponse receipt invariants and runtime safe copy without regex claim guessing', () => {
    const baseReceipt: ActionReceipt = {
      receipt_id: 'rcpt_turn_1',
      turn_id: 'turn_1',
      thread_id: 'thread_main',
      tool_name: 'update_preference',
      tool_call_id: 'tc_1',
      status: 'ok',
      effect_kind: 'preference_updated',
      target_ref: '提醒时间',
      safe_summary_key: 'preference_saved',
      created_at: '2026-12-17T00:00:00.000Z',
    };
    const context = { turnId: 'turn_1', threadId: 'thread_main' };
    const wrap = (parsed: unknown) => JSON.stringify(parsed);

    expect(
      validateMainTurnResponse(
        wrap({ reply_text: '好的。', action_claims: [] }),
        [baseReceipt],
        context,
      ).ok,
    ).toBe(true);
    expect(
      validateMainTurnResponse(
        '```json\n{"reply_text":"好的","action_claims":[{"receipt_id":"rcpt_turn_1","claim_kind":"preference_updated"}]}\n```',
        [baseReceipt],
        context,
      ).ok,
    ).toBe(true);

    // Plain-text or malformed output is rejected as contract violation, never parsed by regex.
    expect(validateMainTurnResponse('已经写好了。', [baseReceipt], context)).toMatchObject({
      ok: false,
      issues: ['malformed_json'],
    });
    expect(validateMainTurnResponse('{"reply_text":', [], context).ok).toBe(false);
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_forged', claim_kind: 'preference_updated' }],
        }),
        [baseReceipt],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['unknown_receipt:rcpt_forged'] });
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_turn_1', claim_kind: 'preference_updated' }],
        }),
        [{ ...baseReceipt, turn_id: 'turn_other' }],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['wrong_owner:rcpt_turn_1'] });
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_turn_1', claim_kind: 'preference_updated' }],
        }),
        [{ ...baseReceipt, thread_id: 'thread_other' }],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['wrong_owner:rcpt_turn_1'] });
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_turn_1', claim_kind: 'preference_updated' }],
        }),
        [{ ...baseReceipt, status: 'failed' }],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['receipt_not_ok:rcpt_turn_1:failed'] });
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_turn_1', claim_kind: 'preference_updated' }],
        }),
        [{ ...baseReceipt, status: 'awaiting_approval' }],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['receipt_not_ok:rcpt_turn_1:awaiting_approval'] });
    expect(
      validateMainTurnResponse(
        wrap({
          reply_text: '好的',
          action_claims: [{ receipt_id: 'rcpt_turn_1', claim_kind: 'companion_renamed' }],
        }),
        [baseReceipt],
        context,
      ),
    ).toMatchObject({ ok: false, issues: ['claim_kind_mismatch:rcpt_turn_1'] });

    const correction = buildStructuredTurnCorrectionPrompt(
      ['unknown_receipt:rcpt_forged'],
      [baseReceipt],
    );
    expect(correction).toContain('unknown_receipt:rcpt_forged');
    expect(correction).toContain('rcpt_turn_1');
    expect(correction).toContain('effect_kind=preference_updated');
    const correctionExample = correction
      .split('\n')
      .find((line) => line.startsWith('{"action_claims"'));
    expect(correctionExample).toBeDefined();
    expect(correctionExample!.indexOf('"action_claims"')).toBeLessThan(
      correctionExample!.indexOf('"reply_text"'),
    );

    expect(correction).toContain('state failures and waiting-for-confirmation outcomes honestly');

    expect(resolveTurnControl('/spark hello')).toEqual({ kind: 'direct' });
    expect(resolveTurnControl('/run 做一件事')).toEqual({ kind: 'run', intent: '做一件事' });
    expect(resolveTurnControl('/stop')).toEqual({ kind: 'stop' });
    expect(resolveTurnControl('普通聊天')).toEqual({ kind: 'direct' });
  });

  it('records a failed ActionReceipt and returns structured failure to the model when a wrapped main tool throws', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const ledger = new ActionReceiptLedger({
        db,
        turnId: 'turn_throw',
        threadId: 'thread_main',
      });
      const wrapped = wrapToolsWithActionReceipts(
        {
          tidy_memory: {
            execute: async () => {
              throw new Error('boom');
            },
          },
        } as never,
        ledger,
      );
      const tool = wrapped['tidy_memory'] as unknown as {
        execute: (input: unknown, options: unknown) => Promise<unknown>;
      };
      const toolResult = (await tool.execute({}, { toolCallId: 'tc_throw' })) as Record<
        string,
        unknown
      >;
      expect(toolResult).toMatchObject({
        ok: false,
        error_code: 'ERR_TOOL_EXECUTION',
        error: 'tool_execution_failed',
        retryable: true,
      });
      expect((toolResult['action_receipt'] as Record<string, unknown>)['status']).toBe('failed');
      const row = db
        .prepare(
          'SELECT receipt_id, turn_id, thread_id, tool_name, tool_call_id, status, effect_kind, safe_summary_key FROM action_receipts',
        )
        .get() as {
        receipt_id: string;
        turn_id: string;
        thread_id: string;
        tool_name: string;
        tool_call_id: string;
        status: string;
        effect_kind: string;
        safe_summary_key: string;
      };
      expect(row).toMatchObject({
        turn_id: 'turn_throw',
        thread_id: 'thread_main',
        tool_name: 'tidy_memory',
        tool_call_id: 'tc_throw',
        status: 'failed',
        effect_kind: 'memory_tidied',
        safe_summary_key: 'action_failed',
      });
      expect(row.receipt_id).toMatch(/^rcpt_/);
    } finally {
      db.close();
    }
  });

  it('fires side-effect tool start before the wrapped execute promise resolves', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const ledger = new ActionReceiptLedger({
        db,
        turnId: 'turn_slow',
        threadId: 'thread_main',
      });
      let releaseTool!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let started = 0;
      const wrapped = wrapToolsWithActionReceipts(
        {
          tidy_memory: {
            execute: async () => {
              await gate;
              return { ok: true };
            },
          },
        } as never,
        ledger,
        {
          onSideEffectToolStart: () => {
            started += 1;
          },
        },
      );
      const tool = wrapped['tidy_memory'] as unknown as {
        execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
      };
      const pending = tool.execute({ dry_run: false }, { toolCallId: 'tc_slow' });
      expect(started).toBe(1);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as { cnt: number }).cnt,
      ).toBe(0);
      releaseTool();
      const result = await pending;
      expect(result['action_receipt']).toMatchObject({ status: 'ok' });
      expect(started).toBe(1);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as { cnt: number }).cnt,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it('keeps the direct-turn JSON contract out of the shared knowledge contract', () => {
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).not.toContain('MainTurnResponse');
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).not.toContain(
      'Direct-Turn Structured Response Contract',
    );
    expect(AILORA_DIRECT_TURN_RESPONSE_CONTRACT).toContain('MainTurnResponse');
    expect(AILORA_DIRECT_TURN_RESPONSE_CONTRACT).toContain('"action_claims"');
    expect(AILORA_DIRECT_TURN_RESPONSE_CONTRACT).toContain('"reply_text"');
  });
});

describe('Interaction prompt cache stability across steward memory updates', () => {
  it('keeps the immutable prefix byte-identical while delivering memory changes as a suffix delta', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const args = [
        ctx.db,
        ctx.steward,
        ctx.dir,
        '帮我记住我喜欢暖纸色',
        'thread_main',
        '帮我记住我喜欢暖纸色',
        '["delegate_worker"]',
        undefined,
        undefined,
      ] as const;
      const first = loadTurnAgentContext(...args);
      expect(first.promptParts.immutablePrefix).toContain('Ailora');
      expect(first.promptParts.dynamicSuffix).not.toContain('<memory_update');

      // Steward post-turn memory reconciliation updates USER.md and MEMORY.md.
      ctx.steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: '用户喜欢暖纸色界面',
        sourceQuote: '我喜欢暖纸色',
        actor: 'steward',
      });
      ctx.projector.syncIdentityDocs();
      const second = loadTurnAgentContext(...args);
      expect(second.prefixSha256).toBe(first.prefixSha256);
      expect(second.promptParts.dynamicSuffix).toContain('<memory_update');
      expect(second.promptParts.dynamicSuffix).toContain('用户喜欢暖纸色界面');

      // The delta is re-emitted relative to the frozen baseline on every turn (including after
      // ordinary history compaction) until the baseline itself is refreshed, so it cannot go stale.
      for (let turn = 0; turn < 3; turn += 1) {
        const repeated = loadTurnAgentContext(...args);
        expect(repeated.prefixSha256).toBe(first.prefixSha256);
        expect(repeated.promptParts.dynamicSuffix).toContain('<memory_update');
        expect(repeated.promptParts.dynamicSuffix).toContain('用户喜欢暖纸色界面');
      }

      // Explicit IDENTITY/SOUL edits intentionally refresh the frozen baseline once.
      ctx.db
        .prepare("UPDATE identity_docs SET content_md = ? WHERE doc_key = 'IDENTITY.md'")
        .run('# 自述\n\n- 称呼：小禾\n');
      const fourth = loadTurnAgentContext(...args);
      expect(fourth.prefixSha256).not.toBe(first.prefixSha256);
      expect(fourth.promptParts.immutablePrefix).toContain('小禾');
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps the complete bounded MEMORY.md in the frozen prefix without silent slicing', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const lines = Array.from(
        { length: 260 },
        (_, idx) => `- 长期记忆条目 ${idx} ${'细'.repeat(16)}`,
      );
      const longMemory = `# 记忆\n\n${lines.join('\n')}\n`;
      expect(longMemory.length).toBeGreaterThan(6000);
      ctx.db
        .prepare("UPDATE identity_docs SET content_md = ? WHERE doc_key = 'MEMORY.md'")
        .run(longMemory);
      const loaded = loadTurnAgentContext(
        ctx.db,
        ctx.steward,
        ctx.dir,
        '看看记忆',
        'thread_long_memory',
        '看看记忆',
        '["delegate_worker"]',
        undefined,
        undefined,
      );
      expect(loaded.promptParts.immutablePrefix).toContain('长期记忆条目 259');
    } finally {
      ctx.cleanup();
    }
  });

  it('refreshes the baseline instead of truncating large memory deltas', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const args = [
        ctx.db,
        ctx.steward,
        ctx.dir,
        '整理记忆',
        'thread_main',
        '整理记忆',
        '["delegate_worker"]',
        undefined,
        undefined,
      ] as const;
      const first = loadTurnAgentContext(...args);
      for (let i = 0; i < 36; i += 1) {
        ctx.steward.upsertClaim({
          topic: 'fact',
          tier: 'core',
          text: `长记忆条目 ${i} — 用户偏好的细节记录 ${'细'.repeat(8)}`,
          sourceQuote: `来源 ${i}`,
          actor: 'steward',
        });
      }
      ctx.projector.syncIdentityDocs();
      const refreshed = loadTurnAgentContext(...args);
      expect(refreshed.prefixSha256).not.toBe(first.prefixSha256);
      expect(refreshed.promptParts.dynamicSuffix).not.toContain('<memory_update');
      expect(refreshed.promptParts.immutablePrefix).toContain('长记忆条目 35');
      expect(refreshed.promptParts.immutablePrefix).toContain('长记忆条目 0');
    } finally {
      ctx.cleanup();
    }
  });

  it('loads legacy v3 prompt snapshots without core_claims_md and keeps the prefix stable', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const docs = ctx.db.prepare('SELECT doc_key, content_md FROM identity_docs').all() as Array<{
        doc_key: string;
        content_md: string;
      }>;
      const doc = (key: string): string => docs.find((d) => d.doc_key === key)?.content_md ?? '';
      const legacyBaseline = {
        identity_md: doc('IDENTITY.md'),
        soul_md: doc('SOUL.md'),
        user_md: doc('USER.md'),
        memory_md: '# 记忆\n\n- 旧版记忆基线标记',
        preferences: '',
        alignment: '',
      };
      ctx.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(
          'turn_prompt_snapshot_v3:thread_main',
          JSON.stringify({
            version: 3,
            baseline: legacyBaseline,
            updated_at: '2026-12-19T00:00:00.000Z',
          }),
          '2026-12-19T00:00:00.000Z',
        );
      const args = [
        ctx.db,
        ctx.steward,
        ctx.dir,
        '继续聊',
        'thread_main',
        '继续聊',
        '["delegate_worker"]',
        undefined,
        undefined,
        undefined,
      ] as const;
      const first = loadTurnAgentContext(...args);
      expect(first.promptParts.immutablePrefix).toContain('旧版记忆基线标记');
      const stored = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'turn_prompt_snapshot_v3:thread_main'")
        .get() as { value: string };
      const storedSnapshot = JSON.parse(stored.value) as {
        version: number;
        baseline: { core_claims_md?: string };
      };
      expect(storedSnapshot.version).toBe(3);
      expect(typeof storedSnapshot.baseline.core_claims_md).toBe('string');
      const second = loadTurnAgentContext(...args);
      expect(second.prefixSha256).toBe(first.prefixSha256);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps the newest core claim in context after core claims exceed forty', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const args = [
        ctx.db,
        ctx.steward,
        ctx.dir,
        '继续聊',
        'thread_main',
        '继续聊',
        '["delegate_worker"]',
        undefined,
        undefined,
        undefined,
      ] as const;
      const initial = loadTurnAgentContext(...args);
      for (let i = 0; i < 40; i += 1) {
        ctx.steward.upsertClaim({
          topic: 'fact',
          tier: 'core',
          text: `核心条目 ${String(i).padStart(2, '0')} 内容`,
          sourceQuote: `来源 ${i}`,
          actor: 'steward',
        });
      }
      ctx.projector.syncIdentityDocs();
      const withForty = loadTurnAgentContext(...args);
      ctx.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '核心条目 40 最新核心记忆',
        sourceQuote: '来源 40',
        actor: 'steward',
      });
      ctx.projector.syncIdentityDocs();
      const withFortyOne = loadTurnAgentContext(...args);
      const combined = `${withFortyOne.promptParts.immutablePrefix}\n${withFortyOne.promptParts.dynamicSuffix}`;
      expect(combined).toContain('核心条目 40 最新核心记忆');
      expect(combined).toContain('核心条目 00 内容');
      expect(withFortyOne.prefixSha256).toBe(withForty.prefixSha256);
      expect(initial.prefixSha256).not.toBe(withForty.prefixSha256);
    } finally {
      ctx.cleanup();
    }
  });

  it('enforces the 4000-token core claims budget even when the first claim is oversized', () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      ctx.db.prepare("UPDATE identity_docs SET content_md = '' WHERE doc_key = 'MEMORY.md'").run();
      const hugeMarker = 'HUGE_CORE_CLAIM_SENTINEL';
      ctx.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: `${hugeMarker}${'超长核心记忆。'.repeat(1000)}`,
        sourceQuote: '来源 巨大',
        actor: 'steward',
        salience: 1,
      });
      const normalText = '可保留的普通核心事实';
      ctx.steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: normalText,
        sourceQuote: '来源 普通',
        actor: 'steward',
        salience: 0.1,
      });
      const loaded = loadTurnAgentContext(
        ctx.db,
        ctx.steward,
        ctx.dir,
        '继续聊',
        'thread_main',
        '继续聊',
        '["delegate_worker"]',
        undefined,
        undefined,
        undefined,
      );
      expect(loaded.promptParts.immutablePrefix).not.toContain(hugeMarker);
      expect(loaded.promptParts.immutablePrefix).toContain(normalText);
      const stored = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'turn_prompt_snapshot_v3:thread_main'")
        .get() as { value: string };
      const coreClaimsMd = String(
        (JSON.parse(stored.value) as { baseline: { core_claims_md?: string } }).baseline
          .core_claims_md ?? '',
      );
      expect(coreClaimsMd).toContain(normalText);
      expect(coreClaimsMd).not.toContain(hugeMarker);
      const totalTokens = coreClaimsMd
        .split('\n')
        .filter((line) => line.length > 0)
        .reduce((sum, line) => sum + estimateTextTokens(line) + 1, 0);
      expect(totalTokens).toBeLessThanOrEqual(4000);
    } finally {
      ctx.cleanup();
    }
  });

  it('hides verifier subagent runs from run detail and excludes them from parent run payloads', async () => {
    const ctx = createAgentTestCtx({ streams: [] });
    try {
      const store = new RunStore(ctx.db);
      const headers = await getAuthHeaders(ctx.app);
      const parent = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'agent-core-verifier-parent',
        trace_id: 'tr_agent_core_verifier_parent',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '父任务',
        intent: '父任务',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      const verifier = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'agent-core-verifier-child',
        trace_id: 'tr_agent_core_verifier_parent',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '隐藏核验子任务',
        intent: '隐藏核验子任务',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'verifier',
      }).run;
      // Simulate a legacy parent-linked verifier row (new protocols never nest verifier children).
      ctx.db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(parent.id, verifier.id);
      const hiddenRes = await ctx.app.request(`/api/runs/${verifier.id}`, { headers });
      expect(hiddenRes.status).toBe(404);
      const parentRes = await ctx.app.request(`/api/runs/${parent.id}`, { headers });
      expect(parentRes.status).toBe(200);
      const parentText = await parentRes.text();
      expect(parentText).not.toContain(verifier.id);
      expect(parentText).not.toContain('隐藏核验子任务');
    } finally {
      ctx.cleanup();
    }
  });
});
