import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, jsonSchema, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  ModelGateway,
  ProvidersConfigV2Schema,
  classifyErrorDetails,
  compileProvidersV2ToStudio,
  createResponseHeaderTimeoutFetch,
  profileToCandidate,
  resolveStreamChunkIdleTimeoutMs,
  resolveStreamIdleTimeoutMs,
  synthesizeProvidersV2FromStudio,
  type ModelRouteCandidate,
} from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { BuiltinGeneralWorkerAdapter } from '../worker/builtin-agent.js';
import {
  EMPTY_WORKSPACE_FACT,
  buildWorkspaceRepoMap,
  formatRepoMapPrompt,
} from '../worker/repo-map.js';
import type { WorkerTaskSpec } from '../worker/adapter.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const NOW = '2026-12-30T00:00:00.000Z';

function createTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-stream-recovery-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  vault.setSecret('cred://recovery', 'sk-test-recovery');
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  return {
    dir,
    db,
    vault,
    runStore,
    approvalGate,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRoute(overrides: Partial<ModelRouteCandidate> = {}): ModelRouteCandidate {
  return {
    provider: 'openai_compatible',
    apiProtocol: 'openai_chat',
    modelId: 'recovery-test-model',
    credentialHandle: 'cred://recovery',
    baseUrl: 'https://127.0.0.1:19999/v1',
    allowPrivateHost: true,
    inputCostPer1M: 0.15,
    outputCostPer1M: 0.6,
    cacheReadCostPer1M: 0.003,
    ...overrides,
  };
}

function makeStageTimeoutError(
  phase: 'stream_idle' | 'stream_max_duration' | 'stream_max_bytes',
  firstChunkMs: number | null = 40,
): Error {
  const err = new Error(`simulated ${phase} timeout`) as Error & {
    stageDetails: Record<string, unknown>;
  };
  err.name = 'TimeoutError';
  err.stageDetails = {
    timeout_phase: phase,
    headers_ms: 15,
    first_chunk_ms: firstChunkMs,
    stream_ms: 120_000,
    total_ms: 120_015,
  };
  return err;
}

function makeWorkerSpec(runId: string, title = 'Mid-stream recovery task'): WorkerTaskSpec {
  return {
    runId,
    threadId: 'thread_main',
    traceId: `tr_${runId}`,
    title,
    intent: 'Create notes.md and finish cleanly.',
    mode: 'react',
    adapter: 'builtin',
    agentRole: 'worker',
    acceptanceCriteria: [],
    workspaceSubdir: `tasks/${runId}`,
    maxRounds: 4,
    maxCostUsd: 2.0,
    timeoutMs: 60_000,
    inputRefs: [],
  };
}

describe('Fix 3 transport: pre-first-chunk (300s) vs post-first-chunk (120s) idle stall detection', () => {
  it('preserves 300s pre-first-chunk default, adds 120s post-first-chunk default, and honors env/config overrides', () => {
    expect(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS).toBe(120_000);
    expect(resolveStreamIdleTimeoutMs()).toBe(300_000);
    expect(resolveStreamChunkIdleTimeoutMs()).toBe(120_000);
    expect(resolveStreamChunkIdleTimeoutMs(80)).toBe(80);
    expect(resolveStreamChunkIdleTimeoutMs(undefined, { defaultMs: 60_000 })).toBe(60_000);

    const prevIdle = process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
    const prevChunk = process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'];
    try {
      delete process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
      delete process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'];
      expect(resolveStreamChunkIdleTimeoutMs()).toBe(120_000);

      // Backward-compatible fallback to explicit AILORA_LLM_STREAM_IDLE_TIMEOUT_MS when chunk env is unset.
      process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'] = '180000';
      expect(resolveStreamIdleTimeoutMs()).toBe(180_000);
      expect(resolveStreamChunkIdleTimeoutMs()).toBe(180_000);

      // Explicit AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS overrides legacy env and clamps 1_000..600_000.
      process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'] = '50';
      expect(resolveStreamChunkIdleTimeoutMs()).toBe(1_000);
      process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'] = '900000';
      expect(resolveStreamChunkIdleTimeoutMs()).toBe(600_000);
      process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'] = '90000';
      expect(resolveStreamChunkIdleTimeoutMs()).toBe(90_000);

      // Route override beats env; explicit override beats route.
      expect(resolveStreamChunkIdleTimeoutMs(undefined, { routeTimeoutMs: 45_000 })).toBe(45_000);
      expect(resolveStreamChunkIdleTimeoutMs(75, { routeTimeoutMs: 45_000 })).toBe(75);
    } finally {
      if (prevIdle === undefined) delete process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
      else process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'] = prevIdle;
      if (prevChunk === undefined) delete process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'];
      else process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'] = prevChunk;
    }

    // V2 <-> Studio <-> Candidate config round-trip for streamChunkIdleTimeoutMs.
    const compiledStudio = compileProvidersV2ToStudio(
      ProvidersConfigV2Schema.parse({
        version: 2,
        providers: [
          {
            id: 'prv_chunk',
            name: 'ChunkRelay',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            baseUrl: 'http://127.0.0.1:18081/v1',
            allowPrivateHost: true,
            credentialHandle: 'cred://recovery',
            streamIdleTimeoutMs: 240_000,
            streamChunkIdleTimeoutMs: 90_000,
            enabled: true,
            models: [
              {
                id: 'mdl_inherit',
                modelId: 'model-inherit',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_override',
                modelId: 'model-override',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                streamChunkIdleTimeoutMs: 45_000,
                enabled: true,
              },
            ],
          },
        ],
        assignments: { primaryModelRef: 'prv_chunk:mdl_inherit' },
      }),
    );
    const inherited = profileToCandidate(
      compiledStudio.profiles.find((p) => p.id === 'mdl_inherit')!,
    );
    const overridden = profileToCandidate(
      compiledStudio.profiles.find((p) => p.id === 'mdl_override')!,
    );
    expect(inherited.streamIdleTimeoutMs).toBe(240_000);
    expect(inherited.streamChunkIdleTimeoutMs).toBe(90_000);
    expect(overridden.streamIdleTimeoutMs).toBe(240_000);
    expect(overridden.streamChunkIdleTimeoutMs).toBe(45_000);

    const roundTripped = compileProvidersV2ToStudio(
      synthesizeProvidersV2FromStudio(compiledStudio),
    );
    expect(
      profileToCandidate(roundTripped.profiles.find((p) => p.id === 'mdl_inherit')!)
        .streamChunkIdleTimeoutMs,
    ).toBe(90_000);
    expect(
      profileToCandidate(roundTripped.profiles.find((p) => p.id === 'mdl_override')!)
        .streamChunkIdleTimeoutMs,
    ).toBe(45_000);
  });

  it('allows long pre-first-chunk thinking wait (300ms) while aborting post-first-chunk stalls quickly (80ms)', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url === '/think-then-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        // Wait 150ms before first chunk (> 80ms post-chunk cap, < 300ms pre-first-chunk cap).
        const t1 = setTimeout(() => {
          if (res.writableEnded) return;
          res.write('chunk1;');
          const t2 = setTimeout(() => {
            if (!res.writableEnded) res.end('chunk2');
          }, 30);
          t2.unref();
          res.on('close', () => clearTimeout(t2));
        }, 150);
        t1.unref();
        res.on('close', () => clearTimeout(t1));
        return;
      }
      if (req.url === '/stall-after-first-chunk') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        res.write('first-chunk;');
        // Stall for 400ms (> 80ms post-chunk cap, > 300ms pre-first-chunk cap).
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end('too-late');
        }, 400);
        timer.unref();
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.end('never-in-time');
      }, 600);
      timer.unref();
      res.on('close', () => clearTimeout(timer));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const guardedFetch = createResponseHeaderTimeoutFetch(500, globalThis.fetch, {
        streamIdleTimeoutMs: 300,
        streamChunkIdleTimeoutMs: 80,
      });

      // 1. Pre-first-chunk thinking delay (150ms) succeeds under 300ms pre-first-chunk window.
      const thinkRes = await guardedFetch(`${base}/think-then-stream`);
      expect(await thinkRes.text()).toBe('chunk1;chunk2');

      // 2. Post-first-chunk stall trips the 80ms chunk idle timer well before 300ms.
      const stallStart = performance.now();
      const stallRes = await guardedFetch(`${base}/stall-after-first-chunk`);
      let stallErr: unknown;
      try {
        await stallRes.text();
      } catch (e) {
        stallErr = e;
      }
      const stallElapsedMs = performance.now() - stallStart;
      expect(stallErr).toMatchObject({ name: 'TimeoutError' });
      expect(stallElapsedMs).toBeLessThan(260);
      const classifiedPost = classifyErrorDetails(stallErr, 'tr_post_stall');
      expect(classifiedPost.error.code).toBe('ERR_LLM_TIMEOUT');
      expect(classifiedPost.error.retryable).toBe(true);
      expect(classifiedPost.error.details?.['timeout_phase']).toBe('stream_idle');
      expect(typeof classifiedPost.error.details?.['first_chunk_ms']).toBe('number');

      // 3. Pre-first-chunk silent hang trips at 300ms with first_chunk_ms === null.
      const preStart = performance.now();
      const preRes = await guardedFetch(`${base}/stall-before-first-chunk`);
      let preErr: unknown;
      try {
        await preRes.text();
      } catch (e) {
        preErr = e;
      }
      const preElapsedMs = performance.now() - preStart;
      expect(preErr).toMatchObject({ name: 'TimeoutError' });
      expect(preElapsedMs).toBeGreaterThanOrEqual(240);
      const classifiedPre = classifyErrorDetails(preErr, 'tr_pre_stall');
      expect(classifiedPre.error.code).toBe('ERR_LLM_TIMEOUT');
      expect(classifiedPre.error.retryable).toBe(true);
      expect(classifiedPre.error.details).toMatchObject({
        timeout_phase: 'stream_idle',
        first_chunk_ms: null,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Fix 3 ModelGateway: completed-step partial_response_messages snapshot', () => {
  it('attaches completed Step 1 messages without replay or Step 2 residue when Step 2 times out mid-stream', async () => {
    const env = createTempEnv();
    try {
      let doStreamCalls = 0;
      let toolExecutions = 0;
      const gateway = new ModelGateway({
        db: env.db,
        vault: env.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              doStreamCalls += 1;
              if (doStreamCalls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_step1',
                        toolName: 'record_note',
                        input: '{"note":"step1-done"}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 40, text: 40, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't2' },
                    { type: 'text-delta', id: 't2', delta: 'STEP2_PARTIAL_RESIDUE_MUST_NOT_LEAK' },
                    { type: 'error', error: makeStageTimeoutError('stream_idle', 25) },
                  ],
                }),
              };
            },
          }),
      });

      let caught: unknown;
      try {
        await gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'worker',
          traceId: 'tr_partial_snap',
          prompt: 'Run step 1 then step 2',
          maxSteps: 4,
          tools: {
            record_note: tool({
              description: 'Record a note',
              inputSchema: jsonSchema({
                type: 'object',
                properties: { note: { type: 'string' } },
                required: ['note'],
              }),
              execute: async ({ note }) => {
                toolExecutions += 1;
                return { saved: true, note };
              },
            }),
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AiloraError);
      const err = caught as AiloraError;
      expect(err.code).toBe('ERR_LLM_TIMEOUT');
      expect(err.retryable).toBe(true);
      expect(err.details?.['timeout_phase']).toBe('stream_idle');
      // Gateway never replays from messages[0] after Step 1 activity.
      expect(doStreamCalls).toBe(2);
      expect(toolExecutions).toBe(1);

      const partial = err.details?.['partial_response_messages'] as ModelMessage[] | undefined;
      expect(Array.isArray(partial)).toBe(true);
      expect(partial!.length).toBeGreaterThanOrEqual(2);
      expect(partial!.some((m) => m.role === 'assistant')).toBe(true);
      expect(partial!.some((m) => m.role === 'tool')).toBe(true);
      const serialized = JSON.stringify(partial);
      expect(serialized).toContain('tc_step1');
      expect(serialized).toContain('step1-done');
      expect(serialized).not.toContain('STEP2_PARTIAL_RESIDUE_MUST_NOT_LEAK');
    } finally {
      env.cleanup();
    }
  });

  it('marks runaway stream breakers and quota errors non-retryable and omits partial_response_messages', async () => {
    const env = createTempEnv();
    try {
      const runWithStep2Error = async (step2Err: Error): Promise<AiloraError> => {
        let calls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                calls += 1;
                if (calls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: 'tc_ok',
                          toolName: 'ping',
                          input: '{}',
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 10, text: 10, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [{ type: 'error', error: step2Err }],
                  }),
                };
              },
            }),
        });
        try {
          await gateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: 'tr_non_retryable',
            prompt: 'ping',
            maxSteps: 4,
            tools: {
              ping: tool({
                description: 'Ping',
                inputSchema: jsonSchema({ type: 'object', properties: {} }),
                execute: async () => ({ pong: true }),
              }),
            },
          });
          throw new Error('expected generateText to reject');
        } catch (err) {
          return err as AiloraError;
        }
      };

      const maxDurErr = await runWithStep2Error(makeStageTimeoutError('stream_max_duration', 20));
      expect(maxDurErr).toBeInstanceOf(AiloraError);
      expect(maxDurErr.code).toBe('ERR_LLM_TIMEOUT');
      expect(maxDurErr.retryable).toBe(false);
      expect(maxDurErr.details?.['partial_response_messages']).toBeUndefined();

      const quotaErr = await runWithStep2Error(
        new APICallError({
          message: 'insufficient_quota exceeded',
          url: 'https://127.0.0.1:19999/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 429,
          responseHeaders: {},
          responseBody: '{"error":{"type":"insufficient_quota"}}',
          isRetryable: false,
        }),
      );
      expect(quotaErr).toBeInstanceOf(AiloraError);
      expect(quotaErr.code).toBe('ERR_LLM_RATE_LIMIT');
      expect(quotaErr.retryable).toBe(false);
      expect(quotaErr.details?.['partial_response_messages']).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  it('omits partial_response_messages when the failing open step already started executing a tool', async () => {
    const env = createTempEnv();
    try {
      let calls = 0;
      let step2ToolExecuted = false;
      const gateway = new ModelGateway({
        db: env.db,
        vault: env.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              calls += 1;
              if (calls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_step1',
                        toolName: 'step_tool',
                        input: '{"step":1}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 10, text: 10, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_step2',
                      toolName: 'step_tool',
                      input: '{"step":2}',
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                      usage: {
                        inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 12, text: 12, reasoning: 0 },
                      },
                    },
                    {
                      type: 'error',
                      error: makeStageTimeoutError('stream_idle', 25),
                    },
                  ],
                }),
              };
            },
          }),
      });

      let caught: unknown;
      try {
        await gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'worker',
          traceId: 'tr_open_step_tool',
          prompt: 'two steps',
          maxSteps: 4,
          tools: {
            step_tool: tool({
              description: 'Step tool',
              inputSchema: jsonSchema({
                type: 'object',
                properties: { step: { type: 'number' } },
                required: ['step'],
              }),
              execute: async ({ step }) => {
                if (step === 2) step2ToolExecuted = true;
                return { executed: step };
              },
            }),
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(step2ToolExecuted).toBe(true);
      expect(caught).toBeInstanceOf(AiloraError);
      const err = caught as AiloraError;
      expect(err.code).toBe('ERR_LLM_TIMEOUT');
      expect(err.retryable).toBe(false);
      expect(err.details?.['unrecoverable_step_activity']).toBe(true);
      expect(err.details?.['partial_response_messages']).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  it('keeps openStepExecutedTool set until onStepFinish commits so Step 2 finish-step failure never emits stale Step 1 partial_response_messages or replays Step 2 tool', async () => {
    const env = createTempEnv();
    try {
      // 1. ModelGateway.generateText: Step 1 completes a tool call; Step 2 executes a tool and
      // throws inside finish-step (`recordUsageRow`) before `onStepFinish` commits Step 2 messages.
      {
        let doStreamCalls = 0;
        const executedSteps: number[] = [];
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                doStreamCalls += 1;
                if (doStreamCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: 'tc_fin_step1',
                          toolName: 'step_tool',
                          input: '{"step":1}',
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 10, text: 10, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_fin_step2',
                        toolName: 'step_tool',
                        input: '{"step":2}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 140, noCache: 140, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 14, text: 14, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              },
            }),
        });

        const gatewayInternal = gateway as unknown as {
          recordUsageRow: (entry: unknown) => void;
        };
        const origRecordUsageRow = gatewayInternal.recordUsageRow.bind(gateway);
        let usageWriteCalls = 0;
        let stepFinishCount = 0;
        let stepFinishCountAtStep2Throw = -1;
        vi.spyOn(gatewayInternal, 'recordUsageRow').mockImplementation((entry: unknown) => {
          usageWriteCalls += 1;
          if (usageWriteCalls === 2) {
            stepFinishCountAtStep2Throw = stepFinishCount;
            throw new Error('SQLITE_BUSY: database is locked during Step 2 finish-step');
          }
          origRecordUsageRow(entry);
        });

        let caught: unknown;
        try {
          await gateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: 'tr_finish_step_window_gw',
            prompt: 'Execute step 1 then step 2',
            maxSteps: 4,
            onStepFinish: () => {
              stepFinishCount += 1;
            },
            tools: {
              step_tool: tool({
                description: 'Step tool',
                inputSchema: jsonSchema({
                  type: 'object',
                  properties: { step: { type: 'number' } },
                  required: ['step'],
                }),
                execute: async ({ step }) => {
                  executedSteps.push(step as number);
                  return { executed: step };
                },
                // Yield one turn in `toModelOutput` so `ai@7.1.5`'s `fullStream` delivers
                // `finish-step` before `toResponseMessages` -> `onStepFinish` commits Step 2.
                toModelOutput: async ({ output }) => {
                  await new Promise<void>((resolve) => setImmediate(resolve));
                  return { type: 'text', value: JSON.stringify(output) };
                },
              }),
            },
          });
        } catch (err) {
          caught = err;
        }

        expect(usageWriteCalls).toBe(2);
        // Proves Step 1 committed via `onStepFinish` while Step 2 threw inside `finish-step`
        // strictly BEFORE Step 2's `onStepFinish` ran.
        expect(stepFinishCountAtStep2Throw).toBe(1);
        expect(executedSteps).toEqual([1, 2]);
        expect(doStreamCalls).toBe(2);
        expect(caught).toBeInstanceOf(AiloraError);
        const err = caught as AiloraError;
        expect(err.code).toBe('ERR_LLM_TIMEOUT');
        expect(err.retryable).toBe(false);
        expect(err.details?.['unrecoverable_step_activity']).toBe(true);
        expect(err.details?.['partial_response_messages']).toBeUndefined();
      }

      // 2. End-to-end BuiltinGeneralWorkerAdapter: same Step 2 finish-step failure never
      // auto-resumes with stale Step 1 snapshot and NEVER replays Step 2's tool.
      {
        const { run } = env.runStore.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: 'idem_finish_step_window_e2e',
            trace_id: 'tr_finish_step_window_e2e',
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: 'Finish-step window protection',
            intent: 'Write step1.md and step2.md.',
            acceptance_criteria: [],
            mode: 'react',
            agent_role: 'worker',
            credential_scope: [],
            constraints: {
              max_rounds: 4,
              max_cost_usd: 2.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          },
          NOW,
        );
        const workspaceSubdir = `tasks/${run.id}`;
        mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });

        let doStreamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                doStreamCalls += 1;
                if (doStreamCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: 'tc_win_step1',
                          toolName: 'write',
                          input: JSON.stringify({
                            path: 'win-step1.md',
                            content: '# Step 1\n',
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 40, text: 40, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_win_step2',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'win-step2.md',
                          content: '# Step 2\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 45, text: 45, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              },
            }),
        });

        const gatewayInternal = gateway as unknown as {
          recordUsageRow: (entry: unknown) => void;
        };
        const origRecordUsageRow = gatewayInternal.recordUsageRow.bind(gateway);
        let usageWriteCalls = 0;
        vi.spyOn(gatewayInternal, 'recordUsageRow').mockImplementation((entry: unknown) => {
          usageWriteCalls += 1;
          if (usageWriteCalls === 2) {
            throw new Error('SQLITE_BUSY: database is locked during Step 2 finish-step');
          }
          origRecordUsageRow(entry);
        });

        // Attach an async `toModelOutput` to the worker's `write` tool so `fullStream`'s
        // `finish-step` deterministically runs before `onStepFinish` commits Step 2 messages.
        const origGenerateText = gateway.generateText.bind(gateway);
        vi.spyOn(gateway, 'generateText').mockImplementation(async (req) => {
          const writeTool = req.tools?.['write'];
          if (writeTool && typeof writeTool === 'object') {
            return origGenerateText({
              ...req,
              tools: {
                ...req.tools,
                write: {
                  ...writeTool,
                  toModelOutput: async ({ output }: { readonly output: unknown }) => {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    return { type: 'text' as const, value: JSON.stringify(output) };
                  },
                },
              },
            });
          }
          return origGenerateText(req);
        });

        const onClear = vi.fn();
        const publishedPaths: string[] = [];
        const publishLibraryItem = vi.fn((input: { readonly sourcePath?: string | undefined }) => {
          publishedPaths.push(input.sourcePath ?? '');
          return {
            libraryItemId: `lib_win_${publishedPaths.length}`,
            storagePath: `library/${input.sourcePath ?? 'item.md'}`,
          };
        });

        const adapter = new BuiltinGeneralWorkerAdapter();
        let caught: unknown;
        try {
          await adapter.execute(makeWorkerSpec(run.id, 'Finish-step window protection'), {
            db: env.db,
            dataDir: env.dir,
            gateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
            deskBridge: {
              applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
              publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
              publishLibraryItem,
              emitApprovalCard: () => undefined,
              flushEvents: () => undefined,
            },
          });
        } catch (err) {
          caught = err;
        }

        expect(usageWriteCalls).toBe(2);
        expect(caught).toBeInstanceOf(AiloraError);
        const err = caught as AiloraError;
        expect(err.code).toBe('ERR_LLM_TIMEOUT');
        expect(err.retryable).toBe(false);
        expect(err.details?.['unrecoverable_step_activity']).toBe(true);
        expect(err.details?.['partial_response_messages']).toBeUndefined();
        expect(doStreamCalls).toBe(2);
        expect(onClear).toHaveBeenCalledTimes(1);
        // Step 2's tool executed strictly once — zero replay (and write never bypasses publish).
        expect(publishLibraryItem).toHaveBeenCalledTimes(0);
        expect(publishedPaths).toEqual([]);
        const writeMetaRows = env.db
          .prepare(
            "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
          )
          .all(run.id) as Array<{ meta_json: string }>;
        expect(
          writeMetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path),
        ).toEqual(['win-step1.md', 'win-step2.md']);
        const writeSteps = env.db
          .prepare(
            "SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND capability = 'worker.write'",
          )
          .get(run.id) as { n: number };
        expect(writeSteps.n).toBe(2);
      }
    } finally {
      env.cleanup();
    }
  });

  it('marks Step 1 open-step tool failure non-retryable with zero gateway retry and zero worker auto-resume', async () => {
    const env = createTempEnv();
    try {
      // 1. Gateway-level: Step 1 executes a tool (`openStepExecutedTool === true`) and fails
      // before `onStepFinish` commits -> `retryable === false`, zero retry.
      {
        let doStreamCalls = 0;
        let step1ToolCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                doStreamCalls += 1;
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_step1_fail',
                        toolName: 'step1_tool',
                        input: '{"value":"once"}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 15, text: 15, reasoning: 0 },
                        },
                      },
                      {
                        type: 'error',
                        error: makeStageTimeoutError('stream_idle', 25),
                      },
                    ],
                  }),
                };
              },
            }),
        });

        let caught: unknown;
        try {
          await gateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: 'tr_step1_open_tool',
            prompt: 'Execute step 1 tool',
            maxSteps: 4,
            tools: {
              step1_tool: tool({
                description: 'Step 1 tool',
                inputSchema: jsonSchema({
                  type: 'object',
                  properties: { value: { type: 'string' } },
                  required: ['value'],
                }),
                execute: async ({ value }) => {
                  step1ToolCalls += 1;
                  return { recorded: value };
                },
              }),
            },
          });
        } catch (err) {
          caught = err;
        }

        expect(step1ToolCalls).toBe(1);
        expect(doStreamCalls).toBe(1);
        expect(caught).toBeInstanceOf(AiloraError);
        const err = caught as AiloraError;
        expect(err.code).toBe('ERR_LLM_TIMEOUT');
        expect(err.retryable).toBe(false);
        expect(err.details?.['unrecoverable_step_activity']).toBe(true);
        expect(err.details?.['partial_response_messages']).toBeUndefined();
      }

      // 2. Worker-level e2e: Step 1 write executes and fails before `onStepFinish` commits ->
      // zero retry, zero auto-resume, single write execution.
      {
        const { run } = env.runStore.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: 'idem_step1_open_tool_e2e',
            trace_id: 'tr_step1_open_tool_e2e',
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: 'Step 1 open tool fail',
            intent: 'Write step1-only.md.',
            acceptance_criteria: [],
            mode: 'react',
            agent_role: 'worker',
            credential_scope: [],
            constraints: {
              max_rounds: 4,
              max_cost_usd: 2.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          },
          NOW,
        );
        const workspaceSubdir = `tasks/${run.id}`;
        mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });

        let doStreamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                doStreamCalls += 1;
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_step1_only_write',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'step1-only.md',
                          content: '# Step 1 only\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 350, noCache: 350, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 30, text: 30, reasoning: 0 },
                        },
                      },
                      {
                        type: 'error',
                        error: makeStageTimeoutError('stream_idle', 20),
                      },
                    ],
                  }),
                };
              },
            }),
        });

        const onClear = vi.fn();
        const publishLibraryItem = vi.fn(() => ({
          libraryItemId: 'lib_step1_only',
          storagePath: 'library/step1-only.md',
        }));
        const adapter = new BuiltinGeneralWorkerAdapter();
        let caught: unknown;
        try {
          await adapter.execute(makeWorkerSpec(run.id, 'Step 1 open tool fail'), {
            db: env.db,
            dataDir: env.dir,
            gateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
            deskBridge: {
              applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
              publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
              publishLibraryItem,
              emitApprovalCard: () => undefined,
              flushEvents: () => undefined,
            },
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(AiloraError);
        const err = caught as AiloraError;
        expect(err.code).toBe('ERR_LLM_TIMEOUT');
        expect(err.retryable).toBe(false);
        expect(err.details?.['unrecoverable_step_activity']).toBe(true);
        expect(err.details?.['partial_response_messages']).toBeUndefined();
        expect(doStreamCalls).toBe(1);
        expect(onClear).toHaveBeenCalledTimes(1);
        expect(publishLibraryItem).toHaveBeenCalledTimes(0);
        const step1MetaRows = env.db
          .prepare(
            "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
          )
          .all(run.id) as Array<{ meta_json: string }>;
        expect(
          step1MetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path),
        ).toEqual(['step1-only.md']);
        const writeSteps = env.db
          .prepare(
            "SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND capability = 'worker.write'",
          )
          .get(run.id) as { n: number };
        expect(writeSteps.n).toBe(1);
      }
    } finally {
      env.cleanup();
    }
  });

  it('aborts the underlying stream abort controller when either HTTP 400 strip or reasoningReplayRejected internal retry throws', async () => {
    const env = createTempEnv();
    try {
      // 1. HTTP 400 field-strip internal retry throws inside finish-step (`recordUsageRow`) ->
      // the retry attempt's own stream AbortController must still be aborted.
      {
        const capturedSignals: Array<AbortSignal | undefined> = [];
        let doStreamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 1,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async (options) => {
                doStreamCalls += 1;
                capturedSignals.push(options.abortSignal);
                expect(options.abortSignal?.aborted).toBe(false);
                if (doStreamCalls === 1) {
                  throw new APICallError({
                    message: 'Unknown parameter: prompt_cache_key',
                    url: 'https://127.0.0.1:19999/v1/chat/completions',
                    requestBodyValues: {},
                    statusCode: 400,
                    responseHeaders: {},
                    responseBody: '{"error":{"message":"Unknown parameter: prompt_cache_key"}}',
                    isRetryable: false,
                  });
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 't_retry_400' },
                      { type: 'text-delta', id: 't_retry_400', delta: 'retry payload' },
                      { type: 'text-end', id: 't_retry_400' },
                      {
                        type: 'finish',
                        finishReason: { unified: 'stop', raw: 'stop' },
                        usage: {
                          inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 12, text: 12, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              },
            }),
        });

        const retryErr = new Error('SQLITE_BUSY: 400-strip retry finish-step failure');
        const gatewayInternal = gateway as unknown as {
          recordUsageRow: (entry: unknown) => void;
        };
        vi.spyOn(gatewayInternal, 'recordUsageRow').mockImplementation(() => {
          throw retryErr;
        });

        let caught: unknown;
        try {
          await gateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: 'tr_retry_400_abort',
            cacheKey: 'ck_retry_400_abort',
            prompt: 'trigger 400 strip retry',
          });
        } catch (err) {
          caught = err;
        }

        expect(doStreamCalls).toBe(2);
        expect(caught).toBeInstanceOf(AiloraError);
        expect(capturedSignals).toHaveLength(2);
        expect(capturedSignals[0]?.aborted).toBe(true);
        expect(capturedSignals[1]?.aborted).toBe(true);
        expect(capturedSignals[1]?.reason).toBe(retryErr);
      }

      // 2. reasoningReplayRejected internal retry throws inside finish-step (`recordUsageRow`) ->
      // the repaired retry attempt's own stream AbortController must also be aborted.
      {
        const capturedSignals: Array<AbortSignal | undefined> = [];
        let doStreamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 1,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async (options) => {
                doStreamCalls += 1;
                capturedSignals.push(options.abortSignal);
                expect(options.abortSignal?.aborted).toBe(false);
                if (doStreamCalls === 1) {
                  throw new APICallError({
                    message: 'Invalid signature in thinking block',
                    url: 'https://127.0.0.1:19999/v1/chat/completions',
                    requestBodyValues: {},
                    statusCode: 400,
                    responseHeaders: {},
                    responseBody: '{"error":{"message":"Invalid signature in thinking block"}}',
                    isRetryable: false,
                  });
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 't_retry_reasoning' },
                      { type: 'text-delta', id: 't_retry_reasoning', delta: 'repaired retry' },
                      { type: 'text-end', id: 't_retry_reasoning' },
                      {
                        type: 'finish',
                        finishReason: { unified: 'stop', raw: 'stop' },
                        usage: {
                          inputTokens: { total: 90, noCache: 90, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 14, text: 14, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              },
            }),
        });

        const retryErr = new Error('SQLITE_BUSY: reasoning-replay retry finish-step failure');
        const gatewayInternal = gateway as unknown as {
          recordUsageRow: (entry: unknown) => void;
        };
        vi.spyOn(gatewayInternal, 'recordUsageRow').mockImplementation(() => {
          throw retryErr;
        });

        const messages: ModelMessage[] = [
          { role: 'user', content: 'step 1' },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'stale reasoning block' },
              { type: 'text', text: 'prior reply' },
            ],
          } as ModelMessage,
          { role: 'user', content: 'continue' },
        ];

        let caught: unknown;
        try {
          await gateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: 'tr_retry_reasoning_abort',
            messages,
          });
        } catch (err) {
          caught = err;
        }

        expect(doStreamCalls).toBe(2);
        expect(caught).toBeInstanceOf(AiloraError);
        expect(capturedSignals).toHaveLength(2);
        expect(capturedSignals[0]?.aborted).toBe(true);
        expect(capturedSignals[1]?.aborted).toBe(true);
        expect(capturedSignals[1]?.reason).toBe(retryErr);
      }
    } finally {
      env.cleanup();
    }
  });
});

