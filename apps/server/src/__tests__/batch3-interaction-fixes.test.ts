import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  ActionReceiptLedger,
  MainTurnRouter,
  RealtimeWsHub,
  sanitizeToolExecutionError,
  wrapToolsWithActionReceipts,
} from '../interaction/index.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway, type ModelRouteCandidate } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ailora-batch3-int-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort temp cleanup errors on Windows.
    }
  }
});

type StreamChunk = Record<string, unknown>;

function makeUsage(input = 30, output = 12) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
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
  readonly text?: string;
  readonly calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly input: Record<string, unknown>;
  }[];
}): StreamChunk[] {
  return [
    ...(params.text
      ? [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: params.text },
          { type: 'text-end', id: 't1' },
        ]
      : []),
    ...params.calls.map((c) => ({
      type: 'tool-call',
      toolCallId: c.id,
      toolName: c.name,
      input: JSON.stringify(c.input),
    })),
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: makeUsage(40, 16),
    },
  ];
}

function createRouterHarness(options: {
  readonly streams: readonly StreamChunk[][];
  readonly route?: Partial<ModelRouteCandidate>;
}) {
  const dir = makeTempDir();
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('batch3-interaction-master-key-32-ok');

  const route: ModelRouteCandidate = {
    provider: options.route?.provider ?? 'openai',
    ...(options.route?.apiProtocol ? { apiProtocol: options.route.apiProtocol } : {}),
    modelId: options.route?.modelId ?? 'gpt-4o-mini',
    credentialHandle: options.route?.credentialHandle ?? 'cred://openai',
    ...(options.route?.reasoningEffort !== undefined
      ? { reasoningEffort: options.route.reasoningEffort }
      : {}),
    ...(options.route?.reasoningLevels !== undefined
      ? { reasoningLevels: options.route.reasoningLevels }
      : {}),
    inputCostPer1M: 0,
    outputCostPer1M: 0,
  };

  let callIdx = 0;
  const seenCallOptions: Array<Record<string, unknown>> = [];

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [route],
      fast_cheap: [route],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: makeUsage(1, 1),
          warnings: [],
        }),
        doStream: async (callOptions) => {
          seenCallOptions.push(callOptions as unknown as Record<string, unknown>);
          const idx = callIdx;
          callIdx += 1;
          const chunks = options.streams[idx] ?? textOnlyStream('');
          return {
            stream: simulateReadableStream({ chunks: chunks as never }),
          };
        },
      }),
  });

  const runStore = new RunStore(db);
  const wsHub = new RealtimeWsHub(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
  router.setRuntimeContext({ dataDir: dir, projector });

  const deltas: string[] = [];
  wsHub.addClient({
    readyState: 1,
    send: (raw) => {
      try {
        const frame = JSON.parse(raw) as { kind?: string; text?: string };
        if (frame.kind === 'chat.delta' && typeof frame.text === 'string') {
          deltas.push(frame.text);
        }
      } catch {
        // ignore
      }
    },
  });

  return {
    dir,
    db,
    runStore,
    router,
    deltas,
    seenCallOptions,
    llmCalls: () => callIdx,
    cleanup() {
      vault.lock();
      db.close();
    },
  };
}

