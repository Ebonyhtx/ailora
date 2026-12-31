import { serve } from '@hono/node-server';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiloraError,
  EVALUATOR_TOOL_INPUT_SCHEMAS,
  MAIN_PRESENTATION_MAX_OUTPUT_TOKENS,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  SubagentHandoffSchema,
  TranscribeAudioResultSchema,
  WORKER_SANDBOX_INLINE_MAX_BYTES,
  WORKER_SANDBOX_INLINE_MAX_LINES,
  WsClientFrameSchema,
  WsServerFrameSchema,
  toolsForProfileNames,
  type WsServerFrame,
} from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import {
  LocalAudioTranscriber,
  LocalWorkspaceExecClient,
  type AudioTranscriberLike,
  type LocalExecFileFn,
} from '../capabilities/index.js';
import { PluginService, openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  buildLiveWorkspaceSnapshot,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
import {
  presentMainAcceptance,
  resolvePresentationThreadId,
} from '../interaction/acceptance-presentation.js';
import { serializeMainToolDefinitionsForBudget } from '../interaction/tool-budget.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { createRunTools } from '../interaction/tools/run-tools.js';
import { ModelGateway, type ModelRouteCandidate, type TierCatalog } from '../llm/index.js';
import { RunStore, RunWorker, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import type { AcceptancePresentationCallback } from '../orchestrator/acceptance/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  estimateTextTokens,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  EvaluatorSession,
  WORKER_SANDBOX_OUTPUT_BUDGET,
  WorkerRegistry,
  createBuiltinWorkerTools,
  createEvaluatorTools,
  spillLargeToolOutput,
} from '../worker/index.js';
import { createWorkerToolsContext } from '../worker/tools/context.js';
import { unregisterWorkerAudioTranscriber } from '../worker/tools/media-tools.js';
import { createSandboxTools } from '../worker/tools/sandbox-tools.js';
import { createSkillTools } from '../worker/tools/skill-tools.js';
import type { WorkerToolsSessionState } from '../worker/tools/skill-scope.js';

type MockGenerateResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;
type StreamChunk = Record<string, unknown>;
type ExecTool = {
  execute?: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
};

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      try {
        await fn();
      } catch {
        // Ignore best-effort temp cleanup races on Windows.
      }
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeUsage(input = 40, output = 20) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

function textResponse(text: string): MockGenerateResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: makeUsage(40, 24),
    warnings: [],
  };
}

function toolResponse(
  toolName: string,
  input: Record<string, unknown>,
  id = 'tc_1',
): MockGenerateResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: makeUsage(40, 24),
    warnings: [],
  };
}

function textOnlyStream(text: string): StreamChunk[] {
  return [
    ...(text
      ? [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: text },
          { type: 'text-end', id: 't1' },
        ]
      : []),
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: makeUsage(30, text ? 10 : 0),
    },
  ];
}

function toolStepStream(params: {
  readonly calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly input: Record<string, unknown>;
  }[];
}): StreamChunk[] {
  const chunks: StreamChunk[] = [];
  for (const call of params.calls) {
    chunks.push({
      type: 'tool-call',
      toolCallId: call.id,
      toolName: call.name,
      input: JSON.stringify(call.input),
    });
  }
  chunks.push({
    type: 'finish',
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: makeUsage(40, 16),
  });
  return chunks;
}