describe('Fix 3 BuiltinGeneralWorkerAdapter: empty-workspace fact & bounded outer auto-resume', () => {
  it('injects EMPTY_WORKSPACE_FACT on empty workspaces, preserves completed Step 1 across mid-stream timeout, clears live activity, and calls Step 1 tool strictly once', async () => {
    const env = createTempEnv();
    try {
      const { run } = env.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'idem_recover_1',
          trace_id: 'tr_recover_1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Write notes and finish',
          intent: 'Write notes.md and call finish.',
          acceptance_criteria: [],
          mode: 'react',
          agent_role: 'worker',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 2.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW,
      );
      const workspaceSubdir = `tasks/${run.id}`;
      mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });
      // formatRepoMapPrompt still returns '' for empty dirs (ADR-0116 invariant).
      const emptyMap = buildWorkspaceRepoMap({ dataDir: env.dir, workspaceSubdir });
      expect(emptyMap.fileCount).toBe(0);
      expect(formatRepoMapPrompt(emptyMap)).toBe('');

      const capturedPrompts: unknown[] = [];
      let streamCalls = 0;
      const gateway = new ModelGateway({
        db: env.db,
        vault: env.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 1,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async (options) => {
              streamCalls += 1;
              capturedPrompts.push(options.prompt);
              if (streamCalls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_write_notes',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'notes.md',
                          content: '# Recovered Note\nSaved once.\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 50, text: 50, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              if (streamCalls === 2) {
                // Step 2 stalls mid-stream after Step 1 already wrote notes.md.
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 's2' },
                      { type: 'text-delta', id: 's2', delta: 'PARTIAL_STEP2_RESIDUE' },
                      { type: 'error', error: makeStageTimeoutError('stream_idle', 30) },
                    ],
                  }),
                };
              }
              // Call 3: resumed round starts with Step 1's assistant+tool messages intact and reports done to main.
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_finish_notes',
                      toolName: 'send_message',
                      input: JSON.stringify({
                        to: 'main',
                        kind: 'done',
                        content: 'notes.md has been created.',
                        deliverables: [{ kind: 'file', path: 'notes.md' }],
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                      usage: {
                        inputTokens: { total: 650, noCache: 150, cacheRead: 500, cacheWrite: 0 },
                        outputTokens: { total: 35, text: 35, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      const onClearLiveActivity = vi.fn();
      const publishLibraryItem = vi.fn(() => ({
        libraryItemId: 'lib_notes_1',
        storagePath: 'library/notes.md',
      }));
      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(makeWorkerSpec(run.id, 'Write notes and finish'), {
        db: env.db,
        dataDir: env.dir,
        gateway,
        approvalGate: env.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        onClearLiveActivity,
        transientRecoveryBackoffMs: [5, 10],
        deskBridge: {
          applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
          publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
          publishLibraryItem,
          emitApprovalCard: () => undefined,
          flushEvents: () => undefined,
        },
      });

      expect(result.status).toBe('completed');
      expect(streamCalls).toBe(3);
      expect(onClearLiveActivity).toHaveBeenCalledTimes(1);

      // Step 1 tool executed strictly ONCE (no replay, and write never bypasses publish).
      expect(publishLibraryItem).toHaveBeenCalledTimes(0);
      const notesMetaRows = env.db
        .prepare(
          "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
        )
        .all(run.id) as Array<{ meta_json: string }>;
      expect(notesMetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path)).toEqual(
        ['notes.md'],
      );
      const writeSteps = env.db
        .prepare(
          "SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND capability = 'worker.write'",
        )
        .get(run.id) as { n: number };
      expect(writeSteps.n).toBe(1);
      const noteAbs = join(env.dir, workspaceSubdir, 'notes.md');
      expect(existsSync(noteAbs)).toBe(true);
      expect(readFileSync(noteAbs, 'utf8')).toContain('Saved once.');

      // Empty workspace fact appeared in user_0 of Call 1.
      const firstPromptJson = JSON.stringify(capturedPrompts[0]);
      expect(firstPromptJson).toContain(EMPTY_WORKSPACE_FACT);

      // Resumed Call 3 carried Step 1 tool result forward and contained zero Step 2 partial residue.
      const resumedPromptJson = JSON.stringify(capturedPrompts[2]);
      expect(resumedPromptJson).toContain('tc_write_notes');
      expect(resumedPromptJson).not.toContain('PARTIAL_STEP2_RESIDUE');
    } finally {
      env.cleanup();
    }
  });

  it('fails honestly when 3 consecutive transient timeouts exceed the 2-retry auto-resume cap', async () => {
    const env = createTempEnv();
    try {
      const { run } = env.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'idem_exhaust_3',
          trace_id: 'tr_exhaust_3',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Exhaust retries',
          intent: 'Keep timing out.',
          acceptance_criteria: [],
          mode: 'react',
          agent_role: 'worker',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 2.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW,
      );

      let generateCalls = 0;
      const fakeGateway = {
        isTierReady: () => true,
        resolveContextWindow: () => 128_000,
        generateText: async () => {
          generateCalls += 1;
          throw new AiloraError('ERR_LLM_TIMEOUT', `transient timeout #${generateCalls}`, {
            retryable: true,
            details: { timeout_phase: 'stream_idle' },
          });
        },
      } as unknown as ModelGateway;

      const onClearLiveActivity = vi.fn();
      const adapter = new BuiltinGeneralWorkerAdapter();
      await expect(
        adapter.execute(makeWorkerSpec(run.id, 'Exhaust retries'), {
          db: env.db,
          dataDir: env.dir,
          gateway: fakeGateway,
          approvalGate: env.approvalGate,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
          onClearLiveActivity,
          transientRecoveryBackoffMs: [5, 5],
        }),
      ).rejects.toMatchObject({
        code: 'ERR_LLM_TIMEOUT',
        message: 'transient timeout #3',
      });

      // 1 initial attempt + 2 bounded recoveries = 3 calls total.
      expect(generateCalls).toBe(3);
      expect(onClearLiveActivity).toHaveBeenCalledTimes(3);
    } finally {
      env.cleanup();
    }
  });

  it('never triggers auto-resume on ERR_LLM_DEGENERATE_STREAM, stream_max_duration, or abortSignal', async () => {
    const env = createTempEnv();
    try {
      const spawnRun = (key: string) =>
        env.runStore.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: key,
            trace_id: `tr_${key}`,
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: `No resume ${key}`,
            intent: 'Test non-recoverable error',
            acceptance_criteria: [],
            mode: 'react',
            agent_role: 'worker',
            credential_scope: [],
            constraints: {
              max_rounds: 4,
              max_cost_usd: 2.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          },
          NOW,
        ).run;

      const adapter = new BuiltinGeneralWorkerAdapter();

      // 1. ERR_LLM_DEGENERATE_STREAM never auto-resumes.
      {
        const run = spawnRun('no_resume_degenerate');
        let calls = 0;
        const onClear = vi.fn();
        const fakeGateway = {
          isTierReady: () => true,
          resolveContextWindow: () => 128_000,
          generateText: async () => {
            calls += 1;
            throw new AiloraError('ERR_LLM_DEGENERATE_STREAM', 'degenerate loop', {
              retryable: false,
              details: { timeout_phase: 'degenerate_stream' },
            });
          },
        } as unknown as ModelGateway;
        await expect(
          adapter.execute(makeWorkerSpec(run.id), {
            db: env.db,
            dataDir: env.dir,
            gateway: fakeGateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
          }),
        ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM' });
        expect(calls).toBe(1);
        expect(onClear).toHaveBeenCalledTimes(1);
      }

      // 2. stream_max_duration never auto-resumes (even if retryable were mistakenly true).
      {
        const run = spawnRun('no_resume_maxdur');
        let calls = 0;
        const onClear = vi.fn();
        const fakeGateway = {
          isTierReady: () => true,
          resolveContextWindow: () => 128_000,
          generateText: async () => {
            calls += 1;
            throw new AiloraError('ERR_LLM_TIMEOUT', 'stream exceeded max duration', {
              retryable: true,
              details: { timeout_phase: 'stream_max_duration' },
            });
          },
        } as unknown as ModelGateway;
        await expect(
          adapter.execute(makeWorkerSpec(run.id), {
            db: env.db,
            dataDir: env.dir,
            gateway: fakeGateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
          }),
        ).rejects.toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
        expect(calls).toBe(1);
        expect(onClear).toHaveBeenCalledTimes(1);
      }

      // 3. abortSignal aborts cleanly without auto-resuming.
      {
        const run = spawnRun('no_resume_abort');
        const abortController = new AbortController();
        let calls = 0;
        const onClear = vi.fn();
        const fakeGateway = {
          isTierReady: () => true,
          resolveContextWindow: () => 128_000,
          generateText: async () => {
            calls += 1;
            abortController.abort(new Error('user_cancelled'));
            throw new AiloraError('ERR_LLM_TIMEOUT', 'aborted request', {
              retryable: true,
              details: { timeout_phase: 'stream_idle' },
            });
          },
        } as unknown as ModelGateway;
        const abortedRes = await adapter.execute(makeWorkerSpec(run.id), {
          db: env.db,
          dataDir: env.dir,
          gateway: fakeGateway,
          approvalGate: env.approvalGate,
          abortSignal: abortController.signal,
          drainSteers: () => [],
          onClearLiveActivity: onClear,
          transientRecoveryBackoffMs: [5, 5],
        });
        expect(abortedRes.status).toBe('cancelled');
        expect(abortedRes.acceptancePassed).toBe(false);
        expect(calls).toBe(1);
      }

      // 4. End-to-end BuiltinGeneralWorkerAdapter + ModelGateway: Step 1 completes write, Step 2
      // starts executing a second write (openStepExecutedTool === true) before mid-stream
      // ERR_LLM_TIMEOUT -> gateway marks retryable: false + unrecoverable_step_activity: true,
      // worker does zero auto-resume, fails honestly, and neither tool executes more than once.
      {
        const run = spawnRun('no_resume_open_step_tool_e2e');
        const workspaceSubdir = `tasks/${run.id}`;
        mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });
        let doStreamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                doStreamCalls += 1;
                if (doStreamCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: 'tc_e2e_step1',
                          toolName: 'write',
                          input: JSON.stringify({
                            path: 'step1.md',
                            content: '# Step 1\n',
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 40, text: 40, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_e2e_step2',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'step2.md',
                          content: '# Step 2\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 45, text: 45, reasoning: 0 },
                        },
                      },
                      {
                        type: 'error',
                        error: makeStageTimeoutError('stream_idle', 25),
                      },
                    ],
                  }),
                };
              },
            }),
        });
        const onClear = vi.fn();
        const publishedPaths: string[] = [];
        const publishLibraryItem = vi.fn((input: { readonly sourcePath?: string | undefined }) => {
          publishedPaths.push(input.sourcePath ?? '');
          return {
            libraryItemId: `lib_${publishedPaths.length}`,
            storagePath: `library/${input.sourcePath ?? 'item.md'}`,
          };
        });
        let caught: unknown;
        try {
          await adapter.execute(makeWorkerSpec(run.id, 'Open step tool fail'), {
            db: env.db,
            dataDir: env.dir,
            gateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
            deskBridge: {
              applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
              publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
              publishLibraryItem,
              emitApprovalCard: () => undefined,
              flushEvents: () => undefined,
            },
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AiloraError);
        const err = caught as AiloraError;
        expect(err.code).toBe('ERR_LLM_TIMEOUT');
        expect(err.retryable).toBe(false);
        expect(err.details?.['unrecoverable_step_activity']).toBe(true);
        expect(err.details?.['partial_response_messages']).toBeUndefined();
        // Zero auto-resume: only Step 1 + Step 2 ran (2 model calls total).
        expect(doStreamCalls).toBe(2);
        expect(onClear).toHaveBeenCalledTimes(1);
        // Neither Step 1's write nor Step 2's write executed more than once.
        expect(publishLibraryItem).toHaveBeenCalledTimes(0);
        expect(publishedPaths).toEqual([]);
        const openMetaRows = env.db
          .prepare(
            "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
          )
          .all(run.id) as Array<{ meta_json: string }>;
        expect(
          openMetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path),
        ).toEqual(['step1.md', 'step2.md']);
        const writeSteps = env.db
          .prepare(
            "SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND capability = 'worker.write'",
          )
          .get(run.id) as { n: number };
        expect(writeSteps.n).toBe(2);
      }

      // 5. Defense-in-depth: even if a gateway throws retryable ERR_LLM_TIMEOUT without
      // partial_response_messages after run_steps were recorded in the round, the worker refuses
      // to auto-resume over uncaptured step activity.
      {
        const run = spawnRun('no_resume_uncaptured_steps');
        let calls = 0;
        const onClear = vi.fn();
        const fakeGateway = {
          isTierReady: () => true,
          resolveContextWindow: () => 128_000,
          generateText: async () => {
            calls += 1;
            const maxRow = env.db
              .prepare(
                'SELECT COALESCE(MAX(step_index), -1) AS maxIdx FROM run_steps WHERE run_id = ?',
              )
              .get(run.id) as { maxIdx: number };
            env.db
              .prepare(
                `INSERT INTO run_steps (id, run_id, step_index, name, capability, status, idempotency_key, started_at, finished_at)
                 VALUES (?, ?, ?, 'side-effect', 'worker.write', 'succeeded', ?, ?, ?)`,
              )
              .run(
                `stp_uncaptured_${calls}`,
                run.id,
                maxRow.maxIdx + 1,
                `idem_uncaptured_${run.id}_${calls}`,
                NOW,
                NOW,
              );
            throw new AiloraError('ERR_LLM_TIMEOUT', 'mid-stream timeout without snapshot', {
              retryable: true,
              details: { timeout_phase: 'stream_idle' },
            });
          },
        } as unknown as ModelGateway;
        await expect(
          adapter.execute(makeWorkerSpec(run.id), {
            db: env.db,
            dataDir: env.dir,
            gateway: fakeGateway,
            approvalGate: env.approvalGate,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
          }),
        ).rejects.toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
        expect(calls).toBe(1);
        expect(onClear).toHaveBeenCalledTimes(1);
      }
    } finally {
      env.cleanup();
    }
  });

  it('preserves cumulative Step 1 and Step 2 tool results across a Step 3 mid-stream disconnect and invokes each completed tool strictly once', async () => {
    const env = createTempEnv();
    try {
      const { run } = env.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'idem_3step_cumulative',
          trace_id: 'tr_3step_cumulative',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Three-step cumulative preservation',
          intent: 'Write part1.md, write part2.md, then call finish.',
          acceptance_criteria: [],
          mode: 'react',
          agent_role: 'worker',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 2.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW,
      );
      const workspaceSubdir = `tasks/${run.id}`;
      mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });

      const capturedPrompts: unknown[] = [];
      let streamCalls = 0;
      const gateway = new ModelGateway({
        db: env.db,
        vault: env.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 1,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async (options) => {
              streamCalls += 1;
              capturedPrompts.push(options.prompt);
              if (streamCalls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_cumul_step1',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'part1.md',
                          content: '# Part 1\nStep 1 output.\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 40, text: 40, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              if (streamCalls === 2) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_cumul_step2',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'part2.md',
                          content: '# Part 2\nStep 2 output.\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 550, noCache: 150, cacheRead: 400, cacheWrite: 0 },
                          outputTokens: { total: 45, text: 45, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              if (streamCalls === 3) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 's3' },
                      { type: 'text-delta', id: 's3', delta: 'STEP3_UNCOMMITTED_RESIDUE' },
                      { type: 'error', error: makeStageTimeoutError('stream_idle', 30) },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_cumul_finish',
                      toolName: 'send_message',
                      input: JSON.stringify({
                        to: 'main',
                        kind: 'done',
                        content: 'Created part1.md and part2.md.',
                        deliverables: [
                          { kind: 'file', path: 'part1.md' },
                          { kind: 'file', path: 'part2.md' },
                        ],
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                      usage: {
                        inputTokens: { total: 700, noCache: 150, cacheRead: 550, cacheWrite: 0 },
                        outputTokens: { total: 35, text: 35, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      const onClearLiveActivity = vi.fn();
      const publishedPaths: string[] = [];
      const publishLibraryItem = vi.fn((input: { readonly sourcePath?: string | undefined }) => {
        publishedPaths.push(input.sourcePath ?? '');
        return {
          libraryItemId: `lib_cumul_${publishedPaths.length}`,
          storagePath: `library/${input.sourcePath ?? 'item.md'}`,
        };
      });

      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(makeWorkerSpec(run.id, 'Three-step cumulative'), {
        db: env.db,
        dataDir: env.dir,
        gateway,
        approvalGate: env.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        onClearLiveActivity,
        transientRecoveryBackoffMs: [5, 10],
        deskBridge: {
          applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
          publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
          publishLibraryItem,
          emitApprovalCard: () => undefined,
          flushEvents: () => undefined,
        },
      });

      expect(result.status).toBe('completed');
      expect(streamCalls).toBe(4);
      expect(onClearLiveActivity).toHaveBeenCalledTimes(1);
      // Both Step 1 and Step 2 write tools invoked strictly 1x each.
      expect(publishLibraryItem).toHaveBeenCalledTimes(0);
      expect(publishedPaths).toEqual([]);
      const cumulMetaRows = env.db
        .prepare(
          "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
        )
        .all(run.id) as Array<{ meta_json: string }>;
      expect(cumulMetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path)).toEqual(
        ['part1.md', 'part2.md'],
      );
      const writeSteps = env.db
        .prepare(
          "SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND capability = 'worker.write'",
        )
        .get(run.id) as { n: number };
      expect(writeSteps.n).toBe(2);
      expect(readFileSync(join(env.dir, workspaceSubdir, 'part1.md'), 'utf8')).toContain(
        'Step 1 output.',
      );
      expect(readFileSync(join(env.dir, workspaceSubdir, 'part2.md'), 'utf8')).toContain(
        'Step 2 output.',
      );

      // Resumed Call 4 carries BOTH Step 1 and Step 2 tool results and drops Step 3 residue.
      const resumedPromptJson = JSON.stringify(capturedPrompts[3]);
      expect(resumedPromptJson).toContain('tc_cumul_step1');
      expect(resumedPromptJson).toContain('tc_cumul_step2');
      expect(resumedPromptJson).not.toContain('STEP3_UNCOMMITTED_RESIDUE');
    } finally {
      env.cleanup();
    }
  });

  it('auto-resumes and completes when Step 2 hits HTTP 429 or 503 (ERR_LLM_RATE_LIMIT) carrying Step 1 partial_response_messages', async () => {
    const env = createTempEnv();
    try {
      const adapter = new BuiltinGeneralWorkerAdapter();
      for (const statusCode of [429, 503] as const) {
        const { run } = env.runStore.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: `idem_rate_limit_${statusCode}`,
            trace_id: `tr_rate_limit_${statusCode}`,
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: `Recover HTTP ${statusCode}`,
            intent: `Write rate-${statusCode}.md and finish.`,
            acceptance_criteria: [],
            mode: 'react',
            agent_role: 'worker',
            credential_scope: [],
            constraints: {
              max_rounds: 4,
              max_cost_usd: 2.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          },
          NOW,
        );
        const workspaceSubdir = `tasks/${run.id}`;
        mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });

        const fileName = `rate-${statusCode}.md`;
        const step1CallId = `tc_rate_${statusCode}_step1`;
        const capturedPrompts: unknown[] = [];
        let streamCalls = 0;
        const gateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 1,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async (options) => {
                streamCalls += 1;
                capturedPrompts.push(options.prompt);
                if (streamCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: step1CallId,
                          toolName: 'write',
                          input: JSON.stringify({
                            path: fileName,
                            content: `# Recovered ${statusCode}\n`,
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 420, noCache: 420, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 35, text: 35, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                if (streamCalls === 2) {
                  const apiErr = new APICallError({
                    message:
                      statusCode === 429
                        ? 'Too Many Requests - rate limit exceeded'
                        : 'Service Unavailable - upstream overloaded',
                    url: 'https://127.0.0.1:19999/v1/chat/completions',
                    requestBodyValues: {},
                    statusCode,
                    responseHeaders: {},
                    responseBody:
                      statusCode === 429
                        ? '{"error":{"type":"rate_limit_error","message":"Too many requests"}}'
                        : '{"error":{"type":"overloaded_error","message":"Upstream overloaded"}}',
                    isRetryable: true,
                  });
                  return {
                    stream: simulateReadableStream({
                      chunks: [{ type: 'error', error: apiErr }],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: `tc_rate_${statusCode}_finish`,
                        toolName: 'send_message',
                        input: JSON.stringify({
                          to: 'main',
                          kind: 'done',
                          content: `Created ${fileName} after HTTP ${statusCode} recovery.`,
                          deliverables: [{ kind: 'file', path: fileName }],
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 560, noCache: 140, cacheRead: 420, cacheWrite: 0 },
                          outputTokens: { total: 30, text: 30, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              },
            }),
        });

        // Observe the exact gateway error thrown on the failed Step 2 call to prove ERR_LLM_RATE_LIMIT
        // triggers outer auto-resume without replaying Step 1.
        const origGenerateText = gateway.generateText.bind(gateway);
        const observedErrors: unknown[] = [];
        vi.spyOn(gateway, 'generateText').mockImplementation(async (req) => {
          try {
            return await origGenerateText(req);
          } catch (err) {
            observedErrors.push(err);
            throw err;
          }
        });

        const onClearLiveActivity = vi.fn();
        const publishLibraryItem = vi.fn(() => ({
          libraryItemId: `lib_rate_${statusCode}`,
          storagePath: `library/${fileName}`,
        }));

        const result = await adapter.execute(makeWorkerSpec(run.id, `Recover HTTP ${statusCode}`), {
          db: env.db,
          dataDir: env.dir,
          gateway,
          approvalGate: env.approvalGate,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
          onClearLiveActivity,
          transientRecoveryBackoffMs: [5, 10],
          deskBridge: {
            applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
            publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
            publishLibraryItem,
            emitApprovalCard: () => undefined,
            flushEvents: () => undefined,
          },
        });

        expect(result.status).toBe('completed');
        expect(streamCalls).toBe(3);
        expect(onClearLiveActivity).toHaveBeenCalledTimes(1);
        expect(publishLibraryItem).toHaveBeenCalledTimes(0);
        const rateMetaRows = env.db
          .prepare(
            "SELECT meta_json FROM run_steps WHERE run_id = ? AND capability = 'worker.write' ORDER BY step_index ASC",
          )
          .all(run.id) as Array<{ meta_json: string }>;
        expect(
          rateMetaRows.map((r) => (JSON.parse(r.meta_json) as { path?: string }).path),
        ).toEqual([fileName]);
        expect(observedErrors).toHaveLength(1);
        expect(observedErrors[0]).toBeInstanceOf(AiloraError);
        const rateErr = observedErrors[0] as AiloraError;
        expect(rateErr.code).toBe('ERR_LLM_RATE_LIMIT');
        expect(rateErr.retryable).toBe(true);

        const resumedPromptJson = JSON.stringify(capturedPrompts[2]);
        expect(resumedPromptJson).toContain(step1CallId);
        expect(readFileSync(join(env.dir, workspaceSubdir, fileName), 'utf8')).toContain(
          `Recovered ${statusCode}`,
        );

        // Also verify ModelGateway multi-step generateText attaches Step 1 partial_response_messages
        // on HTTP 429/503 without replaying Step 1.
        let multiCalls = 0;
        const multiGateway = new ModelGateway({
          db: env.db,
          vault: env.vault,
          useStreamingInGenerateText: true,
          maxAttemptsPerRoute: 3,
          baseBackoffMs: 0,
          catalog: { deep: [makeRoute()] },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doStream: async () => {
                multiCalls += 1;
                if (multiCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: step1CallId,
                          toolName: 'ping',
                          input: '{}',
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage: {
                            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                            outputTokens: { total: 10, text: 10, reasoning: 0 },
                          },
                        },
                      ],
                    }),
                  };
                }
                const apiErr = new APICallError({
                  message:
                    statusCode === 429
                      ? 'Too Many Requests - rate limit exceeded'
                      : 'Service Unavailable - upstream overloaded',
                  url: 'https://127.0.0.1:19999/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode,
                  responseHeaders: {},
                  responseBody:
                    statusCode === 429
                      ? '{"error":{"type":"rate_limit_error","message":"Too many requests"}}'
                      : '{"error":{"type":"overloaded_error","message":"Upstream overloaded"}}',
                  isRetryable: true,
                });
                return {
                  stream: simulateReadableStream({
                    chunks: [{ type: 'error', error: apiErr }],
                  }),
                };
              },
            }),
        });
        let multiCaught: unknown;
        try {
          await multiGateway.generateText({
            tier: 'deep',
            scenario: 'creation',
            plane: 'capabilities',
            layer: 'worker',
            traceId: `tr_multi_rate_${statusCode}`,
            prompt: 'ping then fail',
            maxSteps: 4,
            tools: {
              ping: tool({
                description: 'Ping',
                inputSchema: jsonSchema({ type: 'object', properties: {} }),
                execute: async () => ({ pong: true }),
              }),
            },
          });
        } catch (err) {
          multiCaught = err;
        }
        expect(multiCaught).toBeInstanceOf(AiloraError);
        const multiErr = multiCaught as AiloraError;
        expect(multiErr.code).toBe('ERR_LLM_RATE_LIMIT');
        expect(multiErr.retryable).toBe(true);
        const partial = multiErr.details?.['partial_response_messages'] as
          ModelMessage[] | undefined;
        expect(Array.isArray(partial)).toBe(true);
        expect(JSON.stringify(partial)).toContain(step1CallId);
      }
    } finally {
      env.cleanup();
    }
  });

  it('aborts immediately without waiting full backoff when abortSignal fires during recovery sleep', async () => {
    const env = createTempEnv();
    try {
      const { run } = env.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'idem_abort_backoff',
          trace_id: 'tr_abort_backoff',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Abort during recovery backoff',
          intent: 'Abort cleanly while sleeping between retries.',
          acceptance_criteria: [],
          mode: 'react',
          agent_role: 'worker',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 2.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW,
      );

      const abortController = new AbortController();
      let generateCalls = 0;
      const fakeGateway = {
        isTierReady: () => true,
        resolveContextWindow: () => 128_000,
        generateText: async () => {
          generateCalls += 1;
          throw new AiloraError('ERR_LLM_TIMEOUT', 'transient stream idle timeout', {
            retryable: true,
            details: { timeout_phase: 'stream_idle' },
          });
        },
      } as unknown as ModelGateway;

      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const onClearLiveActivity = vi.fn(() => {
        // Schedule abort shortly after the catch block enters the 5_000ms recovery backoff.
        abortTimer = setTimeout(() => {
          abortController.abort('cancelled_during_backoff');
        }, 25);
        abortTimer.unref();
      });

      const adapter = new BuiltinGeneralWorkerAdapter();
      const startedAt = performance.now();
      let caught: unknown;
      try {
        await adapter.execute(makeWorkerSpec(run.id, 'Abort during recovery backoff'), {
          db: env.db,
          dataDir: env.dir,
          gateway: fakeGateway,
          approvalGate: env.approvalGate,
          abortSignal: abortController.signal,
          drainSteers: () => [],
          onClearLiveActivity,
          transientRecoveryBackoffMs: [5_000, 5_000],
        });
      } catch (err) {
        caught = err;
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
      }
      const elapsedMs = performance.now() - startedAt;

      expect(abortController.signal.aborted).toBe(true);
      expect(caught).toBeInstanceOf(AiloraError);
      const err = caught as AiloraError;
      expect(err.code).toBe('ERR_CANCELLED');
      expect(err.message).toContain('Aborted during transient recovery backoff');
      // Aborted immediately without waiting anywhere near the 5_000ms backoff.
      expect(elapsedMs).toBeLessThan(1_000);
      expect(generateCalls).toBe(1);
      expect(onClearLiveActivity).toHaveBeenCalledTimes(1);
    } finally {
      env.cleanup();
    }
  });

  it('preserves SQLite model_usage rows and keeps run_steps.step_index strictly contiguous with zero duplicates across mid-stream timeout and auto-resume', async () => {
    const env = createTempEnv();
    try {
      const { run } = env.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'idem_sqlite_usage_steps',
          trace_id: 'tr_sqlite_usage_steps',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'SQLite usage and run_steps integrity',
          intent: 'Write usage1.md, write usage2.md, recover mid-stream timeout, and finish.',
          acceptance_criteria: [],
          mode: 'react',
          agent_role: 'worker',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 2.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW,
      );
      const workspaceSubdir = `tasks/${run.id}`;
      mkdirSync(join(env.dir, workspaceSubdir), { recursive: true });

      let streamCalls = 0;
      const gateway = new ModelGateway({
        db: env.db,
        vault: env.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 1,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              streamCalls += 1;
              if (streamCalls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_sql_step1',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'usage1.md',
                          content: '# Usage 1\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 410, noCache: 410, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 41, text: 41, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              if (streamCalls === 2) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_sql_step2',
                        toolName: 'write',
                        input: JSON.stringify({
                          path: 'usage2.md',
                          content: '# Usage 2\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 520, noCache: 220, cacheRead: 300, cacheWrite: 0 },
                          outputTokens: { total: 52, text: 52, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              if (streamCalls === 3) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 'sql_timeout' },
                      { type: 'text-delta', id: 'sql_timeout', delta: 'uncommitted_stream_chunk' },
                      { type: 'error', error: makeStageTimeoutError('stream_idle', 25) },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_sql_finish',
                      toolName: 'send_message',
                      input: JSON.stringify({
                        to: 'main',
                        kind: 'done',
                        content: 'Completed usage1.md and usage2.md cleanly.',
                        deliverables: [
                          { kind: 'file', path: 'usage1.md' },
                          { kind: 'file', path: 'usage2.md' },
                        ],
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                      usage: {
                        inputTokens: { total: 630, noCache: 130, cacheRead: 500, cacheWrite: 0 },
                        outputTokens: { total: 33, text: 33, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      let pubCount = 0;
      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(makeWorkerSpec(run.id, 'SQLite usage and run_steps'), {
        db: env.db,
        dataDir: env.dir,
        gateway,
        approvalGate: env.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        transientRecoveryBackoffMs: [5, 10],
        deskBridge: {
          applyAvatarPack: () => ({ packId: 'p1', displayName: 'd1' }),
          publishBoard: () => ({ boardId: 'b1', libraryItemId: 'l1', slug: 's1' }),
          publishLibraryItem: (input) => {
            pubCount += 1;
            return {
              libraryItemId: `lib_sql_${pubCount}`,
              storagePath: `library/${input.sourcePath ?? 'item.md'}`,
            };
          },
          emitApprovalCard: () => undefined,
          flushEvents: () => undefined,
        },
      });

      expect(result.status).toBe('completed');
      expect(streamCalls).toBe(4);

      const usageRows = env.db
        .prepare(
          `SELECT run_id, layer, usage_scope, input_tokens, output_tokens, cache_read_tokens
             FROM model_usage
            WHERE run_id = ?
            ORDER BY rowid ASC`,
        )
        .all(run.id) as Array<{
        readonly run_id: string;
        readonly layer: string;
        readonly usage_scope: string;
        readonly input_tokens: number;
        readonly output_tokens: number;
        readonly cache_read_tokens: number;
      }>;
      expect(usageRows).toEqual([
        {
          run_id: run.id,
          layer: 'worker',
          usage_scope: 'worker',
          input_tokens: 410,
          output_tokens: 41,
          cache_read_tokens: 0,
        },
        {
          run_id: run.id,
          layer: 'worker',
          usage_scope: 'worker',
          input_tokens: 520,
          output_tokens: 52,
          cache_read_tokens: 300,
        },
        {
          run_id: run.id,
          layer: 'worker',
          usage_scope: 'worker',
          input_tokens: 630,
          output_tokens: 33,
          cache_read_tokens: 500,
        },
      ]);

      const stepRows = env.db
        .prepare(
          `SELECT step_index, capability, status
             FROM run_steps
            WHERE run_id = ?
            ORDER BY step_index ASC, rowid ASC`,
        )
        .all(run.id) as Array<{
        readonly step_index: number;
        readonly capability: string;
        readonly status: string;
      }>;
      expect(stepRows.length).toBeGreaterThanOrEqual(4);
      const stepIndices = stepRows.map((row) => row.step_index);
      expect(new Set(stepIndices).size).toBe(stepIndices.length);
      for (let i = 0; i < stepIndices.length; i += 1) {
        expect(stepIndices[i]).toBe(i);
        if (i > 0) {
          expect(stepIndices[i]!).toBeGreaterThan(stepIndices[i - 1]!);
        }
      }
      const duplicateStepIndexRow = env.db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM (
               SELECT step_index
                 FROM run_steps
                WHERE run_id = ?
                GROUP BY step_index
               HAVING COUNT(*) > 1
             )`,
        )
        .get(run.id) as { n: number };
      expect(duplicateStepIndexRow.n).toBe(0);
    } finally {
      env.cleanup();
    }
  });
});