describe('Batch-3 3A (ADR-0123): spawn_subagent, send_message & manage_subagents resume/lifecycle controls', () => {
  it('resumes failed and paused subagents while preserving workspace files and rejecting cancelled or legacy verifier runs', async () => {
    const dir = makeTempDir();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const runStore = new RunStore(db);

      const tools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_retry_test',
        sourceText: '继续完成之前的任务',
        dataDir: dir,
        flushEvents: () => undefined,
      });
      const spawnTool = tools['spawn_subagent'] as unknown as {
        execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const sendMsgTool = tools['send_message'] as unknown as {
        execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const manageTool = tools['manage_subagents'] as unknown as {
        execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };

      // 1. Spawn a worker subagent and persist workspace draft in its workspace_cwd
      const failedSpawn = await spawnTool.execute({
        name: 'analytics-worker',
        goal: 'Generate analytics report',
        template: 'worker',
        context_mode: 'fresh',
        isolation: 'shared',
      });
      expect(failedSpawn['ok']).toBe(true);
      const failedRunId = String(failedSpawn['run_id']);
      const failedCwd = String(failedSpawn['workspace_cwd']);
      const failedWsDir = join(dir, 'workspace', failedCwd);
      mkdirSync(failedWsDir, { recursive: true });
      writeFileSync(join(failedWsDir, 'draft.csv'), 'col1,col2\n1,2\n', 'utf8');
      db.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(failedRunId);

      // Sending an instruction to a failed subagent resumes it cleanly & preserves workspace files
      const resumeViaMsg = await sendMsgTool.execute({
        to: failedRunId,
        kind: 'instruction',
        content: '继续完成 analytics report',
      });
      expect(resumeViaMsg['ok']).toBe(true);
      expect(resumeViaMsg['resumed']).toBe(true);
      expect(runStore.requireRun(failedRunId).status).toBe('running');
      expect(existsSync(join(failedWsDir, 'draft.csv'))).toBe(true);
      expect(readFileSync(join(failedWsDir, 'draft.csv'), 'utf8')).toBe('col1,col2\n1,2\n');

      // 2. Paused subagent can be resumed via manage_subagents({ action: 'resume', instruction })
      const pausedSpawn = await spawnTool.execute({
        name: 'chart-worker',
        goal: 'Build chart page',
        template: 'worker',
        context_mode: 'fresh',
        isolation: 'shared',
      });
      const pausedRunId = String(pausedSpawn['run_id']);
      db.prepare("UPDATE runs SET status = 'paused' WHERE id = ?").run(pausedRunId);
      const resumeViaManage = await manageTool.execute({
        action: 'resume',
        run_id: pausedRunId,
        instruction: '重试构建图表页',
      });
      expect(resumeViaManage['ok']).toBe(true);
      expect(resumeViaManage['status']).toBe('running');

      // 3. Explicitly cancelled subagent MUST fail closed with ERR_CONFLICT on resume
      const cancelledSpawn = await spawnTool.execute({
        name: 'stopped-worker',
        goal: 'Stopped summary',
        template: 'worker',
        context_mode: 'fresh',
        isolation: 'shared',
      });
      const cancelledRunId = String(cancelledSpawn['run_id']);
      const stopRes = await manageTool.execute({
        action: 'stop',
        run_id: cancelledRunId,
      });
      expect(stopRes['ok']).toBe(true);
      const resumeCancelled = await manageTool.execute({
        action: 'resume',
        run_id: cancelledRunId,
      });
      expect(resumeCancelled['ok']).toBe(false);
      expect(resumeCancelled['error_code']).toBe('ERR_CONFLICT');

      // 4. Inspect returns thread-scoped subagent summary & recent persistent agent_messages
      const inspectRes = await manageTool.execute({
        action: 'inspect',
        run_id: failedRunId,
      });
      expect(inspectRes['ok']).toBe(true);
      const recentMsgs = inspectRes['recent_messages'] as Array<{ content: string }>;
      expect(recentMsgs.some((m) => m.content.includes('继续完成 analytics report'))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('Batch-3 3D Target 3: sanitized, bounded real error messages in ActionReceipt wrapper', () => {
  it('sanitizes secrets, credentials, and Windows/POSIX host paths while preserving concise actionable causes', () => {
    expect(sanitizeToolExecutionError(new Error('SQLITE_BUSY: database is locked'))).toBe(
      'SQLITE_BUSY: database is locked',
    );

    const secretErr = new Error(
      'Upstream cred://openai failed with key sk-proj-secret1234567890abcd and https://admin:topsecret@db.internal/app and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sigkey',
    );
    const cleanedSecret = sanitizeToolExecutionError(secretErr, 300);
    expect(cleanedSecret).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleanedSecret).not.toContain('sk-proj-secret1234567890abcd');
    expect(cleanedSecret).not.toContain('admin:topsecret');
    expect(cleanedSecret).toContain('[REDACTED]');
    expect(cleanedSecret).toContain('cred://openai');

    const winProgramPath = ['C:', 'Program Files', 'Ailora', 'vault.enc'].join('\\');
    const winDataRoot = ['D:', 'Ailora'].join('\\');
    const winDbPath = [winDataRoot, 'data', 'ailora.db'].join('\\');
    const macHomeRoot = ['', 'Users', 'alice'].join('/');
    const macKeyPath = [macHomeRoot, '.ssh', 'id_rsa'].join('/');
    const varStatePath = ['', 'var', 'lib', 'ailora', 'state.json'].join('/');
    const linuxHomeRoot = ['', 'home', 'ubuntu'].join('/');
    const linuxEnvPath = [linuxHomeRoot, '.env'].join('/');
    const pathErr = new Error(
      `ENOENT: open '${winProgramPath}' or ${winDbPath} or ${macKeyPath} or ${varStatePath} or ${linuxEnvPath} while fetching https://example.com/users/42\n    at readFileSync (node:fs:12:3)`,
    );
    const cleanedPath = sanitizeToolExecutionError(pathErr, 300);
    expect(cleanedPath).toContain('ENOENT');
    expect(cleanedPath).toContain('[path]');
    expect(cleanedPath).not.toContain('Program Files');
    expect(cleanedPath).not.toContain(winDataRoot);
    expect(cleanedPath).not.toContain(macHomeRoot);
    expect(cleanedPath).not.toContain('/var/lib/ailora');
    expect(cleanedPath).not.toContain(linuxHomeRoot);
    expect(cleanedPath).not.toContain('readFileSync');
    expect(cleanedPath).toContain('https://example.com/users/42');

    const longErr = new Error(`Validation failed: ${'x'.repeat(500)}`);
    const truncated = sanitizeToolExecutionError(longErr);
    expect(truncated.length).toBeLessThanOrEqual(200);
    expect(truncated.endsWith('…')).toBe(true);

    expect(sanitizeToolExecutionError(new Error(''))).toBe('tool_execution_failed');
    expect(sanitizeToolExecutionError(null)).toBe('tool_execution_failed');
  });

  it('surfaces sanitized real error reason through wrapToolsWithActionReceipts instead of generic tool_execution_failed', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const ledger = new ActionReceiptLedger({
        db,
        turnId: 'turn_sanitize',
        threadId: 'thread_main',
      });
      const winDataRoot = ['D:', 'Ailora'].join('\\');
      const winMemoryPath = [winDataRoot, 'data', 'memory.md'].join('\\');
      const wrapped = wrapToolsWithActionReceipts(
        {
          memory: {
            execute: async () => {
              throw new Error(
                `EACCES: permission denied opening ${winMemoryPath} with api_key=sk-live-secret9876543210`,
              );
            },
          },
        } as never,
        ledger,
      );
      const tool = wrapped['memory'] as unknown as {
        execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
      };
      const result = await tool.execute({ action: 'tidy' }, { toolCallId: 'tc_err_1' });
      expect(result['ok']).toBe(false);
      expect(result['error_code']).toBe('ERR_TOOL_EXECUTION');
      expect(result['retryable']).toBe(true);
      const errMsg = String(result['error']);
      expect(errMsg).not.toBe('tool_execution_failed');
      expect(errMsg).toContain('EACCES');
      expect(errMsg).toContain('[path]');
      expect(errMsg).toContain('[REDACTED]');
      expect(errMsg).not.toContain(winDataRoot);
      expect(errMsg).not.toContain('sk-live-secret9876543210');
      expect(errMsg.length).toBeLessThanOrEqual(200);
      expect((result['action_receipt'] as Record<string, unknown>)['status']).toBe('failed');
    } finally {
      db.close();
    }
  });
});

describe('Batch-3 3D Target 4 (amended by ADR-0122): clean tool-less rescue on non-Anthropic routes & Anthropic thinking compatibility', () => {
  it('omits ghost tools and toolChoice on non-Anthropic (openai_chat) rescue routes per ADR-0122 Deletion Ledger #5', async () => {
    const h = createRouterHarness({
      route: { provider: 'openai', modelId: 'gpt-4o-mini' },
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_pref_1',
              name: 'memory',
              input: { action: 'set_preference', key: '提醒时间', value: '晚上九点后' },
            },
          ],
        }),
        textOnlyStream(''),
        textOnlyStream('好，以后晚上九点后再提醒你。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后晚上九点后再提醒我。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(3);

      const primaryCall = h.seenCallOptions[0]!;
      const rescueCall = h.seenCallOptions[2]!;
      const primaryToolNames = (
        (primaryCall['tools'] as Array<{ name: string }> | undefined) ?? []
      ).map((t) => t.name);
      const rescueToolNames = (
        (rescueCall['tools'] as Array<{ name: string }> | undefined) ?? []
      ).map((t) => t.name);
      expect(primaryToolNames.length).toBeGreaterThan(0);
      expect(rescueToolNames).toEqual([]);
      expect(rescueCall['toolChoice']).not.toEqual({ type: 'none' });
    } finally {
      h.cleanup();
    }
  });

  it('preserves tool prefix without conflicting toolChoice when Anthropic thinking mode is active and never executes tools on rescue', async () => {
    const h = createRouterHarness({
      route: {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5-20250929',
        credentialHandle: 'cred://anthropic',
        reasoningEffort: 'high',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      },
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_pref_anth_1',
              name: 'memory',
              input: { action: 'set_preference', key: '称呼', value: '叫我小陈' },
            },
          ],
        }),
        textOnlyStream(''),
        textOnlyStream('好的，以后就叫你小陈。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '以后叫我小陈。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(3);

      const primaryCall = h.seenCallOptions[0]!;
      const rescueCall = h.seenCallOptions[2]!;
      const primaryToolNames = (
        (primaryCall['tools'] as Array<{ name: string }> | undefined) ?? []
      ).map((t) => t.name);
      const rescueToolNames = (
        (rescueCall['tools'] as Array<{ name: string }> | undefined) ?? []
      ).map((t) => t.name);
      expect(rescueToolNames).toEqual(primaryToolNames);
      // Must NOT send conflicting toolChoice ('none'/'required') when Anthropic thinking is active;
      // AI SDK defaults omitted toolChoice to { type: 'auto' } alongside tools.
      expect(rescueCall['toolChoice']).toEqual({ type: 'auto' });
    } finally {
      h.cleanup();
    }
  });

  it('uses toolChoice=none on Anthropic rescue calls when thinking is explicitly disabled', async () => {
    const h = createRouterHarness({
      route: {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5-20250929',
        credentialHandle: 'cred://anthropic',
        reasoningEffort: 'off',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      },
      streams: [textOnlyStream(''), textOnlyStream('好的，明白了。')],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '你好',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      expect(h.seenCallOptions[1]!['toolChoice']).toEqual({ type: 'none' });
    } finally {
      h.cleanup();
    }
  });

  it('keeps rescue tools non-executable even if an Anthropic thinking model attempts a tool call during rescue', async () => {
    const h = createRouterHarness({
      route: {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-opus-4-6',
        credentialHandle: 'cred://anthropic',
        reasoningEffort: 'default',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      },
      streams: [
        textOnlyStream(''),
        toolStepStream({
          calls: [
            {
              id: 'tc_rescue_attempt',
              name: 'memory',
              input: { action: 'set_preference', key: 'should_not_run', value: 'never' },
            },
          ],
        }),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '你好',
      });
      expect(h.llmCalls()).toBe(2);
      expect(h.seenCallOptions[1]!['toolChoice']).toEqual({ type: 'auto' });
      // Zero tool execution occurred on the rescue call
      const receiptCount = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM action_receipts').get() as { cnt: number }
      ).cnt;
      expect(receiptCount).toBe(0);
      expect(outcome.kind).toBe('turn_error');
      expect(outcome.error?.code).toBe('turn_response_invalid');
    } finally {
      h.cleanup();
    }
  });
});

