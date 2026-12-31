import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { classifyErrorDetails, type ModelRouteCandidate } from '../llm/catalog.js';
import {
  assertRunBudgetAvailable,
  estimatePayloadTokensUpperBound,
  readRepairCostGuard,
} from '../llm/gateway-budgets.js';
import {
  isAnthropicThinkingActive,
  resolveEffectiveToolChoice,
} from '../llm/gateway-stream-exec.js';
import { ModelGateway } from '../llm/index.js';
import { resolveBindingForCandidate } from '../llm/model-binding.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createTempVault() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-batch3-llm-'));
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-batch3-0001');
  vault.setSecret('cred://test_llm', 'sk-test-batch3-key', { namespace: 'model' });
  return { vault, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeDummyTool() {
  return {
    inspect_artifact: tool({
      description: 'Inspect a workspace artifact by relative path.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }) => ({ ok: true, path }),
    }),
  };
}

function seedRun(
  db: ReturnType<typeof openAiloraDatabase>,
  params: {
    readonly id: string;
    readonly maxCostUsd: number;
    readonly parentRunId?: string | null;
  },
) {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, parent_run_id, agent_role, idempotency_key, trace_id, title,
       mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
       created_at, updated_at
     ) VALUES (?, 'thread_main', ?, 'worker', ?, ?, 'Batch3 Budget Run',
               'react', 'running', 1, 8, ?, 60000, 'async', ?, ?)`,
  ).run(
    params.id,
    params.parentRunId ?? null,
    `ik_${params.id}`,
    `tr_${params.id}`,
    params.maxCostUsd,
    nowIso,
    nowIso,
  );
}

describe('Batch-3 Cluster 3: LLM Gateway Anthropic thinking tool_choice, repair_cost_guard null, and CJK budget estimation', () => {
  it('proactively downgrades toolChoice "required" -> "auto" for Anthropic extended, adaptive, and default thinking while preserving non-thinking & OpenAI routes', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const tv = createTempVault();
    try {
      const anthropicManualRoute: ModelRouteCandidate = {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5-20250929',
        credentialHandle: 'cred://test_llm',
        reasoningEffort: 'high',
        inputCostPer1M: 3,
        outputCostPer1M: 15,
        cacheReadCostPer1M: 0.3,
      };
      const anthropicAdaptiveRoute: ModelRouteCandidate = {
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-opus-4-6',
        credentialHandle: 'cred://test_llm',
        reasoningEffort: 'high',
        inputCostPer1M: 5,
        outputCostPer1M: 25,
        cacheReadCostPer1M: 0.5,
      };
      const anthropicOffRoute: ModelRouteCandidate = {
        ...anthropicManualRoute,
        reasoningEffort: 'off',
      };
      const openaiRoute: ModelRouteCandidate = {
        provider: 'openai',
        apiProtocol: 'openai_responses',
        modelId: 'gpt-5',
        credentialHandle: 'cred://test_llm',
        reasoningEffort: 'high',
        inputCostPer1M: 2,
        outputCostPer1M: 8,
      };

      // 1. Direct helper checks
      const manualBinding = resolveBindingForCandidate(anthropicManualRoute, 'creation')!;
      const adaptiveBinding = resolveBindingForCandidate(anthropicAdaptiveRoute, 'creation')!;
      const offBinding = resolveBindingForCandidate(anthropicOffRoute, 'creation')!;
      const openaiBinding = resolveBindingForCandidate(openaiRoute, 'creation')!;

      expect(
        isAnthropicThinkingActive(manualBinding, {
          anthropic: { thinking: { type: 'enabled', budgetTokens: 16_384 } },
        }),
      ).toBe(true);
      expect(
        isAnthropicThinkingActive(adaptiveBinding, {
          anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
        }),
      ).toBe(true);
      expect(
        isAnthropicThinkingActive(offBinding, {
          anthropic: { thinking: { type: 'disabled' } },
        }),
      ).toBe(false);
      expect(
        isAnthropicThinkingActive(openaiBinding, { openai: { reasoningEffort: 'high' } }),
      ).toBe(false);

      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'required',
          binding: manualBinding,
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 16_384 } } },
        }),
      ).toEqual({ toolChoice: 'auto', omitToolsForNoneFallback: false });

      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'required',
          binding: adaptiveBinding,
          providerOptions: { anthropic: { thinking: { type: 'adaptive' } } },
        }),
      ).toEqual({ toolChoice: 'auto', omitToolsForNoneFallback: false });

      // Anthropic thinking natively supports `tool_choice: none` (keeps tool prefix cache intact).
      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'none',
          binding: adaptiveBinding,
          providerOptions: { anthropic: { thinking: { type: 'adaptive' } } },
        }),
      ).toEqual({ toolChoice: 'none', omitToolsForNoneFallback: false });

      // Fallback after 400 tool_choice rejection on 'none' drops tools & toolChoice cleanly.
      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'none',
          binding: adaptiveBinding,
          providerOptions: { anthropic: { thinking: { type: 'adaptive' } } },
          stripFields: new Set(['tool_choice']),
        }),
      ).toEqual({ toolChoice: undefined, omitToolsForNoneFallback: true });

      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'required',
          binding: offBinding,
          providerOptions: { anthropic: { thinking: { type: 'disabled' } } },
        }),
      ).toEqual({ toolChoice: 'required', omitToolsForNoneFallback: false });

      expect(
        resolveEffectiveToolChoice({
          toolChoice: 'required',
          binding: openaiBinding,
          providerOptions: { openai: { reasoningEffort: 'high' } },
        }),
      ).toEqual({ toolChoice: 'required', omitToolsForNoneFallback: false });

      // 2. End-to-end ModelGateway: generateText (non-streaming), generateText (streaming transport), AND streamText
      const observedChoices: Array<{ path: string; toolChoice: unknown }> = [];
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: false,
        catalog: {
          deep: [anthropicAdaptiveRoute],
          balanced: [openaiRoute],
        },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            provider: route.provider,
            modelId: route.modelId,
            doGenerate: async (options) => {
              observedChoices.push({
                path: `gen:${route.provider}`,
                toolChoice: options.toolChoice,
              });
              if (options.toolChoice?.type === 'required') {
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_req_1',
                      toolName: 'inspect_artifact',
                      input: JSON.stringify({ path: 'README.md' }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: {
                    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [{ type: 'text', text: 'ok' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            },
            doStream: async (options) => {
              observedChoices.push({
                path: `stream:${route.provider}`,
                toolChoice: options.toolChoice,
              });
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'ok' },
                    { type: 'text-end', id: 't1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      const tools = makeDummyTool();
      await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_anth_gen',
        prompt: 'check',
        tools,
        toolChoice: 'required',
        maxSteps: 1,
      });

      const streamHandle = await gateway.streamText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'interaction',
        layer: 'main',
        traceId: 'tr_anth_stream',
        prompt: 'check',
        tools,
        toolChoice: 'required',
        maxSteps: 1,
      });
      let anthStreamText = '';
      for await (const chunk of streamHandle.textStream) {
        anthStreamText += chunk;
      }
      expect(anthStreamText).toBe('ok');
      await streamHandle.finalize();

      await gateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_openai_gen',
        prompt: 'check',
        tools,
        toolChoice: 'required',
        maxSteps: 1,
      });

      const noneStream = await gateway.streamText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'interaction',
        layer: 'main',
        traceId: 'tr_anth_none_stream',
        prompt: 'summarize without calling tools',
        tools,
        toolChoice: 'none',
        maxSteps: 1,
      });
      let noneStreamText = '';
      for await (const chunk of noneStream.textStream) {
        noneStreamText += chunk;
      }
      expect(noneStreamText).toBe('ok');
      await noneStream.finalize();

      expect(observedChoices).toEqual([
        { path: 'gen:anthropic', toolChoice: { type: 'auto' } },
        { path: 'stream:anthropic', toolChoice: { type: 'auto' } },
        { path: 'gen:openai', toolChoice: { type: 'required' } },
        { path: 'stream:anthropic', toolChoice: { type: 'none' } },
      ]);

      // Also verify generateText with streaming transport enabled (`useStreamingInGenerateText: true`)
      const streamingChoices: unknown[] = [];
      const streamingGateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: true,
        catalog: { deep: [anthropicManualRoute] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            provider: 'anthropic',
            modelId: anthropicManualRoute.modelId,
            doStream: async (options) => {
              streamingChoices.push(options.toolChoice);
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'ok' },
                    { type: 'text-end', id: 't1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 4, text: 4, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });
      await streamingGateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_anth_gen_stream',
        prompt: 'check',
        tools,
        toolChoice: 'required',
        maxSteps: 1,
      });
      expect(streamingChoices).toEqual([{ type: 'auto' }]);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('classifies HTTP 400 thinking + tool_choice conflict errors and auto-recovers on retry without persisting unfit field', async () => {
    // 1. Direct classifyErrorDetails checks
    const anthropicBodyErr = new APICallError({
      message: 'Bad Request',
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Thinking may not be enabled when tool_choice forces tool use.',
        },
      }),
      isRetryable: false,
    });
    const classified1 = classifyErrorDetails(anthropicBodyErr, 'tr_cls_1');
    expect(classified1.errorClass).toBe('invalid_request');
    expect(classified1.rejectedFieldHint).toBe('tool_choice');
    expect(classified1.error.details?.['reason']).toBe('thinking_tool_choice_conflict');

    const adaptiveMsgErr = new APICallError({
      message: "tool_choice 'any' is not supported with adaptive thinking",
      url: 'https://relay.example.com/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
    const classified2 = classifyErrorDetails(adaptiveMsgErr, 'tr_cls_2');
    expect(classified2.rejectedFieldHint).toBe('tool_choice');
    expect(classified2.error.details?.['reason']).toBe('thinking_tool_choice_conflict');

    // Unrelated thinking unsupported error still maps to reasoning_effort (no regression)
    const unsupportedThinkingErr = new APICallError({
      message: 'Unknown parameter: thinking is not supported',
      url: 'https://relay.example.com/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
    expect(classifyErrorDetails(unsupportedThinkingErr, 'tr_cls_3').rejectedFieldHint).toBe(
      'reasoning_effort',
    );

    // 2. End-to-end recovery when an openai_compatible relay rejects toolChoice:'required' with thinking
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const tv = createTempVault();
    try {
      const seenToolChoices: unknown[] = [];
      const relayRoute: ModelRouteCandidate = {
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'claude-sonnet-relay',
        credentialHandle: 'cred://test_llm',
        baseUrl: 'https://127.0.0.1:19999/v1',
        allowPrivateHost: true,
        inputCostPer1M: 3,
        outputCostPer1M: 15,
      };
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: false,
        catalog: { balanced: [relayRoute] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            provider: 'openai_compatible',
            modelId: relayRoute.modelId,
            doGenerate: async (options) => {
              seenToolChoices.push(options.toolChoice);
              if (options.toolChoice?.type === 'required') {
                throw new APICallError({
                  message: 'Thinking may not be enabled when tool_choice forces tool use',
                  url: 'https://127.0.0.1:19999/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              }
              return {
                content: [{ type: 'text', text: 'recovered-auto' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 15, noCache: 15, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const res = await gateway.generateText({
        tier: 'balanced',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_relay_400_recover',
        prompt: 'verify',
        tools: makeDummyTool(),
        toolChoice: 'required',
        maxSteps: 1,
      });
      expect(res.text).toBe('recovered-auto');
      expect(seenToolChoices).toEqual([{ type: 'required' }, { type: 'auto' }]);
      // 'tool_choice' must NOT be persisted into route-wide llm_unfit_fields.
      expect(readSystemMeta(db, SYSTEM_META_KEYS.llmUnfitFields)).toBeNull();

      // 3. End-to-end streamText recovery when a relay rejects toolChoice:'none' with thinking
      const streamAttempts: Array<{ toolChoice: unknown; toolCount: number }> = [];
      const noneStreamGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: { balanced: [relayRoute] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            provider: 'openai_compatible',
            modelId: relayRoute.modelId,
            doStream: async (options) => {
              streamAttempts.push({
                toolChoice: options.toolChoice,
                toolCount: options.tools?.length ?? 0,
              });
              if (options.toolChoice?.type === 'none') {
                throw new APICallError({
                  message: "tool_choice 'none' is incompatible with thinking",
                  url: 'https://127.0.0.1:19999/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'rescue-ok' },
                    { type: 'text-end', id: 't1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 3, text: 3, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });
      const noneHandle = await noneStreamGateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        layer: 'main',
        traceId: 'tr_relay_none_400_recover',
        prompt: 'reply without tools',
        tools: makeDummyTool(),
        toolChoice: 'none',
        maxSteps: 1,
      });
      let streamedText = '';
      for await (const chunk of noneHandle.textStream) {
        streamedText += chunk;
      }
      const noneFinal = await noneHandle.finalize();
      expect(streamedText).toBe('rescue-ok');
      expect(noneFinal.text).toBe('rescue-ok');
      expect(streamAttempts).toEqual([
        { toolChoice: { type: 'none' }, toolCount: 1 },
        { toolChoice: { type: 'auto' }, toolCount: 0 },
      ]);
      expect(readSystemMeta(db, SYSTEM_META_KEYS.llmUnfitFields)).toBeNull();
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('treats null / <=0 repair_cost_guard remaining_usd as unlimited while strictly enforcing finite positive caps', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const tv = createTempVault();
    try {
      const nowIso = new Date().toISOString();
      withImmediateTx(db, () => {
        seedRun(db, { id: 'run_unlim_null', maxCostUsd: 0 });
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES ('run_unlim_null', 'repair_cost_guard', ?, ?)`,
        ).run(JSON.stringify({ baseline_run_cost_usd: 0, remaining_usd: null }), nowIso);

        seedRun(db, { id: 'run_unlim_zero', maxCostUsd: 0 });
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES ('run_unlim_zero', 'repair_cost_guard', ?, ?)`,
        ).run(JSON.stringify({ baseline_run_cost_usd: 0, remaining_usd: 0 }), nowIso);

        seedRun(db, { id: 'run_finite_cap', maxCostUsd: 10 });
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES ('run_finite_cap', 'repair_cost_guard', ?, ?)`,
        ).run(JSON.stringify({ baseline_run_cost_usd: 0, remaining_usd: 0.05 }), nowIso);
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_finite_spent', 'run_finite_cap', 'capabilities', 'worker', 'fake', 'fake',
                     1000, 500, 0, 0, 0, 'miss', 10, 0.06, ?)`,
        ).run(nowIso);
      });

      // Null and <=0 guards must be treated as unlimited (skipped), NOT coerced to $0.
      expect(readRepairCostGuard(db, 'run_unlim_null')).toBeNull();
      expect(readRepairCostGuard(db, 'run_unlim_zero')).toBeNull();
      expect(() => assertRunBudgetAvailable(db, 'run_unlim_null', 'tr_unlim_1')).not.toThrow();
      expect(() => assertRunBudgetAvailable(db, 'run_unlim_zero', 'tr_unlim_2')).not.toThrow();

      // Finite positive guard with spend >= remaining_usd MUST fail closed strictly.
      const finiteGuard = readRepairCostGuard(db, 'run_finite_cap');
      expect(finiteGuard).not.toBeNull();
      expect(finiteGuard?.remainingUsd).toBe(0.05);
      expect(() => assertRunBudgetAvailable(db, 'run_finite_cap', 'tr_finite_1')).toThrow(
        /Repair retry budget exhausted/i,
      );

      // End-to-end ModelGateway call succeeds on unlimited run with remaining_usd: null
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: false,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'unlim-model',
              credentialHandle: 'cred://test_llm',
              baseUrl: 'https://127.0.0.1:19999/v1',
              allowPrivateHost: true,
              inputCostPer1M: 3,
              outputCostPer1M: 15,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: 'unlimited-ok' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
              warnings: [],
            }),
          }),
      });
      const res = await gateway.generateText({
        tier: 'balanced',
        plane: 'capabilities',
        traceId: 'tr_unlim_call',
        runId: 'run_unlim_null',
        prompt: 'continue unlimited repair',
        maxSteps: 1,
      });
      expect(res.text).toBe('unlimited-ok');
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('eliminates 3-5x CJK byte inflation and applies conservative warm cached-prefix pricing without relaxing hard max_cost_usd enforcement', async () => {
    // 1. Direct token estimation comparison against UTF-8 byte length on Chinese text
    const chinesePayload = {
      system: '你是一个严谨的工程助手。'.repeat(1_000), // 11,000 CJK chars = 33,000 UTF-8 bytes
      messages: [{ role: 'user', content: '请分析这份中文技术报告并给出修改建议。'.repeat(1_000) }], // 18,000 CJK chars = 54,000 UTF-8 bytes
    };
    const rawUtf8Bytes = Buffer.byteLength(JSON.stringify(chinesePayload), 'utf8');
    const estimatedTokens = estimatePayloadTokensUpperBound(chinesePayload);
    expect(rawUtf8Bytes).toBeGreaterThan(85_000);
    // Character-based CJK estimate (~29k * 1.15 ≈ 33.4k + overhead) is < 45% of raw UTF-8 bytes!
    expect(estimatedTokens).toBeLessThan(rawUtf8Bytes * 0.45);
    expect(estimatedTokens).toBeGreaterThan(29_000);

    // 2. End-to-end warm Chinese long-context run with ample remaining budget ($0.20 remaining):
    //    Old Buffer.byteLength + uncached pricing estimated ~$0.27+ and killed the run prematurely.
    //    New estimator + 75% warm cached prefix pricing estimates ~$0.04 and allows execution cleanly.
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const tv = createTempVault();
    try {
      const nowIso = new Date().toISOString();
      withImmediateTx(db, () => {
        seedRun(db, { id: 'run_cjk_warm', maxCostUsd: 0.25 });
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_cjk_prior', 'run_cjk_warm', 'capabilities', 'worker', 'anthropic', 'claude-sonnet-4-5-20250929',
                     30000, 500, 0, 0, 0, 'miss', 100, 0.05, ?)`,
        ).run(nowIso);

        // Truly over-budget cold run ($0.01 budget vs ~33k uncached CJK input @ $3/1M ≈ $0.10)
        seedRun(db, { id: 'run_cjk_overbudget', maxCostUsd: 0.01 });
      });

      const longChineseSystem = '这是固定的系统提示词和项目上下文说明文档。'.repeat(700); // ~13,300 CJK chars (~40 KB UTF-8)
      const longChinesePriorMsg = '上一轮工作已经完成了架构梳理和核心代码编写。'.repeat(800); // ~16,000 CJK chars (~48 KB UTF-8)
      const warmMessages: ModelMessage[] = [
        { role: 'user', content: longChinesePriorMsg },
        { role: 'assistant', content: '已完成第一步检查，准备继续。' },
        { role: 'user', content: '请继续完成最终总结。' },
      ];

      let modelCalls = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: false,
        catalog: {
          balanced: [
            {
              provider: 'anthropic',
              apiProtocol: 'anthropic_messages',
              modelId: 'claude-sonnet-4-5-20250929',
              credentialHandle: 'cred://test_llm',
              reasoningEffort: 'off',
              capabilities: { promptCaching: true },
              inputCostPer1M: 3,
              outputCostPer1M: 15,
              cacheReadCostPer1M: 0.3,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            provider: 'anthropic',
            modelId: 'claude-sonnet-4-5-20250929',
            doGenerate: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_cjk_1',
                      toolName: 'read_cn',
                      input: JSON.stringify({ file: 'report.md' }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: {
                      total: 32_000,
                      noCache: 4_000,
                      cacheRead: 28_000,
                      cacheWrite: 0,
                    },
                    outputTokens: { total: 200, text: 200, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [{ type: 'text', text: '中文长上下文多步执行成功' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 42_000, noCache: 10_000, cacheRead: 32_000, cacheWrite: 0 },
                  outputTokens: { total: 150, text: 150, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const readCnTool = {
        read_cn: tool({
          description: 'Read a Chinese markdown report',
          inputSchema: z.object({ file: z.string() }),
          // Returns 8,000 CJK chars (24,000 UTF-8 bytes) — must NOT trigger premature stopCondition!
          execute: async () => ({ content: '中文工具输出内容测试。'.repeat(800) }),
        }),
      };

      const warmRes = await gateway.generateText({
        tier: 'balanced',
        plane: 'capabilities',
        traceId: 'tr_cjk_warm_ok',
        runId: 'run_cjk_warm',
        system: longChineseSystem,
        messages: warmMessages,
        tools: readCnTool,
        maxSteps: 4,
      });
      expect(modelCalls).toBe(2);
      expect(warmRes.text).toBe('中文长上下文多步执行成功');

      // Truly over-budget request ($0.01 cap vs ~33k uncached CJK input ≈ $0.10) MUST fail closed!
      await expect(
        gateway.generateText({
          tier: 'balanced',
          plane: 'capabilities',
          traceId: 'tr_cjk_overbudget_fail',
          runId: 'run_cjk_overbudget',
          system: longChineseSystem,
          messages: [{ role: 'user', content: longChinesePriorMsg }],
          maxSteps: 1,
        }),
      ).rejects.toMatchObject({
        code: 'ERR_CONFLICT',
        details: expect.objectContaining({ reason: 'run_budget_exceeded' }),
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});