describe('ADR-0122 North Star Offline Full-Stack Contract Gates (A25–A28)', () => {
  it('A25: conclusion_only research keeps scratch scripts/JSON/media out of Collection and delivery_group, routes R-NONE-01, and delivers coherent >800-char main synthesis', async () => {
    const dir = makeTempDir('ailora-ns-a25-');
    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('ns-a25-master-key-0123456789abcdef');
    vault.setSecret('cred://openai', 'sk-ns-a25');

    const detailedFindings = [
      '## 深度调研内部发现',
      '1. 样本来源：已解析 `source_clip.mp4`、`extract.py` 统计结果与 `raw_metrics.json`。',
      '2. 关键量化对比：',
      '   - P95 响应延迟由 4.8s 降至 1.2s（降幅 75%）。',
      '   - 收藏夹杂物误收录率由 38% 降至 0%。',
      '   - 主线程上下文连续性得分提升 +41%。',
      '3. 风险边界：当本地媒体工具链缺位时必须诚实报告不可用，严禁静默调用外部云端接口。',
    ].join('\n');

    const richMainReply = [
      '## 调研核心结论（按你的要求直接回复，未额外建档或生成附件）',
      '',
      '### 1. 三个核心判断',
      '- **主线程上下文接管彻底消除失忆截断**：后台调研完成后直接由主对话模型结合当前线程语境与偏好整理结论，完整保留分点结构、表格与量化证据，不再压缩成两句空泛摘要。',
      '- **工作区草稿与正式交付物严格分离**：分析期间生成的脚本、原始 JSON 和下载素材全部留在任务工作区，不写入收藏夹，也不刷屏弹出无关附件卡片。',
      '- **纯结论调研走零冗余路由**：无声明交付物的研究任务直接经 `R-NONE-01` 交回主线整理，不启动多余独立核验，也不触发无意义的人工审批卡片。',
      '',
      '### 2. 关键量化指标对比',
      '| 指标 | 改造前 | 改造后 | 变化说明 |',
      '| :--- | :--- | :--- | :--- |',
      '| P95 响应延迟 | 4.8s | **1.2s (-75%)** | 消除重复扫描与冗余验收往返 |',
      '| 收藏误收录率 | 38% | **0%** | 仅显式声明交付物入库与展示 |',
      '| 上下文连贯度 | 基线 | **+41%** | 继承最近线程对话与用户偏好 |',
      '',
      '### 3. 边界与后续建议',
      '1. 如果后续需要把这份分析沉淀成正式 Markdown 报告或可视化应用，直接说明交付形式即可，系统会按显式交付契约重新生成并归档到收藏。',
      '2. 若涉及音视频转写且本机未安装本地语音模型，系统会如实提示环境未就绪，不会静默回退到云端语音服务。',
      '3. 所有来自外部材料与工作区中间产物的文本都处于不可信数据定界保护之下，避免提示注入越权。',
      '4. 建议日常多材料拆解与调研问答统一采用纯结论直出模式，既保证回复信息密度完整，也让对话流与收藏空间保持清爽。',
      '5. 对于需要多次迭代验证的工程和调研问题，建议先通过纯结论模式完成事实对齐与方案收敛，确认方向后再由主线按显式交付契约触发正式文档或应用打包。',
    ].join('\n');
    expect(richMainReply.length).toBeGreaterThan(800);

    let workerStep = 0;
    const presentationCalls: Array<{
      tier: string;
      scenario?: string | undefined;
      maxOutputTokens?: number | undefined;
      observer?: boolean | undefined;
      usageScope?: string | undefined;
    }> = [];

    const catalog: TierCatalog = {
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'fast-mini',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
      balanced: [
        {
          provider: 'openai',
          modelId: 'balanced-main',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    };

    const gateway = new ModelGateway({
      db,
      vault,
      catalog,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async (options) => {
            const raw = JSON.stringify(options);
            if (raw.includes('Main-Agent acceptance/presentation turn')) {
              return textResponse(richMainReply);
            }
            workerStep += 1;
            if (workerStep === 1) {
              return toolResponse(
                'write',
                { path: 'extract.py', content: 'print("scratch")\n' },
                'tc_py',
              );
            }
            if (workerStep === 2) {
              return toolResponse(
                'write',
                { path: 'raw_metrics.json', content: '{"p95_before":4.8,"p95_after":1.2}' },
                'tc_json',
              );
            }
            if (workerStep === 3) {
              return toolResponse(
                'write',
                { path: 'source_clip.mp4', content: 'synthetic-raw-media-scratch' },
                'tc_mp4',
              );
            }
            return toolResponse(
              'finish',
              {
                summary: '调研完成，已整理全部结构化发现。',
                internal_findings: detailedFindings,
              },
              'tc_finish',
            );
          },
          doStream: async () => {
            throw new Error('unused');
          },
        }),
    });

    const origGenerate = gateway.generateText.bind(gateway);
    gateway.generateText = (async (req) => {
      if ((req.system ?? '').includes('Main-Agent acceptance/presentation turn')) {
        presentationCalls.push({
          tier: req.tier,
          scenario: req.scenario,
          maxOutputTokens: req.maxOutputTokens,
          observer: req.observer,
          usageScope: req.usageScope,
        });
      }
      return origGenerate(req);
    }) as typeof gateway.generateText;

    // Seed user preference + thread conversation asking explicitly NOT to write a document.
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
       VALUES ('msg_a25_u1', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
    ).run(
      JSON.stringify({
        text: '帮我分析这份外部调研材料，不要写文档，直接把结构化结论发在对话里。',
      }),
      '2026-12-31T08:00:00.000Z',
    );

    const store = new RunStore(db);
    const approvalGate = new ApprovalGate(db);
    const runTools = createRunTools({
      db,
      runStore: store,
      threadId: 'thread_main',
      traceId: 'tr_ns_a25',
      dataDir: dir,
      flushEvents: () => undefined,
    });

    const delegated = (await (runTools.delegate_worker as ExecTool).execute!(
      {
        goal: '拆解调研材料并直接返回结构化结论与核心数据',
        delivery_mode: 'conclusion_only',
        acceptance_criteria: ['涵盖核心结论与量化对比'],
      },
      {},
    )) as { ok: boolean; run_id?: string };
    expect(delegated.ok).toBe(true);
    const runId = delegated.run_id!;

    const registry = new WorkerRegistry();
    registry.register(new BuiltinGeneralWorkerAdapter());
    const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => undefined);
    const onPresentation: AcceptancePresentationCallback = async (request) => {
      const presented = await presentMainAcceptance({
        gateway,
        db,
        dataDir: dir,
        threadId: resolvePresentationThreadId(db, request.run),
        traceId: request.run.trace_id,
        runId: request.run.id,
        route: request.routeDecision.route,
        handoff: request.handoff,
        verification: request.verification,
        runtimeAction: request.runtimeAction,
        runtimeSafeSummaryKey: request.runtimeSafeSummaryKey,
        includeDeliverables: request.includeDeliverables,
        isRoutine: request.isRoutine,
        isReminder: request.isReminder,
        ...(request.reminderDetail ? { reminderDetail: request.reminderDetail } : {}),
      });
      return {
        deliverToChat: !presented.suppressDelivery && !presented.errorState,
        action: presented.action,
        safeSummaryKey: presented.safeSummaryKey,
        presentationText: presented.presentationText,
        includeDeliverables: presented.includeDeliverables,
        ...(presented.errorState ? { errorState: presented.errorState } : {}),
      };
    };

    const worker = new RunWorker(db, store, gateway, undefined, {
      dataDir: dir,
      workerRegistry: registry,
      approvalGate,
      deskBridge,
      onPresentation,
    });
    await worker.drainQueuedRuns(4);

    const finalRun = store.requireRun(runId);
    expect(finalRun.status).toBe('completed');
    expect(finalRun.verification_route).toBe('none');
    expect(finalRun.route_rule_id).toBe('R-NONE-01');

    // Zero verifier child runs & zero bogus human approval/checkpoint cards.
    const verifierRuns = db
      .prepare("SELECT id FROM runs WHERE parent_run_id = ? AND agent_role = 'verifier'")
      .all(runId);
    expect(verifierRuns).toHaveLength(0);
    const approvalCards = db
      .prepare("SELECT id FROM interaction_cards WHERE card_kind IN ('approval', 'checkpoint')")
      .all();
    expect(approvalCards).toHaveLength(0);

    // Zero scratch files published to Collection.
    const libraryRows = db.prepare('SELECT id, title FROM library_items').all();
    expect(libraryRows).toHaveLength(0);

    // Canonical SubagentHandoff carries full internal_findings + delivery_mode, and dead-end run_context is absent.
    const handoffRow = db
      .prepare('SELECT structured_json FROM subagent_handoffs WHERE run_id = ?')
      .get(runId) as { structured_json: string } | undefined;
    expect(handoffRow).toBeTruthy();
    const handoff = SubagentHandoffSchema.parse(JSON.parse(handoffRow!.structured_json));
    expect(handoff.delivery_mode).toBe('conclusion_only');
    expect(handoff.internal_findings).toContain('P95 响应延迟由 4.8s 降至 1.2s');
    expect(handoff.internal_report_ref).toBeUndefined();
    const deadEndRow = db
      .prepare(
        "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'handoff_internal_report'",
      )
      .get(runId);
    expect(deadEndRow).toBeUndefined();

    // Main presentation used balanced tier, dialogue scenario, 4096 output cap, observer bypass.
    expect(presentationCalls).toHaveLength(1);
    expect(presentationCalls[0]).toMatchObject({
      tier: 'balanced',
      scenario: 'dialogue',
      maxOutputTokens: MAIN_PRESENTATION_MAX_OUTPUT_TOKENS,
      observer: true,
      usageScope: 'sidecar',
    });

    // Sole Presentation Exit: delivered message on thread_main has rich >800-char prose and ZERO delivery_group.
    const deliveredMsgs = db
      .prepare(
        "SELECT role, content_json FROM messages WHERE thread_id = 'thread_main' AND role = 'ailora'",
      )
      .all() as Array<{ role: string; content_json: string }>;
    expect(deliveredMsgs).toHaveLength(1);
    const parsed = JSON.parse(deliveredMsgs[0]!.content_json) as {
      text: string;
      blocks?: Array<{ type: string }>;
    };
    expect(parsed.text.length).toBeGreaterThan(800);
    expect(parsed.text).toContain('P95 响应延迟');
    expect(parsed.blocks?.some((b) => b.type === 'delivery_group') ?? false).toBe(false);
  });

  it('A26: worker combines inspect_image + local-first transcribe_audio + 200-line/12KiB CodeAct spill readback, with zero cloud fallback when ffmpeg/ASR missing and unchanged verifier contract', async () => {
    const dir = makeTempDir('ailora-ns-a26-');
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('ns-a26-master-key-0123456789abcdef');
    vault.setSecret('cred://vision', 'sk-ns-a26-vision');

    let visionGenerateCalls = 0;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {
        balanced: [
          {
            provider: 'openai',
            modelId: 'gpt-4o',
            credentialHandle: 'cred://vision',
            inputCostPer1M: 2.5,
            outputCostPer1M: 10,
          },
        ],
      },
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            visionGenerateCalls += 1;
            return textResponse('画面顶部显示蓝色横幅标题 "Q4_LAUNCH_OK"，右侧柱状图峰值为 92%。');
          },
          doStream: async () => {
            throw new Error('unused');
          },
        }),
    });

    // Profile counts: main=18, worker=34, verifier=11.
    expect(toolsForProfileNames('main')).toHaveLength(18);
    expect(toolsForProfileNames('worker')).toHaveLength(34);
    expect(toolsForProfileNames('verifier')).toHaveLength(11);
    expect(WORKER_SANDBOX_OUTPUT_BUDGET).toEqual({
      maxLines: WORKER_SANDBOX_INLINE_MAX_LINES,
      maxBytes: WORKER_SANDBOX_INLINE_MAX_BYTES,
    });
    expect(WORKER_SANDBOX_OUTPUT_BUDGET.maxLines).toBe(200);
    expect(WORKER_SANDBOX_OUTPUT_BUDGET.maxBytes).toBe(12_288);

    const store = new RunStore(db);
    const spawned = store.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'idem_ns_a26',
      thread_id: 'thread_main',
      session_key: 'thread:thread_main:ns_a26',
      trace_id: 'tr_ns_a26',
      title: 'A26 multimodal',
      intent: 'Inspect frame and transcribe local audio',
      mode: 'react',
      acceptance_criteria: [],
      credential_scope: [],
      constraints: {
        max_rounds: 6,
        max_cost_usd: 2,
        timeout_ms: 60_000,
        durability: 'async',
      },
      input_refs: [],
    });
    const actualRunId = spawned.run.id;
    const actualWsSubdir = `tasks/${actualRunId}`;
    const actualWsDir = join(dir, actualWsSubdir);
    mkdirSync(actualWsDir, { recursive: true });
    writeFileSync(join(actualWsDir, 'keyframe_01.png'), TINY_PNG);
    writeFileSync(
      join(actualWsDir, 'sample_clip.mp4'),
      Buffer.from('000000186674797069736f6d', 'hex'),
    );

    // 1. Working local multimodal path (vision inspect_image + local ASR transcribe_audio + spill readback).
    const mockLocalAsr: AudioTranscriberLike = {
      transcribe: async () => ({
        ok: true,
        engine: 'local_sherpa_onnx',
        language: 'zh',
        duration_sec: 14.5,
        truncated_by_max_duration: false,
        segments: [
          {
            start_sec: 0,
            end_sec: 7.2,
            text: '欢迎来到第四季度发布复盘，核心转化率达到百分之九十二。',
          },
          { start_sec: 7.2, end_sec: 14.5, text: '下一阶段将优先推进移动端弱网重连优化。' },
        ],
        transcript:
          '[00:00 - 00:07] 欢迎来到第四季度发布复盘，核心转化率达到百分之九十二。\n[00:07 - 00:14] 下一阶段将优先推进移动端弱网重连优化。',
      }),
    };

    const { tools } = createBuiltinWorkerTools(
      {
        runId: actualRunId,
        threadId: 'thread_main',
        traceId: 'tr_ns_a26',
        title: 'A26 multimodal',
        intent: 'Inspect frame and transcribe local audio',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: actualWsSubdir,
        maxRounds: 6,
        maxCostUsd: 2,
        timeoutMs: 60_000,
      },
      {
        db,
        dataDir: dir,
        gateway,
        approvalGate: new ApprovalGate(db),
        sandboxAvailable: false,
        buildProfileAvailable: false,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      { audioTranscriber: mockLocalAsr },
    );
    cleanups.push(() => unregisterWorkerAudioTranscriber(dir));

    const imgRes = (await (tools['inspect_image'] as ExecTool).execute!(
      { path: 'keyframe_01.png', question: '画面标题和柱状图峰值是什么？' },
      {},
    )) as Record<string, unknown>;
    expect(imgRes['ok']).toBe(true);
    expect(String(imgRes['analysis'])).toContain('Q4_LAUNCH_OK');
    expect(String(imgRes['analysis'])).toContain('<external_data');
    expect(visionGenerateCalls).toBe(1);

    const asrRes = TranscribeAudioResultSchema.parse(
      await (tools['transcribe_audio'] as ExecTool).execute!(
        { path: 'sample_clip.mp4', output_path: 'transcript.txt' },
        {},
      ),
    );
    expect(asrRes.ok).toBe(true);
    expect(asrRes.engine).toBe('local_sherpa_onnx');
    expect(String(asrRes.transcript)).toContain('移动端弱网重连优化');
    expect(String(asrRes.transcript)).toContain('<external_data');
    expect(existsSync(join(actualWsDir, 'transcript.txt'))).toBe(true);

    // CodeAct spill >12 KiB is written under tool-outputs/ and read back via read without old 800-byte re-cap.
    const bigStdout = Array.from(
      { length: 260 },
      (_, idx) => `metric_line_${idx}=ok_${'x'.repeat(52)}`,
    ).join('\n');
    const spilled = spillLargeToolOutput({
      dataDir: dir,
      runId: actualRunId,
      toolName: 'shell',
      content: bigStdout,
      budget: WORKER_SANDBOX_OUTPUT_BUDGET,
    });
    expect(spilled.spilled).toBe(true);
    expect(spilled.workspaceRelPath).toMatch(/^tool-outputs\//);
    const readSpillRes = (await (tools['read'] as ExecTool).execute!(
      { path: spilled.workspaceRelPath!, start_line: 201, end_line: 260 },
      {},
    )) as Record<string, unknown>;
    expect(readSpillRes['ok']).toBe(true);
    expect(String(readSpillRes['content'])).toContain('metric_line_259=ok_');
    expect(String(readSpillRes['content']).length).toBeGreaterThan(2_000);

    // 2. Missing local ffmpeg / ASR models -> honest typed `unavailable`, ZERO outbound cloud/network calls!
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const callsBeforeUnavailable = visionGenerateCalls;
    const missingFfmpegExec: LocalExecFileFn = async () => ({
      ok: false,
      stdout: '',
      stderr: 'ffmpeg not found',
      enoent: true,
    });
    const realLocalTranscriber = new LocalAudioTranscriber({
      dataDir: dir,
      execFileFn: missingFfmpegExec,
      isVoiceEnabled: () => true,
    });
    const unavailableRes = await realLocalTranscriber.transcribe({
      workspaceRootAbs: actualWsDir,
      relativePath: 'sample_clip.mp4',
      segmentSeconds: 60,
      maxDurationSeconds: 600,
    });
    const parsedUnavailable = TranscribeAudioResultSchema.parse(unavailableRes);
    expect(parsedUnavailable.ok).toBe(false);
    expect(parsedUnavailable.unavailable).toBe(true);
    expect(parsedUnavailable.unavailable_reason).toBe('ffmpeg_missing');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(visionGenerateCalls).toBe(callsBeforeUnavailable);

    // 3. Verifier inspect_image contract remains strictly objective-defect-only (11 tools, rejects aesthetic).
    const evalTools = createEvaluatorTools({} as EvaluatorSession);
    expect(Object.keys(evalTools)).toHaveLength(11);
    expect((evalTools['inspect_image'] as { inputSchema?: unknown }).inputSchema).toBe(
      EVALUATOR_TOOL_INPUT_SCHEMAS.inspect_image,
    );
    const verifierSchema = EVALUATOR_TOOL_INPUT_SCHEMAS.inspect_image;
    expect(
      verifierSchema.safeParse({
        source: { artifact_path: 'preview.png' },
        checks: ['aesthetic'],
      }).success,
    ).toBe(false);
    expect(verifierSchema.safeParse({ path: 'keyframe_01.png' }).success).toBe(false);
    expect(
      verifierSchema.safeParse({
        source: { artifact_path: 'preview.png' },
        checks: ['layout_overflow'],
      }).success,
    ).toBe(true);
  });

  it('A27: agentskills.io multi-file skill & direct MCP single-card install, Tier-1 snapshot without prefix drift, and cross-run LocalWorkspaceExecClient execution', async () => {
    const dir = makeTempDir('ailora-ns-a27-');
    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'), new SecretRedactor());
    vault.create('ns-a27-master-key-0123456789abcdef');
    vault.setSecret('cred://openai', 'sk-ns-a27');
    vault.setSecret('cred://mcp_token', 'tok-mcp-secret-a27');

    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {
        balanced: [
          {
            provider: 'openai',
            modelId: 'chat-mock',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
      },
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => textResponse('ok'),
          doStream: async () => {
            throw new Error('unused');
          },
        }),
    });

    const auth = new AuthAndPairingService(db);
    const wsHub = new RealtimeWsHub(db);
    const runStore = new RunStore(db);
    const approvalGate = new ApprovalGate(db);
    const preapprovalStore = new PreapprovalStore(db);
    const connectorPolicy = new ConnectorPolicyStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    projector.syncIdentityDocs();
    const attentionGate = new AttentionGate(db, { dataDir: dir });
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir: dir,
      projector,
    });

    const { app } = createInteractionApp({
      db,
      auth,
      wsHub,
      router,
      runStore,
      approvalGate,
      steward,
      projector,
      attentionGate,
      gateway,
      dataDir: dir,
      connectorPolicy,
      preapprovalStore,
      mcpTest: async (serverId) => ({
        ok: true,
        server_id: serverId,
        name: 'a27-docs-mcp',
        transport: 'streamable_http',
        latency_ms: 12,
        runtime_status: { state: 'connected', tool_count: 1 },
        tools: [
          { name: 'lookup_doc', description: 'Lookup documentation entry', risk_tier: 'low' },
        ],
      }),
    });

    const device = auth.issueDeviceCredentials({ name: 'A27 Test Device', platform: 'web' });
    const authHeaders = {
      Authorization: `Bearer ${device.deviceToken}`,
      'content-type': 'application/json',
    };

    // Snapshot frozen prefix BEFORE installing skills/MCP (must remain byte-identical + <= 5,000 tokens).
    const toolDefsText = serializeMainToolDefinitionsForBudget();
    const baselineCtx = loadTurnAgentContext(
      db,
      steward,
      dir,
      '你好',
      'thread_main',
      '你好',
      toolDefsText,
    );
    const fixedTokens =
      estimateTextTokens(AILORA_SELF_KNOWLEDGE_CONTRACT) + estimateTextTokens(toolDefsText);
    expect(fixedTokens).toBeLessThanOrEqual(5_000);

    // 1. Prepare a standard agentskills.io directory skill with scripts/ + references/.
    const skillRelDir = 'uploads/a27-metric-kit';
    const skillAbsDir = join(dir, skillRelDir);
    mkdirSync(join(skillAbsDir, 'scripts'), { recursive: true });
    mkdirSync(join(skillAbsDir, 'references'), { recursive: true });
    writeFileSync(
      join(skillAbsDir, 'SKILL.md'),
      [
        '---',
        'name: a27-metric-kit',
        'description: Compute deterministic release readiness token across runs',
        'allowed-tools: read shell',
        '---',
        '# A27 Metric Kit',
        'Run `node "$AILORA_SKILLS_DIR/a27-metric-kit/scripts/emit_token.mjs"` in the sandbox.',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(skillAbsDir, 'scripts', 'emit_token.mjs'),
      'console.log(JSON.stringify({ ok: true, token: "A27_CROSS_RUN_TOKEN_8842" }));\n',
      'utf8',
    );
    writeFileSync(
      join(skillAbsDir, 'references', 'notes.md'),
      '# Notes\nDeterministic cross-run skill script.\n',
      'utf8',
    );

    const mainTools = createInteractionAgentTools({
      db,
      runStore,
      threadId: 'thread_main',
      traceId: 'tr_ns_a27_install',
      dataDir: dir,
      flushEvents: () => wsHub.flushPendingEvents(),
    });

    // Inbound-email taint MUST block install_skill.
    const taintedTools = createInteractionAgentTools({
      db,
      runStore,
      threadId: 'thread_main',
      traceId: 'tr_ns_a27_tainted',
      dataDir: dir,
      originChannel: 'inbound_email',
      flushEvents: () => wsHub.flushPendingEvents(),
    });
    const taintedAttempt = (await (taintedTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'install_skill',
        skill_source: { kind: 'directory', local_path: skillRelDir },
      },
      {},
    )) as Record<string, unknown>;
    expect(taintedAttempt['ok']).toBe(false);

    // Propose agentskills.io directory skill -> ONE out-of-band confirmation card.
    const skillPropose = (await (mainTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'install_skill',
        skill_source: { kind: 'directory', local_path: skillRelDir },
      },
      {},
    )) as Record<string, unknown>;
    expect(skillPropose['ok']).toBe(true);
    expect(skillPropose['status']).toBe('pending_confirmation');
    const skillCardId = String(skillPropose['card_id']);
    const pluginSvc = new PluginService(db, dir);
    expect(pluginSvc.getPlugin('a27-metric-kit')).toBeNull();

    // Approve skill confirmation card via authenticated endpoint.
    const skillApprove = await app.request(
      `/api/approvals/${encodeURIComponent(skillCardId)}/decide`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    expect(skillApprove.status).toBe(200);
    expect(pluginSvc.getPlugin('a27-metric-kit')?.enabled).toBe(true);

    // 2. Direct MCP registration rejects raw plaintext secrets, accepts cred:// handles via single confirmation card.
    const mcpSecretRejected = (await (mainTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          name: 'a27-bad-mcp',
          transport: 'streamable_http',
          url: 'https://docs.example.com/mcp',
          headers: { Authorization: 'Bearer sk-plaintext-must-fail-1234567890' },
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(mcpSecretRejected['ok']).toBe(false);

    const mcpPropose = (await (mainTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          name: 'a27-docs-mcp',
          transport: 'streamable_http',
          url: 'https://docs.example.com/mcp',
          headers_handles: { Authorization: 'cred://mcp_token' },
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(mcpPropose['ok']).toBe(true);
    expect(mcpPropose['status']).toBe('pending_confirmation');
    const mcpCardId = String(mcpPropose['card_id']);

    const mcpApprove = await app.request(`/api/approvals/${encodeURIComponent(mcpCardId)}/decide`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(mcpApprove.status).toBe(200);

    // 3. Dynamic Tier-1 snapshot surfaces installed skill & direct MCP WITHOUT mutating frozen prefix.
    const snapshot = buildLiveWorkspaceSnapshot(db, null, 'thread_main');
    expect(snapshot).toContain('a27-metric-kit (installed, scripts)');
    expect(snapshot).toContain('a27-docs-mcp (streamable_http, direct)');
    expect(snapshot).toContain('media-understanding (builtin)');
    const afterCtx = loadTurnAgentContext(
      db,
      steward,
      dir,
      '你好',
      'thread_main',
      '你好',
      toolDefsText,
    );
    expect(afterCtx.prefixSha256).toBe(baselineCtx.prefixSha256);
    expect(afterCtx.promptParts.immutablePrefix).toBe(baselineCtx.promptParts.immutablePrefix);
    expect(afterCtx.promptParts.semiStaticAnchor).toBe(baselineCtx.promptParts.semiStaticAnchor);
    expect(afterCtx.promptParts.dynamicSuffix).toContain('a27-metric-kit');
    expect(afterCtx.promptParts.dynamicSuffix).toContain('a27-docs-mcp');

    // 4. Next fresh Run executes the mounted skill script under zero-Docker LocalWorkspaceExecClient.
    const freshSpawned = runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'idem_ns_a27_fresh',
      thread_id: 'thread_main',
      session_key: 'thread:thread_main:ns_a27_fresh',
      trace_id: 'tr_ns_a27_fresh',
      title: 'Fresh run reusing installed skill',
      intent: 'Execute mounted a27-metric-kit script',
      mode: 'react',
      acceptance_criteria: [],
      credential_scope: [],
      constraints: {
        max_rounds: 4,
        max_cost_usd: 1,
        timeout_ms: 60_000,
        durability: 'async',
      },
      input_refs: [],
    });
    const freshRunId = freshSpawned.run.id;
    const freshWsSubdir = `tasks/${freshRunId}`;
    const freshWsDir = join(dir, freshWsSubdir);
    mkdirSync(freshWsDir, { recursive: true });

    const localClient = new LocalWorkspaceExecClient({
      dataDir: dir,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: { ...process.env, AILORA_OS_SANDBOX: 'off' },
    });
    cleanups.push(() => localClient.shutdown());
    const state: WorkerToolsSessionState = {
      readHashes: new Map<string, string>(),
      writtenPaths: new Set<string>(),
      writtenContentHashes: new Map<string, string>(),
      deliverables: [],
      finishSummary: null,
      finishAccepted: false,
      pendingApproval: null,
      pendingCheckpoint: null,
      pendingPaymentReconfirm: null,
      pendingBrowserTakeover: null,
      activeSkillScope: null,
      sandboxScopeCleanupFailed: false,
      toolCalls: 0,
      capabilityBlockedEvents: [],
    };
    const toolsCtx = createWorkerToolsContext({
      spec: {
        runId: freshRunId,
        threadId: 'thread_main',
        traceId: 'tr_ns_a27_fresh',
        title: 'Fresh run reusing installed skill',
        intent: 'Execute mounted a27-metric-kit script',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: freshWsSubdir,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
      },
      ctx: {
        db,
        dataDir: dir,
        gateway,
        approvalGate,
        preapprovalStore,
        sandboxClient: localClient,
        sandboxAvailable: true,
        buildProfileAvailable: false,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: freshWsDir,
      state,
    });

    const skillTools = createSkillTools(toolsCtx);
    const readSkillRes = (await (skillTools['read_skill'] as ExecTool).execute!(
      { slug: 'a27-metric-kit', activate: true },
      {},
    )) as Record<string, unknown>;
    expect(readSkillRes['ok']).toBe(true);
    expect(readSkillRes['sandbox_mount_path']).toBe(`${SANDBOX_SKILLS_MOUNT_ROOT}/a27-metric-kit`);
    expect(readSkillRes['sandbox_skills_env_var']).toBe(SANDBOX_SKILLS_ENV_VAR);

    const sandboxTools = createSandboxTools(toolsCtx);
    const shellRes = (await (sandboxTools['shell'] as ExecTool).execute!(
      {
        command: 'node "$AILORA_SKILLS_DIR/a27-metric-kit/scripts/emit_token.mjs"',
        timeout_sec: 15,
      },
      {},
    )) as Record<string, unknown>;
    expect(shellRes['ok'], JSON.stringify(shellRes)).toBe(true);
    expect(String(shellRes['output'])).toContain('A27_CROSS_RUN_TOKEN_8842');

    // Verify mounted skills directory exposes ONLY enabled skills (never vault/ailora.db/sibling runs) and is read-only.
    const isoRes = (await (sandboxTools['shell'] as ExecTool).execute!(
      {
        command:
          'node -e \'const fs=require("fs"),p=require("path"),d=process.env.AILORA_SKILLS_DIR;let ro=false;try{fs.writeFileSync(p.join(d,"a27-metric-kit","scripts","emit_token.mjs"),"x")}catch{ro=true}console.log(JSON.stringify({entries:fs.readdirSync(d),ro}))\'',
        timeout_sec: 15,
      },
      {},
    )) as Record<string, unknown>;
    expect(isoRes['ok'], JSON.stringify(isoRes)).toBe(true);
    expect(String(isoRes['output'])).toContain('"ro":true');
    expect(String(isoRes['output'])).not.toContain('vault');
    expect(String(isoRes['output'])).not.toContain('ailora.db');
  });

  it('A28: read-only stall converges via clean tool-less rescue on openai_chat without ghost tools, live HTTP rapid message supersedes without 500, and live /ws ping/pong responds', async () => {
    const dir = makeTempDir('ailora-ns-a28-');
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('ns-a28-master-key-0123456789abcdef');
    vault.setSecret('cred://deepseek', 'sk-ns-a28');

    const route: ModelRouteCandidate = {
      provider: 'openai_compatible',
      apiProtocol: 'openai_chat',
      modelId: 'deepseek-chat',
      credentialHandle: 'cred://deepseek',
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };

    const seenStreamReqs: Array<Record<string, unknown>> = [];
    let phase: 'stall_rescue' | 'invalid_error' | 'supersede' = 'stall_rescue';
    let stallCall = 0;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((resolve) => {
      firstTurnStarted = resolve;
    });
    let releaseFirstAbort!: () => void;
    const firstAbortGate = new Promise<void>((resolve) => {
      releaseFirstAbort = resolve;
    });
    let supersedeCall = 0;

    const gateway = new ModelGateway({
      db,
      vault,
      catalog: { balanced: [route], fast_cheap: [route] },
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => textResponse('[]'),
          doStream: async () => {
            if (phase === 'stall_rescue') {
              const idx = stallCall++;
              if (idx < 2) {
                return {
                  stream: simulateReadableStream({
                    chunks: toolStepStream({
                      calls: [
                        {
                          id: `tc_stall_${idx}`,
                          name: 'recall_messages',
                          input: { query: 'A28 历史记录', limit: 4 },
                        },
                      ],
                    }) as never,
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: textOnlyStream('已根据已查询到的上下文收敛给出完整答复。') as never,
                }),
              };
            }
            if (phase === 'invalid_error') {
              return {
                stream: simulateReadableStream({
                  chunks: textOnlyStream('') as never,
                }),
              };
            }
            const idx = supersedeCall++;
            if (idx === 0) {
              return {
                stream: new ReadableStream({
                  async start(controller) {
                    controller.enqueue({ type: 'text-start', id: 't1' });
                    controller.enqueue({ type: 'text-delta', id: 't1', delta: '前半段输出……' });
                    firstTurnStarted();
                    await firstAbortGate;
                    controller.error(new DOMException('Aborted', 'AbortError'));
                  },
                }),
              };
            }
            return {
              stream: simulateReadableStream({
                chunks: textOnlyStream('已接管最新一条补充问题并给出最终答复。') as never,
              }),
            };
          },
        }),
    });

    const origStreamText = gateway.streamText.bind(gateway);
    vi.spyOn(gateway, 'streamText').mockImplementation((req) => {
      seenStreamReqs.push(req as unknown as Record<string, unknown>);
      return origStreamText(req);
    });

    const auth = new AuthAndPairingService(db);
    const wsHub = new RealtimeWsHub(db);
    const runStore = new RunStore(db);
    const approvalGate = new ApprovalGate(db);
    const attentionGate = new AttentionGate(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir: dir,
      projector,
    });

    // Seed a rich historical message (>700 chars) so rescue context verifies >600-char preservation.
    const richHistoryNote = `A28 历史记录：${'关键上下文证据与决策细节。'.repeat(65)}`;
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
       VALUES ('msg_a28_hist', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
    ).run(JSON.stringify({ text: richHistoryNote }), '2026-12-31T09:00:00.000Z');

    // 1. Read-only stall converges cleanly via tool-less openai_chat rescue (ZERO ghost tools, ZERO toolChoice:'none').
    const rescueOutcome = await router.handleUserTurn({
      threadId: 'thread_main',
      text: '帮我查一下 A28 历史记录并总结',
      clientMutationId: 'mut_a28_rescue',
    });
    expect(rescueOutcome.kind).toBe('direct_reply');
    const rescueReply = JSON.parse(rescueOutcome.replyMessage!.content_json) as { text: string };
    expect(rescueReply.text).toContain('已根据已查询到的上下文收敛给出完整答复');
    const rescueReq = seenStreamReqs.at(-1)!;
    expect(rescueReq['tools']).toBeUndefined();
    expect(rescueReq['toolChoice']).toBeUndefined();

    // 2. Unrecoverable empty response surfaces honest retryable ERR_TURN_RESPONSE_INVALID without fabricating prose.
    phase = 'invalid_error';
    const invalidErr = new AiloraError('ERR_TURN_RESPONSE_INVALID', 'empty model output');
    expect(invalidErr.retryable).toBe(true);
    expect(invalidErr.httpStatus).toBe(502);

    const emittedFrames: WsServerFrame[] = [];
    wsHub.addClient({
      readyState: 1,
      send: (raw) => {
        const parsed = WsServerFrameSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          emittedFrames.push(parsed.data);
        }
      },
    });

    const invalidOutcome = await router.handleUserTurn({
      threadId: 'thread_main',
      text: '触发一次空回复校验',
      clientMutationId: 'mut_a28_invalid',
    });
    expect(invalidOutcome.kind).toBe('turn_error');
    const errorFrame = emittedFrames.find((f) => f.kind === 'chat.error');
    expect(errorFrame).toBeTruthy();
    if (errorFrame && errorFrame.kind === 'chat.error') {
      expect(errorFrame.error.code).toBe('turn_response_invalid');
      expect(errorFrame.error.retryable).toBe(true);
    }

    // 3. Real HTTP server + live /ws: rapid second POST /messages supersedes without HTTP 500 + live ping/pong!
    phase = 'supersede';
    const { app, injectWebSocket } = createInteractionApp({
      db,
      auth,
      approvalGate,
      attentionGate,
      projector,
      runStore,
      steward,
      gateway,
      router,
      wsHub,
      dataDir: dir,
    });

    const inviteRes = await app.request('/api/pairing/invites', { method: 'POST', body: '{}' });
    const invite = (await inviteRes.json()) as { invite_id: string; one_time_secret: string };
    const redeemRes = await app.request('/api/pairing/redeem', {
      method: 'POST',
      body: JSON.stringify({
        invite_id: invite.invite_id,
        one_time_secret: invite.one_time_secret,
        platform: 'web',
      }),
    });
    const sessionCookie = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const ticketRes = await app.request('/api/ws-ticket', {
      method: 'POST',
      headers: {
        cookie: sessionCookie,
        host: 'localhost',
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    let port = 0;
    const httpServer = await new Promise<ReturnType<typeof serve>>((resolveReady) => {
      const srv = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
        port = info.port;
        resolveReady(srv);
      });
      injectWebSocket(srv);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        }),
    );

    const { WebSocket } = await import('ws');
    const wsFrames: WsServerFrame[] = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?since_seq=0&ticket=${encodeURIComponent(ticket)}`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });
    ws.on('message', (raw) => {
      wsFrames.push(WsServerFrameSchema.parse(JSON.parse(String(raw))));
    });

    // Live ping/pong check.
    const pingTs = 1700009988;
    expect(WsClientFrameSchema.parse({ type: 'ping', ts: pingTs })).toEqual({
      type: 'ping',
      ts: pingTs,
    });
    ws.send(JSON.stringify({ type: 'ping', ts: pingTs }));

    // Rapid concurrent POST /api/threads/thread_main/messages while turn 1 is streaming.
    const post1Promise = fetch(`http://127.0.0.1:${port}/api/threads/thread_main/messages`, {
      method: 'POST',
      headers: {
        cookie: sessionCookie,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '第一条并发消息', client_mutation_id: 'mut_http_1' }),
    });
    await firstTurnStartedPromise;

    const post2Promise = fetch(`http://127.0.0.1:${port}/api/threads/thread_main/messages`, {
      method: 'POST',
      headers: {
        cookie: sessionCookie,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '第二条追问打断', client_mutation_id: 'mut_http_2' }),
    });
    // Allow second POST to trigger abort on first turn, then release first turn stream error.
    await new Promise((r) => setTimeout(r, 80));
    releaseFirstAbort();

    const [res1, res2] = await Promise.all([post1Promise, post2Promise]);
    expect(res1.status).toBe(201);
    expect(res2.status).toBe(201);
    const body1 = (await res1.json()) as { superseded?: boolean };
    const body2 = (await res2.json()) as { superseded?: boolean };
    expect(body1.superseded).toBe(true);
    expect(body2.superseded).toBeUndefined();

    // Give WS a brief tick to deliver frames.
    await new Promise((r) => setTimeout(r, 120));
    const pongFrame = wsFrames.find((f) => f.kind === 'pong' && f.ts === pingTs);
    expect(pongFrame).toBeTruthy();
    const supersededFrame = wsFrames.find(
      (f): f is Extract<WsServerFrame, { kind: 'chat.delta' }> =>
        f.kind === 'chat.delta' && f.done === true && f.reason === 'superseded',
    );
    expect(supersededFrame).toBeTruthy();

    // Both user messages remain persisted (zero optimistic bubble deletion).
    const persistedUsers = db
      .prepare(
        "SELECT client_mutation_id FROM messages WHERE client_mutation_id IN ('mut_http_1', 'mut_http_2')",
      )
      .all() as Array<{ client_mutation_id: string }>;
    expect(persistedUsers).toHaveLength(2);
  });
});