describe('Batch-3 3E Target 1 (ADR-0123): unified AgentLoop multi-step spawn_subagent execution without DELEGATION_ONLY_STOP_TOOLS', () => {
  it('completes Step 1 cleanly after spawning a subagent with pre-tool prose and stitches text with \\n\\n', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，我马上去帮你做这个计时器。',
          calls: [
            {
              id: 'tc_del_1',
              name: 'spawn_subagent',
              input: {
                goal: '做一个极简番茄钟微应用，支持 25 分钟倒计时开始、暂停和重置',
                template: 'worker',
              },
            },
          ],
        }),
        textOnlyStream('已经安排子代理开始制作了。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我做一个番茄钟应用',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      const expected = '好的，我马上去帮你做这个计时器。\n\n已经安排子代理开始制作了。';
      expect(h.deltas.join('')).toBe(expected);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe(expected);
      const runs = h.db.prepare('SELECT id, status FROM runs').all() as Array<{
        id: string;
        status: string;
      }>;
      expect(runs).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('spawns multiple parallel subagents in a single step and returns control cleanly', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，这两个应用我同时安排台下制作。',
          calls: [
            {
              id: 'tc_del_proj_1',
              name: 'spawn_subagent',
              input: { name: 'timer', goal: '做一个番茄钟微应用', template: 'worker' },
            },
            {
              id: 'tc_del_proj_2',
              name: 'spawn_subagent',
              input: { name: 'todo', goal: '做一个待办清单微应用', template: 'worker' },
            },
          ],
        }),
        textOnlyStream('两个子代理都已经启动。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我同时做番茄钟和待办清单',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      expect(h.deltas.join('')).toContain('好的，这两个应用我同时安排台下制作。');
      const runs = h.db.prepare('SELECT id FROM runs').all();
      expect(runs).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 1 normally when NO text was streamed before spawn_subagent', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_del_silent',
              name: 'spawn_subagent',
              input: {
                goal: '做一个待办清单微应用，支持添加和勾选任务',
                template: 'worker',
              },
            },
          ],
        }),
        textOnlyStream('已经安排台下开始做了，完成后会直接发给你。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我做一个待办清单',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe('已经安排台下开始做了，完成后会直接发给你。');
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 1 when a read-only recall tool runs in the same batch as spawn_subagent', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好，我顺便帮你查一下历史记录并交办任务。',
          calls: [
            {
              id: 'tc_read_mix',
              name: 'recall',
              input: { scope: 'messages', query: '番茄钟' },
            },
            {
              id: 'tc_del_mix',
              name: 'spawn_subagent',
              input: {
                goal: '做一个番茄钟微应用，支持 25 分钟倒计时',
                template: 'worker',
              },
            },
          ],
        }),
        textOnlyStream('历史里没找到旧版本，已经让台下从头帮你做新的了。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '查下之前有没有做过番茄钟，顺便做个新的',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toContain('好，我顺便帮你查一下历史记录并交办任务。');
      expect(persisted.text).toContain('历史里没找到旧版本，已经让台下从头帮你做新的了。');
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 1 when spawn_subagent returns ok: false even if confirmation text was streamed', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，马上帮你安排这个自定义代理。',
          calls: [
            {
              id: 'tc_del_fail',
              name: 'spawn_subagent',
              input: {
                goal: '运行不存在的模板',
                template: 'nonexistent-agent',
              },
            },
          ],
        }),
        textOnlyStream('抱歉，没找到那个自定义代理模板，需要我改用通用子代理吗？'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '用 nonexistent-agent 模板跑一下',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toContain('抱歉，没找到那个自定义代理模板，需要我改用通用子代理吗？');
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 2 when Step 0 streamed text for recall and Step 1 called spawn_subagent silently', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '我先查一下你之前的记录。',
          calls: [
            {
              id: 'tc_step0_read',
              name: 'recall',
              input: { scope: 'messages', query: '预算' },
            },
          ],
        }),
        toolStepStream({
          calls: [
            {
              id: 'tc_step1_del',
              name: 'spawn_subagent',
              input: {
                goal: '生成月度预算表，包含分类汇总',
                template: 'worker',
              },
            },
          ],
        }),
        textOnlyStream('查到了，已经交给台下帮你生成月度预算表了。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '查下之前说的预算，然后帮我做成表格',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(3);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toContain('查到了，已经交给台下帮你生成月度预算表了。');
    } finally {
      h.cleanup();
    }
  });
});
