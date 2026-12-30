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
        maxAttemptsPerRoute: 3,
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
                          publish_to_collection: true,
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
              // Call 3: resumed round starts with Step 1's assistant+tool messages intact and calls finish.
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_finish_notes',
                      toolName: 'finish',
                      input: JSON.stringify({
                        summary: 'notes.md has been created.',
                        deliverable_paths: ['notes.md'],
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

      // Step 1 tool executed strictly ONCE (no replay, no duplicate write or library publish).
      expect(publishLibraryItem).toHaveBeenCalledTimes(1);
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
        await expect(
          adapter.execute(makeWorkerSpec(run.id), {
            db: env.db,
            dataDir: env.dir,
            gateway: fakeGateway,
            approvalGate: env.approvalGate,
            abortSignal: abortController.signal,
            drainSteers: () => [],
            onClearLiveActivity: onClear,
            transientRecoveryBackoffMs: [5, 5],
          }),
        ).rejects.toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
        expect(calls).toBe(1);
        expect(onClear).toHaveBeenCalledTimes(1);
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
                            publish_to_collection: true,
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
                          publish_to_collection: true,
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
        expect(publishLibraryItem).toHaveBeenCalledTimes(2);
        expect(publishedPaths).toEqual([
          `${workspaceSubdir}/step1.md`,
          `${workspaceSubdir}/step2.md`,
        ]);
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
});
