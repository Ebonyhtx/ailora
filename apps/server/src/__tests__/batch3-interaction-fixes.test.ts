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

describe('Batch-3 3A: delegate_worker(retry_of_run_id) & steer_worker(redo) for blocked runs', () => {
  it('retries blocked-failed runs and historical blocked-completed runs with ADR-0088 workspace inheritance while rejecting genuinely completed runs', async () => {
    const dir = makeTempDir();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const runStore = new RunStore(db);
      const nowIso = new Date().toISOString();

      const tools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_retry_test',
        sourceText: '继续完成之前的任务',
        dataDir: dir,
        flushEvents: () => undefined,
      });
      const delegateTool = tools['delegate_worker'] as unknown as {
        execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const steerTool = tools['steer_worker'] as unknown as {
        execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };

      // 1. New 3A blocked run: status='failed', paused_reason='billing_quota', acceptance_status='failed'
      const blockedFailedSpawn = await delegateTool.execute({
        goal: 'Generate analytics report',
        acceptance_criteria: ['CSV output exists'],
      });
      const blockedFailedId = String(blockedFailedSpawn['run_id']);
      db.prepare(
        "UPDATE runs SET status = 'failed', acceptance_status = 'failed' WHERE id = ?",
      ).run(blockedFailedId);
      db.prepare(
        `INSERT INTO task_acceptance_state (root_run_id, paused_reason, last_failure_class, updated_at)
         VALUES (?, 'billing_quota', 'billing_quota', ?)`,
      ).run(blockedFailedId, nowIso);
      const blockedWsDir = join(dir, 'tasks', blockedFailedId);
      mkdirSync(blockedWsDir, { recursive: true });
      writeFileSync(join(blockedWsDir, 'draft.csv'), 'col1,col2\n1,2\n', 'utf8');

      // 2. Historical pre-3A blocked run: status='completed' with paused_reason='env_unavailable'
      const legacyBlockedSpawn = await delegateTool.execute({
        goal: 'Build chart page',
        acceptance_criteria: ['HTML renders'],
      });
      const legacyBlockedId = String(legacyBlockedSpawn['run_id']);
      db.prepare(
        "UPDATE runs SET status = 'completed', acceptance_status = 'env_unavailable' WHERE id = ?",
      ).run(legacyBlockedId);
      db.prepare(
        `INSERT INTO task_acceptance_state (root_run_id, paused_reason, last_failure_class, updated_at)
         VALUES (?, 'env_unavailable', 'env_unavailable', ?)`,
      ).run(legacyBlockedId, nowIso);
      const legacyWsDir = join(dir, 'tasks', legacyBlockedId);
      mkdirSync(legacyWsDir, { recursive: true });
      writeFileSync(join(legacyWsDir, 'index.html'), '<h1>partial</h1>', 'utf8');

      // 3. Genuinely completed run: status='completed', acceptance_status='passed'
      const genuinelyCompletedSpawn = await delegateTool.execute({
        goal: 'Finished summary',
      });
      const genuinelyCompletedId = String(genuinelyCompletedSpawn['run_id']);
      db.prepare(
        "UPDATE runs SET status = 'completed', acceptance_status = 'passed' WHERE id = ?",
      ).run(genuinelyCompletedId);

      // Retry new blocked-failed run -> succeeds and inherits workspace files
      const retryFailedRes = await delegateTool.execute({
        goal: '继续完成 analytics report',
        retry_of_run_id: blockedFailedId,
      });
      expect(retryFailedRes['ok']).toBe(true);
      expect(retryFailedRes['retry_of_run_id']).toBe(blockedFailedId);
      expect(retryFailedRes['workspace_seeded']).toBe(true);
      const newRunId1 = String(retryFailedRes['run_id']);
      expect(existsSync(join(dir, 'tasks', newRunId1, 'draft.csv'))).toBe(true);
      expect(readFileSync(join(dir, 'tasks', newRunId1, 'draft.csv'), 'utf8')).toBe(
        'col1,col2\n1,2\n',
      );

      // Retry historical blocked-completed run -> succeeds without ERR_CONFLICT and seeds workspace
      const retryLegacyRes = await delegateTool.execute({
        goal: '重试构建图表页',
        retry_of_run_id: legacyBlockedId,
      });
      expect(retryLegacyRes['ok']).toBe(true);
      expect(retryLegacyRes['retry_of_run_id']).toBe(legacyBlockedId);
      expect(retryLegacyRes['workspace_seeded']).toBe(true);
      const newRunId2 = String(retryLegacyRes['run_id']);
      expect(readFileSync(join(dir, 'tasks', newRunId2, 'index.html'), 'utf8')).toBe(
        '<h1>partial</h1>',
      );

      // Genuinely completed run -> MUST still fail closed with ERR_CONFLICT
      const retryDoneRes = await delegateTool.execute({
        goal: '重试已完成任务',
        retry_of_run_id: genuinelyCompletedId,
      });
      expect(retryDoneRes['ok']).toBe(false);
      expect(retryDoneRes['error_code']).toBe('ERR_CONFLICT');

      // steer_worker({ action: 'redo' }) auto-discovers an un-redone blocked-failed run
      const blockedFailed2Spawn = await delegateTool.execute({
        goal: 'Second blocked task',
      });
      const blockedFailed2Id = String(blockedFailed2Spawn['run_id']);
      db.prepare(
        "UPDATE runs SET status = 'failed', acceptance_status = 'env_unavailable' WHERE id = ?",
      ).run(blockedFailed2Id);
      // Mark earlier spawned queued runs cancelled so steer_worker auto-discovers blockedFailed2
      db.prepare("UPDATE runs SET status = 'cancelled' WHERE id IN (?, ?)").run(
        newRunId1,
        newRunId2,
      );
      const redoRes = await steerTool.execute({ action: 'redo' });
      expect(redoRes['ok']).toBe(true);
      expect(redoRes['source_run_id']).toBe(blockedFailed2Id);
      expect(redoRes['mode']).toBe('redo');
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
          tidy_memory: {
            execute: async () => {
              throw new Error(
                `EACCES: permission denied opening ${winMemoryPath} with api_key=sk-live-secret9876543210`,
              );
            },
          },
        } as never,
        ledger,
      );
      const tool = wrapped['tidy_memory'] as unknown as {
        execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
      };
      const result = await tool.execute({}, { toolCallId: 'tc_err_1' });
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
              name: 'update_preference',
              input: { key: '提醒时间', value: '晚上九点后' },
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
              name: 'update_preference',
              input: { key: '称呼', value: '叫我小陈' },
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
              name: 'update_preference',
              input: { key: 'should_not_run', value: 'never' },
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

describe('Batch-3 3E Target 1: stopWhen eliminates redundant 2nd round-trip after confirmed delegation', () => {
  it('stops immediately after Step 0 when confirmation prose was already streamed before delegate_worker', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，我马上去帮你做这个计时器。',
          calls: [
            {
              id: 'tc_del_1',
              name: 'delegate_worker',
              input: {
                goal: '做一个极简番茄钟微应用',
                acceptance_criteria: ['支持 25 分钟倒计时开始、暂停和重置'],
              },
            },
          ],
        }),
        textOnlyStream('这段不应该被调用的第二轮回复'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我做一个番茄钟应用',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(1);
      expect(h.deltas.join('')).toBe('好的，我马上去帮你做这个计时器。');
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toBe('好的，我马上去帮你做这个计时器。');
      const runs = h.db.prepare('SELECT id, status FROM runs').all() as Array<{
        id: string;
        status: string;
      }>;
      expect(runs).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('stops immediately after Step 0 for project_apps[] delegation when confirmation prose was already streamed', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，这两个应用我同时安排台下制作。',
          calls: [
            {
              id: 'tc_del_proj',
              name: 'delegate_worker',
              input: {
                goal: '制作计时器和待办两个微应用',
                project_apps: [
                  { key: 'timer', title: '番茄钟', goal: '做一个番茄钟微应用' },
                  { key: 'todo', title: '待办清单', goal: '做一个待办清单微应用' },
                ],
              },
            },
          ],
        }),
        textOnlyStream('不应该触发第二轮'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我同时做番茄钟和待办清单',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(1);
      expect(h.deltas.join('')).toBe('好的，这两个应用我同时安排台下制作。');
      const runs = h.db.prepare('SELECT id FROM runs').all();
      expect(runs).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 1 normally when NO text was streamed before delegate_worker', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_del_silent',
              name: 'delegate_worker',
              input: {
                goal: '做一个待办清单微应用',
                acceptance_criteria: ['支持添加和勾选任务'],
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

  it('continues to Step 1 when a read-only query tool runs in the same batch as delegate_worker', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好，我顺便帮你查一下历史记录并交办任务。',
          calls: [
            {
              id: 'tc_read_mix',
              name: 'recall_messages',
              input: { query: '番茄钟' },
            },
            {
              id: 'tc_del_mix',
              name: 'delegate_worker',
              input: {
                goal: '做一个番茄钟微应用',
                acceptance_criteria: ['支持 25 分钟倒计时'],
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

  it('continues to Step 1 when delegate_worker returns ok: false even if confirmation text was streamed', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '好的，马上帮你重试那个任务。',
          calls: [
            {
              id: 'tc_del_fail',
              name: 'delegate_worker',
              input: {
                goal: '重试失败的任务',
                retry_of_run_id: 'run_does_not_exist',
              },
            },
          ],
        }),
        textOnlyStream('抱歉，没找到那个历史任务，需要我重新建一个吗？'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我重试 run_does_not_exist',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(2);
      const persisted = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(persisted.text).toContain('抱歉，没找到那个历史任务，需要我重新建一个吗？');
    } finally {
      h.cleanup();
    }
  });

  it('continues to Step 2 when Step 0 streamed text for a read tool and Step 1 called delegate_worker silently', async () => {
    const h = createRouterHarness({
      streams: [
        toolStepStream({
          text: '我先查一下你之前的记录。',
          calls: [
            {
              id: 'tc_step0_read',
              name: 'recall_messages',
              input: { query: '预算' },
            },
          ],
        }),
        toolStepStream({
          calls: [
            {
              id: 'tc_step1_del',
              name: 'delegate_worker',
              input: {
                goal: '生成月度预算表',
                acceptance_criteria: ['包含分类汇总'],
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
