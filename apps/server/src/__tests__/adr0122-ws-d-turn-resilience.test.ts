import { serve } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiloraError,
  WsClientFrameSchema,
  WsServerFrameSchema,
  type WsServerFrame,
} from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  createInteractionApp,
  MainTurnRouter,
  RealtimeWsHub,
} from '../interaction/index.js';
import { ModelGateway, type ModelRouteCandidate } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ailora-adr0122-ws-d-'): string {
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
      // Ignore best-effort Windows temp cleanup errors.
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

function createTurnHarness(options: {
  readonly streams?: readonly StreamChunk[][];
  readonly doStreamImpl?: (
    callIndex: number,
    callOptions: Record<string, unknown>,
  ) => Promise<{ stream: ReadableStream<unknown> }>;
  readonly route?: Partial<ModelRouteCandidate>;
}) {
  const dir = makeTempDir();
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('adr0122-ws-d-turn-resilience-key-32');

  const route: ModelRouteCandidate = {
    provider: options.route?.provider ?? 'openai_compatible',
    apiProtocol: options.route?.apiProtocol ?? 'openai_chat',
    modelId: options.route?.modelId ?? 'deepseek-chat',
    credentialHandle: options.route?.credentialHandle ?? 'cred://deepseek',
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
          const rec = callOptions as unknown as Record<string, unknown>;
          seenCallOptions.push(rec);
          const idx = callIdx;
          callIdx += 1;
          if (options.doStreamImpl) {
            return (await options.doStreamImpl(idx, rec)) as never;
          }
          const chunks = options.streams?.[idx] ?? textOnlyStream('');
          return {
            stream: simulateReadableStream({ chunks: chunks as never }),
          };
        },
      }),
  });

  const seenStreamReqs: Array<Record<string, unknown>> = [];
  const origStreamText = gateway.streamText.bind(gateway);
  vi.spyOn(gateway, 'streamText').mockImplementation((req) => {
    seenStreamReqs.push(req as unknown as Record<string, unknown>);
    return origStreamText(req);
  });

  const runStore = new RunStore(db);
  const wsHub = new RealtimeWsHub(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
  router.setRuntimeContext({ dataDir: dir, projector });

  const frames: WsServerFrame[] = [];
  wsHub.addClient({
    readyState: 1,
    send: (raw) => {
      const parsed = WsServerFrameSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        frames.push(parsed.data);
      }
    },
  });

  return {
    dir,
    db,
    vault,
    gateway,
    runStore,
    wsHub,
    steward,
    projector,
    router,
    frames,
    seenCallOptions,
    seenStreamReqs,
    llmCalls: () => callIdx,
    cleanup() {
      db.close();
    },
  };
}

describe('ADR-0122 Workstream D: main-turn convergence, clean tool-less rescue & non-aborting concurrency (ADR-0123)', () => {
  it('detects repeated identical tool call loops via repeat-call fuse and converges via clean tool-less rescue', async () => {
    const h = createTurnHarness({
      streams: [
        // Steps 0..3: 4 identical consecutive recall calls trigger AgentLoop ERR_FUSE_REPEAT_CALL (far below maxSteps=16).
        toolStepStream({
          calls: [{ id: 'tc_r1', name: 'recall', input: { scope: 'messages', query: 'q3 plan' } }],
        }),
        toolStepStream({
          calls: [{ id: 'tc_r2', name: 'recall', input: { scope: 'messages', query: 'q3 plan' } }],
        }),
        toolStepStream({
          calls: [{ id: 'tc_r3', name: 'recall', input: { scope: 'messages', query: 'q3 plan' } }],
        }),
        toolStepStream({
          calls: [{ id: 'tc_r4', name: 'recall', input: { scope: 'messages', query: 'q3 plan' } }],
        }),
        // Step 4: clean tool-less rescue synthesis (must happen right after repeat fuse triggers)
        textOnlyStream('我已经查过记录，目前没有关于 Q3 Plan 的旧对话记录。'),
        // Extra streams that must NEVER be consumed
        toolStepStream({
          calls: [{ id: 'tc_r5', name: 'recall', input: { scope: 'messages', query: 'q3 plan' } }],
        }),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我翻一下之前关于 Q3 Plan 的聊天记录。',
      });
      expect(outcome.kind).toBe('direct_reply');
      // 4 primary tool steps (repeatCallLimit=4) + 1 clean tool-less rescue = 5 calls total (well below maxSteps=16).
      expect(h.llmCalls()).toBe(5);
      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toContain('Q3 Plan');

      const rescueReq = h.seenStreamReqs[4]!;
      expect(rescueReq['tools']).toBeUndefined();
      expect(rescueReq['toolChoice']).toBeUndefined();
      const rescueCall = h.seenCallOptions[4]!;
      expect((rescueCall['tools'] as unknown[] | undefined) ?? []).toHaveLength(0);
      expect(rescueCall['toolChoice']).not.toEqual({ type: 'none' });
      const rescuePromptStr = JSON.stringify(rescueCall['prompt']);
      expect(rescuePromptStr).toContain('recall');
      expect(rescuePromptStr).toContain('Tool loop stopped to prevent repeated identical calls');
    } finally {
      h.cleanup();
    }
  });

  it('recovers via clean tool-less rescue when recall returns empty results and model yields empty text', async () => {
    const h = createTurnHarness({
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_z1',
              name: 'recall',
              input: { scope: 'messages', query: 'alpha_nonexistent' },
            },
          ],
        }),
        textOnlyStream(''),
        textOnlyStream('没有查到相关历史记录。'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我找找我上次提到的冷门术语。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(3);
      const rescueReq = h.seenStreamReqs[2]!;
      expect(rescueReq['tools']).toBeUndefined();
      expect(rescueReq['toolChoice']).toBeUndefined();
      const rescueCall = h.seenCallOptions[2]!;
      expect((rescueCall['tools'] as unknown[] | undefined) ?? []).toHaveLength(0);
      expect(rescueCall['toolChoice']).not.toEqual({ type: 'none' });
    } finally {
      h.cleanup();
    }
  });

  it('omits ghost tools and toolChoice on openai_chat rescue while preserving rich (>600 char) read-only context', async () => {
    const h = createTurnHarness({
      route: {
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'deepseek-chat',
      },
      streams: [
        toolStepStream({
          calls: [
            {
              id: 'tc_long_1',
              name: 'recall',
              input: { scope: 'messages', message_id: 'msg_long_1' },
            },
          ],
        }),
        // Provider emits DSML-only control markup that projection.ts strips to empty string.
        textOnlyStream('<|DSML|function_calls><|DSML|invoke name="recall">'),
        // Clean tool-less rescue synthesis succeeds with full context.
        textOnlyStream('查到了，关键结论在结尾标记 TAIL_MARKER_BEYOND_600_CHARS 里。'),
      ],
    });
    try {
      const longBody = `${'这是一段详细会议纪要正文内容。'.repeat(60)} TAIL_MARKER_BEYOND_600_CHARS`;
      expect(longBody.length).toBeGreaterThan(900);
      h.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
           VALUES ('msg_long_1', 'thread_main', 'user', ?, NULL, NULL, 0, '2026-12-30T08:00:00.000Z')`,
        )
        .run(JSON.stringify({ text: longBody }));

      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '请读取 msg_long_1 并告诉我结尾标记是什么。',
      });
      expect(outcome.kind).toBe('direct_reply');
      expect(h.llmCalls()).toBe(3);

      // Primary step calls had tools; rescue call (index 2) on openai_chat has ZERO ghost tools and ZERO toolChoice.
      const primaryReq = h.seenStreamReqs[0]!;
      const rescueReq = h.seenStreamReqs[2]!;
      expect(primaryReq['tools']).toBeDefined();
      expect(rescueReq['tools']).toBeUndefined();
      expect(rescueReq['toolChoice']).toBeUndefined();
      const primaryCall = h.seenCallOptions[0]!;
      const rescueCall = h.seenCallOptions[2]!;
      expect(((primaryCall['tools'] as unknown[] | undefined) ?? []).length).toBeGreaterThan(0);
      expect((rescueCall['tools'] as unknown[] | undefined) ?? []).toHaveLength(0);
      expect(rescueCall['toolChoice']).not.toEqual({ type: 'none' });

      // Context past the deleted 600-char wall is preserved intact in the native tool-result history.
      const rescuePromptStr = JSON.stringify(rescueCall['prompt']);
      expect(rescuePromptStr).toContain('TAIL_MARKER_BEYOND_600_CHARS');
      expect(rescuePromptStr).toContain('"toolName":"recall"');
      expect(rescuePromptStr).toContain('msg_long_1');

      const reply = JSON.parse(outcome.replyMessage!.content_json) as { text: string };
      expect(reply.text).toContain('TAIL_MARKER_BEYOND_600_CHARS');
    } finally {
      h.cleanup();
    }
  });

  it('surfaces honest retryable chat.error and ERR_TURN_RESPONSE_INVALID when rescue remains empty/DSML-only', async () => {
    const h = createTurnHarness({
      streams: [
        textOnlyStream('<|DSML|function_calls><|DSML|invoke name="manage_goals">'),
        textOnlyStream('<|DSML|function_calls></|DSML|function_calls>'),
      ],
    });
    try {
      const outcome = await h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我看一下目标。',
      });
      expect(h.llmCalls()).toBe(2);
      expect(h.seenStreamReqs[1]?.['tools']).toBeUndefined();
      expect(h.seenStreamReqs[1]?.['toolChoice']).toBeUndefined();
      expect(outcome.kind).toBe('turn_error');
      expect(outcome.error).toEqual({ code: 'turn_response_invalid', retryable: true });
      expect(outcome.replyMessage).toBeUndefined();

      // Typed chat.error frame emitted on WS hub
      const chatErrorFrame = h.frames.find((f) => f.kind === 'chat.error');
      expect(chatErrorFrame).toEqual({
        kind: 'chat.error',
        thread_id: 'thread_main',
        stream_id: outcome.streamId,
        error: { code: 'turn_response_invalid', retryable: true },
      });

      // Active stream records canonical ERR_TURN_RESPONSE_INVALID
      const streamRow = h.db
        .prepare('SELECT status, error_code FROM active_streams WHERE stream_id = ?')
        .get(outcome.streamId!) as { status: string; error_code: string | null };
      expect(streamRow).toEqual({ status: 'failed', error_code: 'ERR_TURN_RESPONSE_INVALID' });

      // User message stays persisted; zero bogus assistant messages
      const userCount = (
        h.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'user'").get() as {
          cnt: number;
        }
      ).cnt;
      const assistantCount = (
        h.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'ailora'").get() as {
          cnt: number;
        }
      ).cnt;
      expect(userCount).toBe(1);
      expect(assistantCount).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('never aborts an in-flight stream on concurrent POST /api/threads/:id/messages and serializes cleanly with HTTP 201 (ADR-0123)', async () => {
    let firstStreamStarted!: () => void;
    const firstStreamStartedPromise = new Promise<void>((resolve) => {
      firstStreamStarted = resolve;
    });
    let releaseFirstStream!: () => void;
    const firstStreamGate = new Promise<void>((resolve) => {
      releaseFirstStream = resolve;
    });
    let firstSignalAborted = false;

    const h = createTurnHarness({
      doStreamImpl: async (callIndex, callOptions) => {
        if (callIndex === 0) {
          const signal = callOptions['abortSignal'] as AbortSignal | undefined;
          return {
            stream: new ReadableStream({
              async start(controller) {
                const onAbort = () => {
                  firstSignalAborted = true;
                  controller.error(new DOMException('Aborted', 'AbortError'));
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                controller.enqueue({ type: 'text-start', id: 't1' });
                controller.enqueue({ type: 'text-delta', id: 't1', delta: '正在整理第一条' });
                firstStreamStarted();
                await firstStreamGate;
                if (signal?.aborted) return;
                controller.enqueue({ type: 'text-delta', id: 't1', delta: '，已完成。' });
                controller.enqueue({ type: 'text-end', id: 't1' });
                controller.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: makeUsage(30, 12),
                });
                controller.close();
              },
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: textOnlyStream('收到你的补充，直接按第二条回复你。') as never,
          }),
        };
      },
    });

    try {
      const auth = new AuthAndPairingService(h.db);
      const approvalGate = new ApprovalGate(h.db);
      const attentionGate = new AttentionGate(h.db);
      const { app } = createInteractionApp({
        db: h.db,
        auth,
        approvalGate,
        attentionGate,
        projector: h.projector,
        runStore: h.runStore,
        steward: h.steward,
        gateway: h.gateway,
        router: h.router,
        wsHub: h.wsHub,
        dataDir: h.dir,
      });

      const inviteRes = await app.request('/api/pairing/invites', { method: 'POST', body: '{}' });
      expect(inviteRes.status).toBe(201);
      const invite = (await inviteRes.json()) as { invite_id: string; one_time_secret: string };
      const redeemRes = await app.request('/api/pairing/redeem', {
        method: 'POST',
        body: JSON.stringify({
          invite_id: invite.invite_id,
          one_time_secret: invite.one_time_secret,
          platform: 'web',
        }),
      });
      expect(redeemRes.status).toBe(200);
      const sessionCookie = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(sessionCookie).toContain('ailora_session=');

      const authHeaders = {
        'content-type': 'application/json',
        cookie: sessionCookie,
        host: 'localhost',
        origin: 'http://localhost',
      };

      const req1Promise = app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: '第一条消息',
          client_mutation_id: 'mut_concurrent_1',
        }),
      });

      await firstStreamStartedPromise;

      const req2Promise = app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: '补充：先只看结论',
          client_mutation_id: 'mut_concurrent_2',
        }),
      });

      // Give req2 time to enter the per-thread lock and verify req1 is NEVER aborted.
      await new Promise((r) => setTimeout(r, 30));
      expect(firstSignalAborted).toBe(false);
      releaseFirstStream();

      const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);

      const json1 = (await res1.json()) as {
        kind: string;
        stopped?: boolean;
        streamId?: string;
        userMessage: { id: string };
        replyMessage?: { content_json: string };
      };
      const json2 = (await res2.json()) as {
        kind: string;
        stopped?: boolean;
        streamId?: string;
        userMessage: { id: string };
        replyMessage?: { content_json: string };
      };

      expect(json1.kind).toBe('direct_reply');
      expect(json1.stopped).toBeUndefined();
      expect(JSON.parse(json1.replyMessage!.content_json).text).toContain('正在整理第一条，已完成');
      expect(json2.kind).toBe('direct_reply');
      expect(json2.stopped).toBeUndefined();
      expect(JSON.parse(json2.replyMessage!.content_json).text).toContain('第二条回复');

      // WS frames carry deterministic reason='completed' on both streams (ZERO 'superseded', ZERO 'chat.error').
      const closeFrames = h.frames.filter(
        (f): f is Extract<WsServerFrame, { kind: 'chat.delta' }> =>
          f.kind === 'chat.delta' && f.done === true,
      );
      expect(closeFrames).toContainEqual(
        expect.objectContaining({
          stream_id: json1.streamId,
          done: true,
          reason: 'completed',
        }),
      );
      expect(closeFrames).toContainEqual(
        expect.objectContaining({
          stream_id: json2.streamId,
          done: true,
          reason: 'completed',
        }),
      );
      expect(h.frames.some((f) => f.kind === 'chat.error')).toBe(false);

      // Both user messages remain durably stored in SQLite, and Turn 2's prompt saw both.
      const storedUsers = h.db
        .prepare("SELECT client_mutation_id FROM messages WHERE role = 'user' ORDER BY rowid ASC")
        .all() as Array<{ client_mutation_id: string }>;
      expect(storedUsers.map((r) => r.client_mutation_id)).toEqual([
        'mut_concurrent_1',
        'mut_concurrent_2',
      ]);
      const turn2Prompt = JSON.stringify(h.seenCallOptions[1]?.['prompt'] ?? '');
      expect(turn2Prompt).toContain('第一条消息');
      expect(turn2Prompt).toContain('补充：先只看结论');
    } finally {
      h.cleanup();
    }
  });

  it('skips queued intermediate turns when a 3rd message supersedes them before model invocation', async () => {
    let firstStreamStarted!: () => void;
    const firstStreamStartedPromise = new Promise<void>((resolve) => {
      firstStreamStarted = resolve;
    });
    let releaseFirstAbort!: () => void;
    const firstAbortGate = new Promise<void>((resolve) => {
      releaseFirstAbort = resolve;
    });

    const h = createTurnHarness({
      doStreamImpl: async (callIndex) => {
        if (callIndex === 0) {
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'text-start', id: 't1' });
                controller.enqueue({ type: 'text-delta', id: 't1', delta: '初始输出' });
                firstStreamStarted();
                await firstAbortGate;
                controller.error(new DOMException('Aborted', 'AbortError'));
              },
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: textOnlyStream('已汇总三条消息并给出最终答复。') as never,
          }),
        };
      },
    });

    try {
      const p1 = h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '消息一',
        clientMutationId: 'mut_burst_1',
      });
      await firstStreamStartedPromise;

      const p2 = h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '消息二',
        clientMutationId: 'mut_burst_2',
      });
      // Give p2 a microtask to enter the turn lock queue before p3 arrives.
      await Promise.resolve();
      const p3 = h.router.handleUserTurn({
        threadId: 'thread_main',
        text: '消息三',
        clientMutationId: 'mut_burst_3',
      });
      await Promise.resolve();
      releaseFirstAbort();

      const [o1, o2, o3] = await Promise.all([p1, p2, p3]);
      // ADR-0123: incoming user messages NEVER abort or supersede an in-flight turn;
      // they serialize cleanly and persist every user message without dropping any turn.
      expect(o1.kind).toBe('direct_reply');
      expect(o2.kind).toBe('direct_reply');
      expect(o3.kind).toBe('direct_reply');
      const userCount = (
        h.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'user'").get() as {
          cnt: number;
        }
      ).cnt;
      expect(userCount).toBe(3);
    } finally {
      h.cleanup();
    }
  });

  it('replies with schema-valid pong frames to client { type: ping, ts? } on live /ws', async () => {
    expect(WsClientFrameSchema.parse({ type: 'ping', ts: 1700000001 })).toEqual({
      type: 'ping',
      ts: 1700000001,
    });
    expect(WsClientFrameSchema.parse({ type: 'ping' })).toEqual({ type: 'ping' });
    expect(WsClientFrameSchema.safeParse({ type: 'unknown' }).success).toBe(false);

    const err = new AiloraError('ERR_TURN_RESPONSE_INVALID', 'empty model response');
    expect(err.code).toBe('ERR_TURN_RESPONSE_INVALID');
    expect(err.retryable).toBe(true);
    expect(err.httpStatus).toBe(502);

    const h = createTurnHarness({});
    try {
      const auth = new AuthAndPairingService(h.db);
      const approvalGate = new ApprovalGate(h.db);
      const attentionGate = new AttentionGate(h.db);
      const { app, injectWebSocket } = createInteractionApp({
        db: h.db,
        auth,
        approvalGate,
        attentionGate,
        projector: h.projector,
        runStore: h.runStore,
        steward: h.steward,
        gateway: h.gateway,
        router: h.router,
        wsHub: h.wsHub,
        dataDir: h.dir,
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
      const { WebSocket } = await import('ws');
      try {
        const pongs = await new Promise<Array<{ kind: string; ts: number }>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('/ws ping/pong timeout')), 5_000);
          const received: Array<{ kind: string; ts: number }> = [];
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/ws?since_seq=0&ticket=${encodeURIComponent(ticket)}`,
            { headers: { Origin: `http://127.0.0.1:${port}` } },
          );
          ws.once('open', () => {
            ws.send('{invalid-json');
            ws.send(JSON.stringify({ type: 'ping', ts: 1700001234 }));
            ws.send(JSON.stringify({ type: 'ping' }));
          });
          ws.on('message', (data) => {
            const frame = WsServerFrameSchema.parse(JSON.parse(String(data)));
            if (frame.kind === 'pong') {
              received.push({ kind: frame.kind, ts: frame.ts });
              if (received.length >= 2) {
                clearTimeout(timer);
                ws.close();
                resolve(received);
              }
            }
          });
          ws.once('error', (wsErr) => {
            clearTimeout(timer);
            reject(wsErr);
          });
        });

        expect(pongs[0]).toEqual({ kind: 'pong', ts: 1700001234 });
        expect(pongs[1]!.kind).toBe('pong');
        expect(pongs[1]!.ts).toBeGreaterThan(0);
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    } finally {
      h.cleanup();
    }
  });
});
