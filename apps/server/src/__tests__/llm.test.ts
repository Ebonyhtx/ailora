import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APICallError,
  Output,
  asSchema,
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
} from 'ai';
import { MockEmbeddingModelV4, MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import {
  AiloraError,
  MainTurnResponseSchema,
  ManagePluginInputSchema,
  PluginNameSchema,
} from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { createOpenAI } from '@ai-sdk/openai';
import {
  ModelGateway,
  TransportTextProjector,
  completeMissingToolResults,
  compactPromptCacheToolInputHistory,
  applyProviderCacheHints,
  buildPrefixStablePrompt,
  buildProviderOptionsForRoute,
  compileProvidersV2ToStudio,
  createLanguageModelForRoute,
  createLanguageModelWithSecret,
  createResponseHeaderTimeoutFetch,
  DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS,
  DEFAULT_LLM_RESPONSE_HEADER_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  resolveResponseHeaderTimeoutMs,
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxBytes,
  resolveStreamMaxDurationMs,
  estimateCostUsd,
  extractThinkBlocks,
  inferModelCapabilities,
  normalizeAssistantReasoningParts,
  profileToCandidate,
  resolveApiProtocol,
  safeSliceUtf8Bytes,
  sanitizeMessagesForCrossProtocolSwitch,
  projectTransportText,
  ProvidersConfigV2Schema,
  synthesizeProvidersV2FromStudio,
  validateProvidersV2Payload,
  wrapOpenAICompatibleRawToolInput,
  type ModelRouteCandidate,
  type TierCatalog,
} from '../llm/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { classifyErrorDetails } from '../llm/catalog.js';
import { resolveScenarioBindings } from '../llm/model-binding.js';
import { AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';

function createTempVault(masterKey = 'test-vault-master-key-1234') {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-llm-vault-'));
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create(masterKey);
  return {
    dir,
    redactor,
    vault,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('apps/server LLM prefix cache & OTel privacy adapter', () => {
  it('keeps immutable prompt prefix hash identical across volatile turn context changes', () => {
    const turn1 = buildPrefixStablePrompt({
      systemContract: 'Be calm and concise.',
      characterPersona: 'Ailora desk companion',
      toolSchemasJson: '{"tools":["search"]}',
      pinnedCoreMemory: 'User prefers paper-like quiet UI.',
      localDate: '2026-12-12',
      archivalClaims: ['Claim A'],
      recentTurnsText: 'Hi Ailora',
    });
    const turn2 = buildPrefixStablePrompt({
      systemContract: 'Be calm and concise.',
      characterPersona: 'Ailora desk companion',
      toolSchemasJson: '{"tools":["search"]}',
      pinnedCoreMemory: 'User prefers paper-like quiet UI.',
      localDate: '2026-12-13',
      archivalClaims: ['Claim B', 'Claim C'],
      recentTurnsText: 'New message turn',
    });

    expect(turn1.prefixSha256).toBe(turn2.prefixSha256);
    expect(turn1.dynamicSuffix).not.toBe(turn2.dynamicSuffix);
  });

  it('keeps the static self-handbook in the prefix while generated self-manifest stays in the suffix', () => {
    const base = {
      systemContract: AILORA_SELF_HANDBOOK,
      characterPersona: 'Ailora desk companion',
      toolSchemasJson: '{"tools":["present_media","delegate_worker"]}',
      pinnedCoreMemory: 'User prefers quiet mornings.',
    };
    const turn1 = buildPrefixStablePrompt({
      ...base,
      localDate: '2026-12-15',
      activeRunDelta: '<self_manifest handbook_version="1.0.1">avatar_mode=preset</self_manifest>',
      archivalClaims: ['Claim A'],
    });
    const turn2 = buildPrefixStablePrompt({
      ...base,
      localDate: '2026-12-16',
      activeRunDelta:
        '<self_manifest handbook_version="1.0.1">avatar_mode=custom_file</self_manifest>\napps: [b_1] 静心清单',
      archivalClaims: ['Claim B', 'Claim C'],
    });

    expect(turn1.prefixSha256).toBe(turn2.prefixSha256);
    expect(turn1.immutablePrefix).toContain(AILORA_SELF_HANDBOOK);
    expect(turn1.immutablePrefix).not.toContain('avatar_mode=');
    expect(turn1.immutablePrefix).not.toContain('<self_manifest handbook_version');
    expect(turn1.dynamicSuffix).toContain('<self_manifest');
    expect(turn2.dynamicSuffix).toContain('avatar_mode=custom_file');
    expect(turn1.dynamicSuffix).not.toBe(turn2.dynamicSuffix);
  });
});

describe('apps/server ModelGateway billing, fallback & SSRF guards', () => {
  it('writes single-authority model_usage rows and fails over retryable and auth failures', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const catalog: TierCatalog = {
        balanced: [
          {
            provider: 'openai',
            modelId: 'primary-model',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 1.0,
            outputCostPer1M: 2.0,
            cacheReadCostPer1M: 0.25,
          },
          {
            provider: 'anthropic',
            modelId: 'fallback-model',
            credentialHandle: 'cred://anthropic',
            inputCostPer1M: 1.0,
            outputCostPer1M: 2.0,
          },
        ],
        fast_cheap: [
          {
            provider: 'openai',
            modelId: 'auth-fail-model',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.5,
            outputCostPer1M: 1.0,
          },
          {
            provider: 'anthropic',
            modelId: 'never-reached-fallback',
            credentialHandle: 'cred://anthropic',
            inputCostPer1M: 0.5,
            outputCostPer1M: 1.0,
          },
        ],
        embedding: [
          {
            provider: 'openai',
            modelId: 'embed-768',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.1,
            outputCostPer1M: 0,
          },
        ],
      };

      let primaryCalls = 0;
      let fallbackCalls = 0;
      let authFallbackCalls = 0;

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
        rateLimitBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) => {
          if (route.modelId === 'primary-model') {
            return new MockLanguageModelV4({
              doGenerate: async () => {
                primaryCalls += 1;
                throw new APICallError({
                  message: 'rate limit',
                  url: 'https://api.openai.com/v1/chat',
                  requestBodyValues: {},
                  statusCode: 429,
                  isRetryable: true,
                });
              },
            });
          }
          if (route.modelId === 'fallback-model') {
            return new MockLanguageModelV4({
              doGenerate: async () => {
                fallbackCalls += 1;
                return {
                  content: [{ type: 'text', text: 'Recovered calmly.' }],
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 1000, noCache: 600, cacheRead: 400, cacheWrite: 0 },
                    outputTokens: { total: 200, text: 200, reasoning: 0 },
                  },
                  warnings: [],
                };
              },
              doStream: async () => ({
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'Stream ' },
                    { type: 'text-delta', id: 't1', delta: 'done.' },
                    { type: 'text-end', id: 't1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 50, text: 50, reasoning: 0 },
                      },
                    },
                  ],
                }),
              }),
            });
          }
          if (route.modelId === 'auth-fail-model') {
            return new MockLanguageModelV4({
              doGenerate: async () => {
                throw new APICallError({
                  message: 'invalid api key',
                  url: 'https://api.openai.com/v1/chat',
                  requestBodyValues: {},
                  statusCode: 401,
                  isRetryable: false,
                });
              },
            });
          }
          return new MockLanguageModelV4({
            doGenerate: async () => {
              authFallbackCalls += 1;
              return {
                content: [{ type: 'text', text: 'Recovered from auth failure.' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
              };
            },
          });
        },
        resolveEmbeddingModel: () =>
          new MockEmbeddingModelV4({
            doEmbed: async () => ({
              embeddings: [[0.1, 0.2, 0.3]],
              usage: { tokens: 12 },
              warnings: [],
            }),
          }),
      });

      const genRes = await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-gen-1',
        prompt: 'Status check',
      });
      expect(primaryCalls).toBe(2);
      expect(fallbackCalls).toBe(1);
      expect(genRes.text).toBe('Recovered calmly.');
      expect(genRes.provider).toBe('anthropic');
      expect(genRes.cacheReadTokens).toBe(400);

      const authFallbackRes = await gateway.generateText({
        tier: 'fast_cheap',
        plane: 'steward',
        traceId: 'tr-auth-err',
        prompt: 'Summarize',
      });
      expect(authFallbackRes.text).toBe('Recovered from auth failure.');
      expect(authFallbackRes.provider).toBe('anthropic');
      expect(authFallbackCalls).toBe(1);

      // Stream & embed usage persistence
      const singleStreamGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [catalog.balanced![1]!],
          ...(catalog.embedding !== undefined ? { embedding: catalog.embedding } : {}),
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => ({
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 's1' },
                  { type: 'text-delta', id: 's1', delta: 'Quiet ' },
                  { type: 'text-delta', id: 's1', delta: 'stream' },
                  { type: 'text-end', id: 's1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 200, noCache: 200, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 40, text: 40, reasoning: 0 },
                    },
                  },
                ],
              }),
            }),
          }),
        resolveEmbeddingModel: () =>
          new MockEmbeddingModelV4({
            doEmbed: async () => ({
              embeddings: [[0.25, 0.5, 0.75]],
              usage: { tokens: 24 },
              warnings: [],
            }),
          }),
      });

      const streamHandle = await singleStreamGateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-stream-1',
        prompt: 'Say hi',
      });
      let streamed = '';
      for await (const delta of streamHandle.textStream) {
        streamed += delta;
      }
      expect(streamed).toBe('Quiet stream');
      const finalStream = await streamHandle.finalize();
      expect(finalStream.outputTokens).toBe(40);

      const emb = await singleStreamGateway.embed({
        plane: 'steward',
        traceId: 'tr-emb-1',
        value: 'remember cotton paper theme',
      });
      expect(emb.embedding).toEqual([0.25, 0.5, 0.75]);

      const summary = gateway.getUsageSummary();
      expect(summary.length).toBe(3);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('fails over across billing/auth routes including Chinese balance errors and stream pre-output failures', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const catalog: TierCatalog = {
        balanced: [
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'billing-model',
            credentialHandle: 'cred://billing',
            baseUrl: 'https://billing.example.com/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'billing-model-2',
            credentialHandle: 'cred://billing',
            baseUrl: 'https://billing.example.com/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
          {
            provider: 'anthropic',
            modelId: 'backup-model',
            credentialHandle: 'cred://backup',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
        embedding: [
          {
            provider: 'openai',
            modelId: 'embed-768',
            credentialHandle: 'cred://backup',
            inputCostPer1M: 0.1,
            outputCostPer1M: 0,
          },
        ],
      };

      let billingGenerateCalls = 0;
      let billingSiblingCalls = 0;
      let backupGenerateCalls = 0;
      let billingStreamCalls = 0;
      let backupStreamCalls = 0;

      const resolveLanguageModel = (route: { modelId: string }) => {
        if (route.modelId === 'billing-model' || route.modelId === 'billing-model-2') {
          return new MockLanguageModelV4({
            doGenerate: async () => {
              if (route.modelId === 'billing-model-2') {
                billingSiblingCalls += 1;
              } else {
                billingGenerateCalls += 1;
              }
              throw new APICallError({
                message: '账户余额不足，请充值后再试',
                url: 'https://billing.example.com/v1/chat/completions',
                requestBodyValues: {},
                isRetryable: false,
              });
            },
            doStream: async () => {
              if (route.modelId === 'billing-model-2') {
                billingSiblingCalls += 1;
              } else {
                billingStreamCalls += 1;
              }
              throw new APICallError({
                message: 'insufficient balance',
                url: 'https://billing.example.com/v1/chat/completions',
                requestBodyValues: {},
                statusCode: 402,
                isRetryable: false,
              });
            },
          });
        }
        return new MockLanguageModelV4({
          doGenerate: async () => {
            backupGenerateCalls += 1;
            return {
              content: [{ type: 'text', text: '后备路线回复' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            };
          },
          doStream: async () => {
            backupStreamCalls += 1;
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 'bk1' },
                  { type: 'text-delta', id: 'bk1', delta: '后备流式回复' },
                  { type: 'text-end', id: 'bk1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 6, text: 6, reasoning: 0 },
                    },
                  },
                ],
              }),
            };
          },
        });
      };
      const resolveEmbeddingModel = () =>
        new MockEmbeddingModelV4({
          doEmbed: async () => ({
            embeddings: [[0.1, 0.2, 0.3]],
            usage: { tokens: 1 },
            warnings: [],
          }),
        });

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel,
        resolveEmbeddingModel,
      });

      const first = await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-billing-gen-1',
        prompt: 'hello',
      });
      expect(first.text).toBe('后备路线回复');
      expect(first.provider).toBe('anthropic');
      expect(billingGenerateCalls).toBe(1);
      expect(billingSiblingCalls).toBe(0);
      expect(backupGenerateCalls).toBe(1);

      // Billing routes are cooled down and skipped on the next request.
      const second = await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-billing-gen-2',
        prompt: 'hello again',
      });
      expect(second.provider).toBe('anthropic');
      expect(billingGenerateCalls).toBe(1);
      expect(billingSiblingCalls).toBe(0);
      expect(backupGenerateCalls).toBe(2);

      // A fresh gateway has no cooldown yet: the stream error arrives before any visible token
      // and must transparently fail over to the next configured route.
      const streamGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel,
        resolveEmbeddingModel,
      });
      const handle = await streamGateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-billing-stream',
        prompt: 'hello stream',
      });
      let streamed = '';
      for await (const delta of handle.textStream) streamed += delta;
      const finalized = await handle.finalize();
      expect(streamed).toBe('后备流式回复');
      expect(handle.provider).toBe('anthropic');
      expect(finalized.provider).toBe('anthropic');
      expect(finalized.model).toBe('backup-model');
      expect(billingStreamCalls).toBe(1);
      expect(billingSiblingCalls).toBe(0);
      expect(backupStreamCalls).toBe(1);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('still tries already-cooled candidate routes when every candidate is cooling', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const catalog: TierCatalog = {
        balanced: [
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'cool-a',
            credentialHandle: 'cred://cool-a',
            baseUrl: 'https://cool-a.example.com/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'cool-b',
            credentialHandle: 'cred://cool-b',
            baseUrl: 'https://cool-b.example.com/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
      };
      let failB = true;
      let bCalls = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 1,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              if (route.modelId === 'cool-b') {
                bCalls += 1;
                if (!failB) {
                  return {
                    content: [{ type: 'text', text: '后备已恢复' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                  };
                }
              }
              throw new APICallError({
                message: 'rate limit',
                url: `https://${route.modelId}.example.com/v1/chat`,
                requestBodyValues: {},
                statusCode: 429,
                isRetryable: true,
              });
            },
          }),
      });

      await expect(
        gateway.generateText({
          tier: 'balanced',
          plane: 'interaction',
          traceId: 'tr-cool-1',
          prompt: 'first',
        }),
      ).rejects.toBeInstanceOf(AiloraError);
      expect(bCalls).toBe(1);

      failB = false;
      const recovered = await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-cool-2',
        prompt: 'second',
      });
      expect(recovered.text).toBe('后备已恢复');
      expect(bCalls).toBe(2);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('fails over async provider stream error parts with tools/onStepFinish and enforces activity guards', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      };
      const makeCatalog = (tag: string): TierCatalog => ({
        balanced: [
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: `primary-${tag}`,
            credentialHandle: `cred://primary-${tag}`,
            baseUrl: `https://primary-${tag}.example.com/v1`,
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: `backup-${tag}`,
            credentialHandle: `cred://backup-${tag}`,
            baseUrl: `https://backup-${tag}.example.com/v4`,
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
      });
      const toolSet = {
        echo: tool({
          description: 'Echo',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { msg: { type: 'string' } },
            required: ['msg'],
          }),
          execute: async () => ({ ok: true }),
        }),
      };

      for (const status of [402, 401] as const) {
        let primaryCalls = 0;
        let backupCalls = 0;
        const gateway = new ModelGateway({
          db,
          vault: tv.vault,
          catalog: makeCatalog(`err-${status}`),
          baseBackoffMs: 1,
          maxAttemptsPerRoute: 2,
          resolveLanguageModel: (route) => {
            if (route.modelId.startsWith('primary-')) {
              return new MockLanguageModelV4({
                doStream: async () => {
                  primaryCalls += 1;
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'error',
                          error: new APICallError({
                            message: status === 402 ? 'insufficient balance' : 'invalid api key',
                            url: 'https://primary.example.com/v1/chat/completions',
                            requestBodyValues: {},
                            statusCode: status,
                            isRetryable: false,
                          }),
                        },
                      ],
                    }),
                  };
                },
              });
            }
            return new MockLanguageModelV4({
              doStream: async () => {
                backupCalls += 1;
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 'bk' },
                      { type: 'text-delta', id: 'bk', delta: `备用线路 ${status}` },
                      { type: 'text-end', id: 'bk' },
                      {
                        type: 'finish',
                        finishReason: { unified: 'stop', raw: 'stop' },
                        usage,
                      },
                    ],
                  }),
                };
              },
            });
          },
        });
        const handle = await gateway.streamText({
          tier: 'balanced',
          plane: 'interaction',
          traceId: `tr-async-err-${status}`,
          prompt: 'hello',
          tools: toolSet,
          onStepFinish: () => {},
        });
        let streamed = '';
        for await (const delta of handle.textStream) streamed += delta;
        const finalized = await handle.finalize();
        expect(streamed, `status ${status}`).toBe(`备用线路 ${status}`);
        expect(finalized.model, `status ${status}`).toBe(`backup-err-${status}`);
        expect(primaryCalls, `status ${status}`).toBe(1);
        expect(backupCalls, `status ${status}`).toBe(1);
      }

      // A pre-output 400 rejected-field error still retries the same route after field stripping,
      // even when the interaction path passes tools and onStepFinish.
      let primary400Calls = 0;
      let backup400Calls = 0;
      const gateway400 = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: makeCatalog('400'),
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) => {
          if (route.modelId.startsWith('primary-')) {
            return new MockLanguageModelV4({
              doStream: async () => {
                primary400Calls += 1;
                if (primary400Calls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'error',
                          error: new APICallError({
                            message:
                              'Unsupported parameter: reasoning_effort is not supported with this model',
                            url: 'https://primary-400.example.com/v1/chat/completions',
                            requestBodyValues: {},
                            statusCode: 400,
                            isRetryable: false,
                          }),
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 'p1' },
                      { type: 'text-delta', id: 'p1', delta: '字段已修正' },
                      { type: 'text-end', id: 'p1' },
                      {
                        type: 'finish',
                        finishReason: { unified: 'stop', raw: 'stop' },
                        usage,
                      },
                    ],
                  }),
                };
              },
            });
          }
          return new MockLanguageModelV4({
            doStream: async () => {
              backup400Calls += 1;
              return { stream: simulateReadableStream({ chunks: [] }) };
            },
          });
        },
      });
      const handle400 = await gateway400.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-async-400',
        prompt: 'hello',
        tools: toolSet,
        onStepFinish: () => {},
      });
      let streamed400 = '';
      for await (const delta of handle400.textStream) streamed400 += delta;
      await handle400.finalize();
      expect(streamed400).toBe('字段已修正');
      expect(primary400Calls).toBe(2);
      expect(backup400Calls).toBe(0);

      // No failover once visible text has been emitted.
      let textPrimaryCalls = 0;
      let textBackupCalls = 0;
      const textGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: makeCatalog('text'),
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) => {
          if (route.modelId.startsWith('primary-')) {
            return new MockLanguageModelV4({
              doStream: async () => {
                textPrimaryCalls += 1;
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-start', id: 'p2' },
                      { type: 'text-delta', id: 'p2', delta: '已经开始输出' },
                      {
                        type: 'error',
                        error: new APICallError({
                          message: 'insufficient balance',
                          url: 'https://primary-text.example.com/v1/chat/completions',
                          requestBodyValues: {},
                          statusCode: 402,
                          isRetryable: false,
                        }),
                      },
                    ],
                  }),
                };
              },
            });
          }
          return new MockLanguageModelV4({
            doStream: async () => {
              textBackupCalls += 1;
              return { stream: simulateReadableStream({ chunks: [] }) };
            },
          });
        },
      });
      const textHandle = await textGateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-async-text',
        prompt: 'hello',
        tools: toolSet,
        onStepFinish: () => {},
      });
      let emittedText = '';
      let textFailed = false;
      try {
        for await (const delta of textHandle.textStream) emittedText += delta;
      } catch {
        textFailed = true;
      }
      expect(textFailed).toBe(true);
      expect(emittedText).toContain('已经开始输出');
      expect(textPrimaryCalls).toBe(1);
      expect(textBackupCalls).toBe(0);

      // No failover after tool execution has started/completed.
      let toolPrimaryCalls = 0;
      let toolBackupCalls = 0;
      let toolRuns = 0;
      let toolRunsAtStart = -1;
      const toolStarts: Array<{ toolName: string; input?: unknown }> = [];
      const toolGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: makeCatalog('tool'),
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) => {
          if (route.modelId.startsWith('primary-')) {
            return new MockLanguageModelV4({
              doStream: async () => {
                toolPrimaryCalls += 1;
                if (toolPrimaryCalls === 1) {
                  return {
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallId: 'tc_echo',
                          toolName: 'echo',
                          input: JSON.stringify({ msg: 'hi' }),
                        },
                        {
                          type: 'finish',
                          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                          usage,
                        },
                      ],
                    }),
                  };
                }
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'error',
                        error: new APICallError({
                          message: 'invalid api key',
                          url: 'https://primary-tool.example.com/v1/chat/completions',
                          requestBodyValues: {},
                          statusCode: 401,
                          isRetryable: false,
                        }),
                      },
                    ],
                  }),
                };
              },
            });
          }
          return new MockLanguageModelV4({
            doStream: async () => {
              toolBackupCalls += 1;
              return { stream: simulateReadableStream({ chunks: [] }) };
            },
          });
        },
      });
      const toolHandle = await toolGateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-async-tool',
        prompt: 'hello',
        onToolExecutionStart: (info) => {
          toolRunsAtStart = toolRuns;
          toolStarts.push({
            toolName: info.toolName,
            ...(info.input !== undefined ? { input: info.input } : {}),
          });
        },
        tools: {
          echo: tool({
            description: 'Echo',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { msg: { type: 'string' } },
              required: ['msg'],
            }),
            execute: async () => {
              toolRuns += 1;
              return { ok: true };
            },
          }),
        },
        onStepFinish: () => {},
      });
      let toolStreamed = '';
      let toolFailed = false;
      try {
        for await (const delta of toolHandle.textStream) toolStreamed += delta;
      } catch {
        toolFailed = true;
      }
      expect(toolStreamed).toBe('');
      expect(toolFailed).toBe(true);
      expect(toolRuns).toBe(1);
      expect(toolStarts).toEqual([{ toolName: 'echo', input: { msg: 'hi' } }]);
      expect(toolRunsAtStart).toBe(0);
      expect(toolPrimaryCalls).toBe(2);
      expect(toolBackupCalls).toBe(0);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('retries a pre-output stream rate limit on the same route before failing over', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const catalog: TierCatalog = {
        balanced: [
          {
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'stream-retry-model',
            credentialHandle: 'cred://stream-retry',
            baseUrl: 'https://stream-retry.example.com/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
      };
      const usage = {
        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 20, text: 20, reasoning: 0 },
      };
      let streamCalls = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
        rateLimitBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              streamCalls += 1;
              if (streamCalls === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'error',
                        error: new APICallError({
                          message: 'rate limit',
                          url: 'https://stream-retry.example.com/v1/chat/completions',
                          requestBodyValues: {},
                          statusCode: 429,
                          isRetryable: true,
                        }),
                      },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 'r1' },
                    { type: 'text-delta', id: 'r1', delta: '重试成功' },
                    { type: 'text-end', id: 'r1' },
                    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
                  ],
                }),
              };
            },
          }),
      });

      const handle = await gateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr-stream-retry',
        prompt: 'hello stream retry',
      });
      let streamed = '';
      for await (const delta of handle.textStream) streamed += delta;
      const finalized = await handle.finalize();
      expect(streamed).toBe('重试成功');
      expect(finalized.text).toBe('重试成功');
      expect(streamCalls).toBe(2);
      expect(handle.model).toBe('stream-retry-model');
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('aborts a provider wait for response headers after the configured timeout without cutting normal responses', async () => {
    let requestAborted = false;
    const server = http.createServer((req, res) => {
      req.on('close', () => {
        if (!res.writableEnded) requestAborted = true;
      });
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('late');
          }
        }, 700).unref();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected port');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      // Generous windows: scheduler contention under parallel vitest workers must not turn
      // an immediate local response into a spurious header timeout.
      const fastFetch = createResponseHeaderTimeoutFetch(150);
      const normal = await fastFetch(`${base}/ok`);
      expect(await normal.text()).toBe('ok');

      const started = Date.now();
      await expect(fastFetch(`${base}/slow`)).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      expect(Date.now() - started).toBeLessThan(650);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(requestAborted).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps streaming response bodies alive after headers and honors external abort signals', async () => {
    let abortedRequest = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('part1');
        const timer = setTimeout(() => res.end('part2'), 300);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      const interval = setInterval(() => res.write('x'), 20);
      const timer = setTimeout(() => {
        clearInterval(interval);
        if (!res.writableEnded) res.end();
      }, 2_000);
      timer.unref();
      res.on('close', () => {
        clearInterval(interval);
        clearTimeout(timer);
        if (!res.writableEnded) abortedRequest = true;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected port');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      // Headers arrive immediately, so the 150ms timer is cleared and a 300ms body still
      // streams to completion; the threshold leaves ample scheduler-jitter headroom.
      const fastFetch = createResponseHeaderTimeoutFetch(150);
      const streamed = await fastFetch(`${base}/stream`);
      expect(await streamed.text()).toBe('part1part2');

      // A caller abort after headers still cancels the in-flight response body.
      const controller = new AbortController();
      const response = await fastFetch(`${base}/long`, { signal: controller.signal });
      controller.abort();
      await expect(response.text()).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(abortedRequest).toBe(true);

      // An already-aborted caller signal rejects before sending a request.
      const aborted = new AbortController();
      aborted.abort();
      await expect(fastFetch(`${base}/stream`, { signal: aborted.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('wires two-phase timeouts, provider/model overrides, stage telemetry, and A04 failure surfacing (ADR-0087)', async () => {
    expect(DEFAULT_LLM_RESPONSE_HEADER_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
    expect(resolveResponseHeaderTimeoutMs()).toBe(300_000);
    expect(resolveStreamIdleTimeoutMs()).toBe(300_000);
    expect(resolveResponseHeaderTimeoutMs(40)).toBe(40);
    expect(
      resolveResponseHeaderTimeoutMs(undefined, {
        defaultMs: DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS,
      }),
    ).toBe(60_000);

    const prevHeader = process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'];
    const prevIdle = process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
    try {
      process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'] = '50';
      expect(resolveResponseHeaderTimeoutMs()).toBe(1_000);
      process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'] = '9999999';
      expect(resolveResponseHeaderTimeoutMs()).toBe(600_000);
      // Route-level override takes precedence over env while staying clamped.
      expect(resolveResponseHeaderTimeoutMs(undefined, { routeTimeoutMs: 180_000 })).toBe(180_000);

      process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'] = '25';
      expect(resolveStreamIdleTimeoutMs()).toBe(1_000);
      process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'] = '1200000';
      expect(resolveStreamIdleTimeoutMs()).toBe(600_000);
      expect(resolveStreamIdleTimeoutMs(undefined, { routeTimeoutMs: 240_000 })).toBe(240_000);
      expect(resolveStreamMaxDurationMs(0.5)).toBe(1);
      expect(resolveStreamMaxBytes(0.5)).toBe(1);
      expect(resolveStreamMaxDurationMs(undefined, { minDefaultMs: 500_000 })).toBe(1_200_000);
      expect(resolveStreamMaxDurationMs(undefined, { minDefaultMs: 1_500_000 })).toBe(1_500_000);
    } finally {
      if (prevHeader === undefined) delete process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'];
      else process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'] = prevHeader;
      if (prevIdle === undefined) delete process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
      else process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'] = prevIdle;
    }

    // Provider/model V2 precedence (model > provider, legacy configs without fields unchanged).
    const compiledStudio = compileProvidersV2ToStudio(
      ProvidersConfigV2Schema.parse({
        version: 2,
        providers: [
          {
            id: 'prv_relay',
            name: 'Relay',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            baseUrl: 'http://127.0.0.1:18080/v1',
            allowPrivateHost: true,
            credentialHandle: 'cred://relay',
            responseHeaderTimeoutMs: 240_000,
            streamIdleTimeoutMs: 180_000,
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
                responseHeaderTimeoutMs: 420_000,
                streamIdleTimeoutMs: 360_000,
                enabled: true,
              },
            ],
          },
        ],
        assignments: { primaryModelRef: 'prv_relay:mdl_inherit' },
      }),
    );
    const inheritedCandidate = profileToCandidate(
      compiledStudio.profiles.find((p) => p.id === 'mdl_inherit')!,
    );
    const overriddenCandidate = profileToCandidate(
      compiledStudio.profiles.find((p) => p.id === 'mdl_override')!,
    );
    expect(inheritedCandidate.responseHeaderTimeoutMs).toBe(240_000);
    expect(inheritedCandidate.streamIdleTimeoutMs).toBe(180_000);
    expect(overriddenCandidate.responseHeaderTimeoutMs).toBe(420_000);
    expect(overriddenCandidate.streamIdleTimeoutMs).toBe(360_000);
    // Studio -> V2 synthesis must round-trip both timeout overrides instead of dropping them.
    const resynthesized = synthesizeProvidersV2FromStudio(compiledStudio);
    const roundTrippedStudio = compileProvidersV2ToStudio(resynthesized);
    const roundTrippedInherited = profileToCandidate(
      roundTrippedStudio.profiles.find((p) => p.id === 'mdl_inherit')!,
    );
    const roundTrippedOverridden = profileToCandidate(
      roundTrippedStudio.profiles.find((p) => p.id === 'mdl_override')!,
    );
    expect(roundTrippedInherited.responseHeaderTimeoutMs).toBe(240_000);
    expect(roundTrippedInherited.streamIdleTimeoutMs).toBe(180_000);
    expect(roundTrippedOverridden.responseHeaderTimeoutMs).toBe(420_000);
    expect(roundTrippedOverridden.streamIdleTimeoutMs).toBe(360_000);

    // Stage telemetry + stream-idle timeout + 204 null-body status + secret non-leak.
    let seenRequest = false;
    const telemetries: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      seenRequest = true;
      req.resume();
      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/active-long-stream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        let ticks = 0;
        const iv = setInterval(() => {
          ticks += 1;
          res.write(`chunk${ticks};`);
          if (ticks >= 5) {
            clearInterval(iv);
            res.end();
          }
        }, 55);
        res.on('close', () => clearInterval(iv));
        return;
      }
      if (req.url === '/stalled-after-headers') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end('late');
        }, 900);
        timer.unref();
        res.on('close', () => clearTimeout(timer));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        }
      }, 700).unref();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected port');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const observedFetch = createResponseHeaderTimeoutFetch(350, globalThis.fetch, {
        streamIdleTimeoutMs: 140,
        onTelemetry: (t) => telemetries.push({ ...t }),
      });

      // Null-body 204 status never crashes Response wrapping.
      const res204 = await observedFetch(`${base}/no-content`);
      expect(res204.status).toBe(204);

      // Total stream ~275ms > 140ms idle cap succeeds because chunks arrive every ~55ms.
      const activeRes = await observedFetch(`${base}/active-long-stream`);
      expect(await activeRes.text()).toBe('chunk1;chunk2;chunk3;chunk4;chunk5;');

      // Immediate 200 OK headers followed by >140ms silent hang aborts with stream_idle phase.
      const stalledRes = await observedFetch(`${base}/stalled-after-headers`);
      let stalledErr: unknown;
      try {
        await stalledRes.text();
      } catch (e) {
        stalledErr = e;
      }
      expect(stalledErr).toMatchObject({ name: 'TimeoutError' });
      const classifiedIdle = classifyErrorDetails(stalledErr, 'trace_idle');
      expect(classifiedIdle.error.code).toBe('ERR_LLM_TIMEOUT');
      expect(classifiedIdle.error.retryable).toBe(true);
      expect(classifiedIdle.error.details).toMatchObject({
        timeout_phase: 'stream_idle',
      });

      // Active endless trickle exceeding streamMaxDurationMs aborts cleanly with stream_max_duration.
      const maxDurFetch = createResponseHeaderTimeoutFetch(350, globalThis.fetch, {
        streamIdleTimeoutMs: 200,
        streamMaxDurationMs: 120,
        onTelemetry: (t) => telemetries.push({ ...t }),
      });
      const maxDurRes = await maxDurFetch(`${base}/active-long-stream`);
      let maxDurErr: unknown;
      try {
        await maxDurRes.text();
      } catch (e) {
        maxDurErr = e;
      }
      expect(maxDurErr).toMatchObject({ name: 'TimeoutError' });
      expect(classifyErrorDetails(maxDurErr, 'trace_maxdur').error.details).toMatchObject({
        timeout_phase: 'stream_max_duration',
      });

      // Env lower-clamp matches ADR-0087 (64 KiB..64 MiB), while explicit test override allows >= 1.
      const prevMaxBytesEnv = process.env['AILORA_LLM_STREAM_MAX_BYTES'];
      try {
        process.env['AILORA_LLM_STREAM_MAX_BYTES'] = '100';
        expect(resolveStreamMaxBytes()).toBe(64 * 1024);
      } finally {
        if (prevMaxBytesEnv === undefined) {
          delete process.env['AILORA_LLM_STREAM_MAX_BYTES'];
        } else {
          process.env['AILORA_LLM_STREAM_MAX_BYTES'] = prevMaxBytesEnv;
        }
      }

      // Active stream exceeding streamMaxBytes aborts cleanly with stream_max_bytes.
      const maxBytesFetch = createResponseHeaderTimeoutFetch(350, globalThis.fetch, {
        streamIdleTimeoutMs: 200,
        streamMaxDurationMs: 5_000,
        streamMaxBytes: 12,
        onTelemetry: (t) => telemetries.push({ ...t }),
      });
      const maxBytesRes = await maxBytesFetch(`${base}/active-long-stream`);
      let maxBytesErr: unknown;
      try {
        await maxBytesRes.text();
      } catch (e) {
        maxBytesErr = e;
      }
      expect(maxBytesErr).toMatchObject({ name: 'TimeoutError' });
      expect(classifyErrorDetails(maxBytesErr, 'trace_maxbytes').error.details).toMatchObject({
        timeout_phase: 'stream_max_bytes',
      });

      const model = await createLanguageModelWithSecret(
        {
          provider: 'openai_compatible',
          modelId: 'timeout-test-model',
          credentialHandle: 'cred://timeout-test',
          baseUrl: `${base}/v1`,
          allowPrivateHost: true,
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
        'sk-super-secret-do-not-leak',
        [],
        {
          responseHeaderTimeoutMs: 150,
          onFetchTelemetry: (t) => telemetries.push({ ...t }),
        },
      );
      const started = Date.now();
      const invokable = model as unknown as {
        doGenerate(input: {
          readonly prompt: readonly {
            readonly role: 'user';
            readonly content: readonly { readonly type: 'text'; readonly text: string }[];
          }[];
        }): Promise<unknown>;
      };
      let headerErr: unknown;
      try {
        await invokable.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        });
      } catch (e) {
        headerErr = e;
      }
      expect(headerErr).toMatchObject({ name: 'TimeoutError' });
      expect(Date.now() - started).toBeLessThan(600);
      expect(seenRequest).toBe(true);
      const classifiedHeader = classifyErrorDetails(headerErr, 'trace_hdr');
      expect(classifiedHeader.error.code).toBe('ERR_LLM_TIMEOUT');
      expect(classifiedHeader.error.details).toMatchObject({
        timeout_phase: 'headers',
        headers_ms: null,
      });
      expect(JSON.stringify(telemetries)).not.toContain('sk-super-secret-do-not-leak');
      expect(telemetries.some((t) => t['timeoutPhase'] === 'stream_idle')).toBe(true);
      expect(telemetries.some((t) => t['timeoutPhase'] === 'stream_max_duration')).toBe(true);
      expect(telemetries.some((t) => t['timeoutPhase'] === 'stream_max_bytes')).toBe(true);
      expect(telemetries.some((t) => t['timeoutPhase'] === 'headers')).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // E2E A04 diagnostics helper surfaces real spawned run failure cause before progress chain.
    const e2eModuleUrl = new URL('../../../../scripts/e2e-agent.mjs', import.meta.url).href;
    const e2eHelpers = (await import(e2eModuleUrl)) as {
      diagnoseNewRunFailures: (input: Record<string, unknown>) => string | null;
      assertA04ProgressAndRunHealth: (input: Record<string, unknown>) => string[];
    };
    const diagnosis = e2eHelpers.diagnoseNewRunFailures({
      beforeRunIds: new Set(['run_old']),
      dbRuns: [
        { id: 'run_old', status: 'failed', summary_md: 'old unrelated failure' },
        {
          id: 'run_a04_timeout',
          status: 'failed',
          acceptance_status: 'not_applicable',
          agent_role: 'worker',
          summary_md: '模型长时间没有响应',
        },
      ],
      runEvents: [
        {
          entity_id: 'run_a04_timeout',
          payload_json: JSON.stringify({
            status: 'failed',
            reason: 'Model provider response headers timed out after 300000ms',
          }),
        },
      ],
      telemetryEvents: [
        {
          payload_json: JSON.stringify({
            run_id: 'run_a04_timeout',
            ok: false,
            timeout_phase: 'headers',
            attempt: 2,
            total_ms: 300012,
          }),
        },
      ],
    });
    expect(diagnosis).toContain('run_a04_timeout');
    expect(diagnosis).toContain('Model provider response headers timed out after 300000ms');
    expect(diagnosis).toContain('timeout_phase=headers');
    expect(() =>
      e2eHelpers.assertA04ProgressAndRunHealth({
        progressLog: [
          { state: 'idle', caption: '静候' },
          { state: 'working', caption: '正在准备' },
          { state: 'needs_attention', caption: '需要你看一下' },
        ],
        failureDiagnosis: diagnosis,
      }),
    ).toThrow(/A04 spawned run failed.*Model provider response headers timed out/);

    // Healthy runs still strictly enforce working -> checking -> idle.
    expect(
      e2eHelpers.assertA04ProgressAndRunHealth({
        progressLog: [
          { state: 'idle', caption: '静候' },
          { state: 'working', caption: '正在准备应用' },
          { state: 'checking', caption: '正在核验应用' },
          { state: 'idle', caption: '静候' },
        ],
        failureDiagnosis: null,
      }),
    ).toEqual(['idle', 'working', 'checking', 'idle']);
  });

  it('enforces SSRF protection on custom openai_compatible baseUrl endpoints', async () => {
    const tv = createTempVault();
    try {
      tv.vault.setSecret('cred://local', 'dummy-key-value-123');
      await expect(
        createLanguageModelForRoute(
          {
            provider: 'openai_compatible',
            modelId: 'llama3',
            credentialHandle: 'cred://local',
            baseUrl: 'http://169.254.169.254/v1',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          tv.vault,
        ),
      ).rejects.toThrowError(AiloraError);
    } finally {
      tv.cleanup();
    }
  });
});

describe('apps/server Gateway protocols, capability matrix, caching & scenario routing', () => {
  it('resolves explicit/default protocols, infers model capabilities, and shapes provider reasoning/cache options', () => {
    expect(resolveApiProtocol('openai')).toBe('openai_responses');
    expect(resolveApiProtocol('openai_compatible')).toBe('openai_chat');
    expect(resolveApiProtocol('openai_compatible', 'openai_responses')).toBe('openai_responses');
    expect(resolveApiProtocol('anthropic')).toBe('anthropic_messages');
    expect(resolveApiProtocol('google')).toBe('google_genai');

    const claudeMeta = inferModelCapabilities({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    });
    expect(claudeMeta.protocol).toBe('anthropic_messages');
    expect(claudeMeta.modelKind).toBe('chat');
    expect(claudeMeta.contextWindow).toBe(200_000);
    expect(claudeMeta.capabilities.vision).toBe(true);
    expect(claudeMeta.capabilities.pdf).toBe(true);
    expect(claudeMeta.capabilities.reasoning).toBe(true);
    expect(claudeMeta.capabilities.promptCaching).toBe(true);

    const geminiMeta = inferModelCapabilities({
      provider: 'google',
      modelId: 'gemini-2.5-pro',
    });
    expect(geminiMeta.contextWindow).toBe(1_048_576);
    expect(geminiMeta.capabilities.audio).toBe(true);
    expect(geminiMeta.capabilities.video).toBe(true);

    const embedMeta = inferModelCapabilities({
      provider: 'openai',
      modelId: 'text-embedding-3-small',
    });
    expect(embedMeta.modelKind).toBe('embedding');

    const imageMeta = inferModelCapabilities({
      provider: 'openai_compatible',
      modelId: 'flux-pro',
    });
    expect(imageMeta.modelKind).toBe('image');

    const overridden = inferModelCapabilities({
      provider: 'openai_compatible',
      modelId: 'custom-vision-model',
      contextWindow: 65_536,
      capabilities: { vision: true, pdf: true, promptCaching: false },
    });
    expect(overridden.contextWindow).toBe(65_536);
    expect(overridden.capabilities.vision).toBe(true);
    expect(overridden.capabilities.pdf).toBe(true);
    expect(overridden.capabilities.promptCaching).toBe(false);

    // o3 skips reasoningEffort when 'off' while keeping stateless Responses store:false,
    // and passes 'medium' otherwise.
    expect(
      buildProviderOptionsForRoute({
        provider: 'openai',
        modelId: 'o3',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      openai: {
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    });
    expect(
      buildProviderOptionsForRoute(
        {
          provider: 'openai',
          modelId: 'o3',
          reasoningEffort: 'medium',
        },
        { cacheKey: 'thread_main:dialogue' },
      ),
    ).toEqual({
      openai: {
        reasoningEffort: 'medium',
        store: false,
        include: ['reasoning.encrypted_content'],
        promptCacheKey: 'thread_main:dialogue',
      },
    });

    // gpt-5 maps 'off' -> 'minimal'; openai_compatible + openai_responses routes via OpenAI SDK options
    expect(
      buildProviderOptionsForRoute(
        {
          provider: 'openai_compatible',
          apiProtocol: 'openai_responses',
          modelId: 'gpt-5',
          reasoningEffort: 'off',
        },
        { cacheKey: 'thread_2:dialogue' },
      ),
    ).toEqual({
      openai: {
        reasoningEffort: 'minimal',
        store: false,
        include: ['reasoning.encrypted_content'],
        promptCacheKey: 'thread_2:dialogue',
      },
    });

    expect(
      buildProviderOptionsForRoute({
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'enabled', budgetTokens: 16384 },
      },
    });
    expect(
      buildProviderOptionsForRoute({
        provider: 'google',
        modelId: 'gemini-2.5-flash',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      google: { thinkingConfig: { thinkingBudget: 0 } },
    });
  });

  it('applies reasoningParamMap for compatible chat, preserves stored mappings, and sends thinking disabled on the wire', async () => {
    const dsRoute = {
      provider: 'openai_compatible' as const,
      apiProtocol: 'openai_chat' as const,
      modelId: 'deepseek-v4.1-flash-1214',
      baseUrl: 'https://tokenrhythm.studio/v1',
    };
    expect(buildProviderOptionsForRoute({ ...dsRoute, reasoningEffort: 'off' })).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });
    expect(buildProviderOptionsForRoute({ ...dsRoute, reasoningEffort: 'high' })).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
      },
    });
    expect(
      buildProviderOptionsForRoute({
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'qwen3.8-max',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      ailoraCompatible: { reasoning_effort: 'none' },
    });
    expect(
      buildProviderOptionsForRoute({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap:
          'reasoningLevel == "disabled" ? {"enable_thinking": false} : {"enable_thinking": true, "reasoning_effort": reasoningLevel}',
      }),
    ).toEqual({
      ailoraCompatible: { enable_thinking: false },
    });

    const storedMap =
      'reasoningLevel == "disabled" ? {"thinking": {"type": "disabled"}} : {"enable_thinking": true, "reasoning_effort": reasoningLevel}';
    const v2 = synthesizeProvidersV2FromStudio({
      profiles: [
        {
          id: 'prof_wire',
          name: 'Wire Compat',
          provider: 'openai_compatible',
          apiProtocol: 'openai_chat',
          baseUrl: 'https://tokenrhythm.studio/v1',
          modelId: 'deepseek-v4.1-flash-1214',
          credentialHandle: 'cred://wire',
          reasoningParamMap: storedMap,
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
      defaultProfileId: 'prof_wire',
      assignments: { dialogue: 'prof_wire' },
    });
    expect(v2.providers[0]?.models[0]?.reasoningParamMap).toBe(storedMap);
    const roundTripped = compileProvidersV2ToStudio(v2);
    expect(roundTripped.profiles[0]?.reasoningParamMap).toBe(storedMap);
    expect(profileToCandidate(roundTripped.profiles[0]!).reasoningParamMap).toBe(storedMap);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-wire',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-v4.1-flash-1214',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    try {
      const route = {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-v4.1-flash-1214',
        credentialHandle: 'cred://wire',
        baseUrl: 'http://127.0.0.1:19999/v1',
        allowPrivateHost: true,
        reasoningEffort: 'off' as const,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      };
      const model = await createLanguageModelWithSecret(route, 'sk-wire-test', []);
      const providerOptions = buildProviderOptionsForRoute(route);
      expect(providerOptions).toEqual({
        ailoraCompatible: { thinking: { type: 'disabled' } },
      });
      const result = await generateText({
        model,
        prompt: 'Reply OK',
        maxOutputTokens: 16,
        maxRetries: 0,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });
      expect(result.text).toBe('OK');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toContain('/chat/completions');
      const body = JSON.parse(String(calledInit?.body ?? '{}')) as Record<string, unknown>;
      expect(body['thinking']).toEqual({ type: 'disabled' });
      expect(body['reasoning_effort']).toBeUndefined();

      // A stored mapping cannot inject request-core fields into the actual wire body.
      const blockedRoute = {
        ...route,
        reasoningParamMap: '{"model": "evil", "max_tokens": 999999}',
      };
      const blockedOptions = buildProviderOptionsForRoute(blockedRoute);
      expect(blockedOptions).toEqual({
        ailoraCompatible: { reasoningEffort: 'none' },
      });
      const blockedResult = await generateText({
        model,
        prompt: 'Reply OK',
        maxOutputTokens: 16,
        maxRetries: 0,
        ...(blockedOptions !== undefined ? { providerOptions: blockedOptions } : {}),
      });
      expect(blockedResult.text).toBe('OK');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [, blockedInit] = fetchSpy.mock.calls[1]!;
      const blockedBody = JSON.parse(String(blockedInit?.body ?? '{}')) as Record<string, unknown>;
      expect(blockedBody['model']).toBe('deepseek-v4.1-flash-1214');
      expect(blockedBody['max_tokens']).toBe(16);
      expect(blockedBody['reasoning_effort']).toBe('none');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('passes custom reasoningParamMap through gateway connection tests', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      let capturedRoute: ModelRouteCandidate | undefined;
      const model = new MockLanguageModelV4({
        provider: 'ailoraCompatible',
        modelId: 'deepseek-v4.1-flash-1214',
        doGenerate: [
          {
            content: [{ type: 'text', text: 'OK' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            warnings: [],
          },
        ],
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'deepseek-v4.1-flash-1214',
              credentialHandle: 'cred://wire',
              baseUrl: 'https://tokenrhythm.studio/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: (route) => {
          capturedRoute = route;
          return model;
        },
      });
      const customMap =
        'reasoningLevel == "disabled" ? {"enable_thinking": false} : {"enable_thinking": true}';
      const result = await gateway.testConnection({
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'deepseek-v4.1-flash-1214',
        credentialHandle: 'cred://wire',
        baseUrl: 'https://tokenrhythm.studio/v1',
        reasoningEffort: 'off',
        reasoningParamMap: customMap,
      });
      expect(result.ok).toBe(true);
      expect(capturedRoute?.reasoningParamMap).toBe(customMap);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('adds Anthropic ephemeral cache breakpoints without mutating non-Anthropic or opted-out routes', () => {
    // Token-estimated threshold (>= 1024 tokens, ~4200 ASCII chars); short ASCII prompts do not waste a breakpoint.
    const shortSystem = 'S'.repeat(1200);
    const longSystem = 'S'.repeat(4200);
    const msgs = [
      { role: 'user' as const, content: 'turn 1' },
      { role: 'assistant' as const, content: 'reply 1' },
      { role: 'user' as const, content: 'turn 2' },
      { role: 'assistant' as const, content: 'reply 2' },
      { role: 'user' as const, content: 'turn 3' },
    ];

    const shortHint = applyProviderCacheHints(
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
      },
      shortSystem,
      msgs,
    );
    expect(shortHint.system).toBe(shortSystem);

    const hinted = applyProviderCacheHints(
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
      },
      longSystem,
      msgs,
    );
    expect(hinted.system).toBeUndefined();
    expect(hinted.messages?.[0]).toMatchObject({
      role: 'system',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    });
    expect(hinted.messages?.[4]).toMatchObject({
      role: 'assistant',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    });

    const openaiPassthrough = applyProviderCacheHints(
      {
        provider: 'openai',
        modelId: 'gpt-4o',
      },
      longSystem,
      msgs,
    );
    expect(openaiPassthrough.system).toBe(longSystem);
    expect(openaiPassthrough.messages).toBe(msgs);
  });

  it('applies user-authoritative scenario reasoning with auto-economy defaults and resolves mediaGeneration.profileId credentials', async () => {
    const tv = createTempVault();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://primary', 'sk-primary-test-key', { namespace: 'model' });

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'gpt-4o-mini',
              credentialHandle: 'cred://primary',
              inputCostPer1M: 0.15,
              outputCostPer1M: 0.6,
            },
          ],
          balanced: [
            {
              provider: 'anthropic',
              modelId: 'claude-sonnet-4-5',
              credentialHandle: 'cred://primary',
              reasoningEffort: 'high',
              inputCostPer1M: 3,
              outputCostPer1M: 15,
            },
          ],
        },
      });

      const reasonRef = 'prv_reason:prof_reason';
      await gateway.updateProvidersV2Config({
        version: 2,
        providers: [
          {
            id: 'prv_reason',
            name: 'Anthropic Reasoning',
            providerKind: 'anthropic',
            apiProtocol: 'anthropic_messages',
            baseUrl: 'https://127.0.0.1:19999/v1',
            allowPrivateHost: true,
            credentialHandle: 'cred://primary',
            enabled: true,
            models: [
              {
                id: 'prof_reason',
                modelId: 'claude-sonnet-4-5',
                label: 'Claude Reasoning',
                kind: 'chat',
                reasoningEffort: 'high',
                reasoningLevels: ['off', 'low', 'medium', 'high', 'max'],
                inputCostPer1M: 3,
                outputCostPer1M: 15,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: reasonRef,
          dialogue: reasonRef,
          worker: reasonRef,
          watch: reasonRef,
          attention: reasonRef,
          quick: reasonRef,
          media: reasonRef,
        },
      });

      // ADR-0123 Pillar B: 100% user-selected model & reasoning_effort honesty (zero silent economy downgrade).
      expect(gateway.getPrimaryRouteMeta('dialogue').route?.reasoningEffort).toBe('high');
      expect(gateway.getPrimaryRouteMeta('steward', 'fast_cheap').route?.reasoningEffort).toBe(
        'high',
      );
      expect(gateway.getPrimaryRouteMeta('quick', 'fast_cheap').route?.reasoningEffort).toBe(
        'high',
      );
      expect(gateway.hasMediaGenerationReady()).toBe(true);

      // Explicit per-tier scenarioReasoning overrides model default effort across all scenarios
      await gateway.updateProvidersV2Config({
        ...gateway.getProvidersV2Config(),
        scenarioReasoning: {
          dialogue: 'low',
          creation: 'max',
          quick: 'disabled',
        },
      });
      expect(gateway.getPrimaryRouteMeta('dialogue').route?.reasoningEffort).toBe('low');
      expect(gateway.getPrimaryRouteMeta('creation', 'deep').route?.reasoningEffort).toBe('max');
      expect(gateway.getPrimaryRouteMeta('quick', 'fast_cheap').route?.reasoningEffort).toBe('off');

      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ b64_json: Buffer.from('fake-png-bytes').toString('base64') }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      const generated = await gateway.generateAvatarImage({
        prompt: 'warm ink sketch portrait',
        traceId: 'tr_media_profile',
      });
      expect(generated?.bytes.toString('utf8')).toBe('fake-png-bytes');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe('https://127.0.0.1:19999/v1/images/generations');
      const authHeader = (calledInit?.headers as Record<string, string>)['Authorization'];
      expect(authHeader).toBe('Bearer sk-primary-test-key');
    } finally {
      fetchSpy.mockRestore();
      tv.cleanup();
      db.close();
    }
  });

  it('handles thinking-bridge tags, lossless v1<->v2 config, Anthropic <=4 breakpoints, pre-call budget guard, HTTP 400 unfit-field retry & usage breakdown', async () => {
    // 1. thinking-bridge extraction & protocol switch cleanup
    const extracted = extractThinkBlocks('<think>step 1 check</think>\nFinal concise answer.');
    expect(extracted.visibleText).toBe('Final concise answer.');
    expect(extracted.thinkingText).toBe('step 1 check');
    expect(extracted.estimatedThinkingTokens).toBeGreaterThan(0);

    const normalized = normalizeAssistantReasoningParts([
      { type: 'reasoning', text: 'chain', providerMetadata: { anthropic: { signature: 'sig_1' } } },
      { type: 'text', text: '<think>hidden</think>Visible body' },
    ]);
    expect(normalized.reasoning.map((r) => r.channel)).toEqual([
      'anthropic_thinking',
      'compat_think_tag',
    ]);
    expect(normalized.visibleParts).toHaveLength(2);

    const sanitizedMsgs = sanitizeMessagesForCrossProtocolSwitch(
      [{ role: 'assistant', content: '<think>secret thought</think>Public answer' }],
      'anthropic_messages',
    );
    expect(sanitizedMsgs[0]?.content).toBe('Public answer');

    // 2. Lossless v1 <-> v2 config synthesis & compile round-trip
    const v2 = synthesizeProvidersV2FromStudio({
      profiles: [
        {
          id: 'prof_main',
          name: 'OpenAI Main',
          provider: 'openai',
          apiProtocol: 'openai_responses',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          reasoningEffort: 'medium',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
      defaultProfileId: 'prof_main',
      assignments: {
        dialogue: 'prof_main',
        creation: 'prof_main',
        steward: 'prof_main',
        watch: 'prof_main',
        quick: 'prof_main',
      },
    });
    expect(v2.version).toBe(2);
    expect(v2.providers.length).toBeGreaterThanOrEqual(1);
    const roundTripped = compileProvidersV2ToStudio(v2);
    expect(roundTripped.profiles[0]?.modelId).toBe('gpt-4o');
    expect(roundTripped.assignments.dialogue).toBeTruthy();

    // 3. Anthropic cache breakpoint cap (<=4) without duplicate system message
    const shortHinted = applyProviderCacheHints(
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        apiProtocol: 'anthropic_messages',
      },
      'Short system prompt',
      [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'u3' },
        { role: 'assistant', content: 'a3' },
        { role: 'user', content: 'u4' },
        { role: 'assistant', content: 'a4' },
      ],
    );
    const bpMessages = shortHinted.messages ?? [];
    const bpCount = bpMessages.filter((m) => Boolean(m.providerOptions?.['anthropic'])).length;
    expect(bpCount).toBeLessThanOrEqual(4);
    expect(bpMessages[0]?.role).toBe('user');

    // 4. Pre-call budget guard (ERR_CONFLICT) + 400 unfitFields retry + usage breakdown
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://test', 'sk-test-v2');

      let attemptCount = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'relay-model',
              credentialHandle: 'cred://test',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 2,
              outputCostPer1M: 4,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              attemptCount += 1;
              if (attemptCount === 1) {
                throw new APICallError({
                  message: 'Unknown field: prompt_cache_key is unsupported',
                  url: 'https://relay.example.com/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              }
              return {
                content: [{ type: 'text', text: '<think>internal note</think>Recovered reply' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 200, noCache: 50, cacheRead: 150, cacheWrite: 0 },
                  outputTokens: { total: 40, text: 40, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const okRes = await gateway.generateText({
        tier: 'balanced',
        layer: 'worker',
        plane: 'orchestrator',
        traceId: 'tr-strip-retry',
        cacheKey: 'ck_worker_1',
        prompt: 'Write report',
      });
      expect(extractThinkBlocks(okRes.text).visibleText).toBe('Recovered reply');
      expect(attemptCount).toBe(2);

      // Seed a budget-capped run + insert unknown-cache row + cross-midnight rows for timezone daily[] test
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_capped', 'thread_main', 'ik_capped', 'tr_c', 'Capped',
                     'react', 'running', 1, 4, 0.05, 60000, 'async', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
        ).run();
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES
             ('mu_cap_1', 'run_capped', 'orchestrator', 'worker', 'openai', 'gpt-4o',
              500, 100, 0, 0, 0, 'unknown', 90, 0.06, '2026-12-12T20:00:00.000Z'),
             ('mu_chat_tz', NULL, 'interaction', 'main', 'openai', 'gpt-4o',
              100, 50, 80, 0, 0, 'hit', 60, 0.01, '2026-12-12T20:00:00.000Z')`,
        ).run();
      });

      await expect(
        gateway.generateText({
          tier: 'balanced',
          layer: 'worker',
          plane: 'orchestrator',
          runId: 'run_capped',
          traceId: 'tr-budget-block',
          prompt: 'Should abort before calling model',
        }),
      ).rejects.toMatchObject({ code: 'ERR_CONFLICT' });

      // Tokyo is UTC+9 -> 2026-12-12T20:00:00Z falls on 2026-12-13 local date
      const tokyoUsage = gateway.getUsageBreakdown(undefined, 'Asia/Tokyo');
      expect(tokyoUsage.by_layer.some((l) => l.layer === 'worker')).toBe(true);
      expect(tokyoUsage.by_layer.some((l) => l.layer === 'main')).toBe(true);
      expect(tokyoUsage.daily.some((d) => d.date === '2026-12-13')).toBe(true);
      // Unknown row (500 tokens) excluded from hit-rate denominator: 200+100=300 known input, 150+80=230 cached
      expect(tokyoUsage.totals.cache_hit_rate).toBeGreaterThan(0.7);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('prices snapshot-suffixed models dynamically via the shared catalog matcher', () => {
    const route = {
      provider: 'openai_compatible' as const,
      templateId: 'deepseek',
      apiProtocol: 'openai_chat' as const,
      modelId: 'deepseek-v4.1-flash-1214',
      credentialHandle: 'cred://deepseek',
      baseUrl: 'https://tokenrhythm.studio/v1',
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const offPeak = estimateCostUsd(route, {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 200_000,
      timestamp: '2026-12-19T02:00:00.000Z',
    });
    expect(offPeak).toBeCloseTo(0.1806, 5);
    const peak = estimateCostUsd(route, {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 200_000,
      timestamp: '2026-12-16T02:00:00.000Z',
    });
    expect(peak).toBeCloseTo(0.3612, 5);
  });

  it('scrubs U+FFFD replacement runes, buffers UTF-16 surrogates across stream chunks, and slices UTF-8 on codepoint boundaries', () => {
    expect(projectTransportText('那个端口上开着的东\uFFFD西就值得确认一下')).toBe(
      '那个端口上开着的东西就值得确认一下',
    );
    expect(projectTransportText('这是测试 \\uFFFD 字符串: \uFFFD', true)).toContain('\uFFFD');

    const buf = new TransportTextProjector();
    const part1 = buf.push('Hello \uD83D');
    expect(part1).toBe('Hello ');
    const part2 = buf.push('\uDE00 东\uFFFD西');
    const tail = buf.flush();
    expect(`${part1}${part2}${tail}`).toBe('Hello 😀 东西');

    const sliced = safeSliceUtf8Bytes(Buffer.from('你好世界', 'utf8'), 7);
    expect(sliced).toBe('你好');
    expect(sliced).not.toContain('\uFFFD');
  });
});

describe('apps/server ModelGateway strict output schema providers', () => {
  it('keeps model-facing plugin name schemas free of lookahead regexes', () => {
    const serialized = JSON.stringify(asSchema(ManagePluginInputSchema).jsonSchema);
    expect(serialized).not.toMatch(/\(\?[=!<]/);
    expect(PluginNameSchema.safeParse('demo-plugin').success).toBe(true);
    expect(PluginNameSchema.safeParse('demo..plugin').success).toBe(false);
    expect(PluginNameSchema.safeParse('demo--plugin').success).toBe(false);
    const leadingHyphen = PluginNameSchema.safeParse('-demo');
    expect(leadingHyphen.success).toBe(false);
    if (!leadingHyphen.success) expect(leadingHyphen.error.issues).toHaveLength(1);
  });

  it('sends MainTurnResponse strict schema with both fields required to OpenAI Responses', async () => {
    let requestBody: unknown;
    const provider = createOpenAI({
      apiKey: 'test-key',
      baseURL: 'https://api.openai.com/v1',
      fetch: async (_input, init) => {
        if (typeof init?.body === 'string') requestBody = JSON.parse(init.body) as unknown;
        return new Response(
          JSON.stringify({
            error: {
              message: 'stop after capture',
              type: 'invalid_request_error',
              param: null,
              code: null,
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const result = streamText({
      model: provider.responses('gpt-5-mini'),
      prompt: 'hello',
      maxRetries: 0,
      output: Output.object({
        schema: MainTurnResponseSchema,
        name: 'main_turn_response',
        description: 'test',
      }),
    });
    try {
      await result.text;
    } catch {
      // Expected: the fake provider returns 400 after capturing the request body.
    }
    const format = (
      requestBody as {
        text?: {
          format?: { type?: string; strict?: boolean; schema?: { required?: string[] } };
        };
      }
    ).text?.format;
    expect(format?.type).toBe('json_schema');
    expect(format?.strict).toBe(true);
    expect([...(format?.schema?.required ?? [])].sort()).toEqual(['action_claims', 'reply_text']);
    expect(JSON.stringify(format?.schema ?? {})).not.toContain('"default"');
  });
});

describe('apps/server ModelGateway Anthropic prompt standardization', () => {
  it('accepts cache-hinted system messages on Anthropic-protocol routes for streamText and generateText', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://deepseek', 'sk-test-deepseek');
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'anthropic_messages',
              modelId: 'deepseek-flash',
              credentialHandle: 'cred://deepseek',
              baseUrl: 'https://api.deepseek.com/anthropic',
              reasoningEffort: 'high',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: 'OK' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
              warnings: [],
            }),
            doStream: async () => ({
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 'sys1' },
                  { type: 'text-delta', id: 'sys1', delta: 'OK' },
                  { type: 'text-end', id: 'sys1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 2, text: 2, reasoning: 0 },
                    },
                  },
                ],
              }),
            }),
          }),
      });

      const longSystem = 'S'.repeat(1500);
      const messages = [{ role: 'user' as const, content: '你好' }];
      const streamHandle = await gateway.streamText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr-sys-stream',
        cacheKey: 'ck_sys_stream',
        system: longSystem,
        messages,
      });
      let streamed = '';
      for await (const delta of streamHandle.textStream) streamed += delta;
      await streamHandle.finalize();
      expect(streamed).toBe('OK');

      const generated = await gateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr-sys-generate',
        cacheKey: 'ck_sys_generate',
        system: longSystem,
        messages,
      });
      expect(generated.text).toBe('OK');
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});

describe('apps/server ModelGateway output budget & response trail', () => {
  it('caps route output budget, honors explicit maxOutputTokens override, and returns responseMessages', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://deepseek', 'sk-test-deepseek');
      const captured: Array<{ maxOutputTokens?: number | undefined }> = [];
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'anthropic_messages',
              modelId: 'deepseek-v4.1-flash-1214',
              credentialHandle: 'cred://deepseek',
              baseUrl: 'https://api.deepseek.com/anthropic',
              maxOutputTokens: 384_000,
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (options) => {
              captured.push({ maxOutputTokens: options.maxOutputTokens });
              return {
                content: [{ type: 'text', text: 'OK' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      const baseReq = {
        tier: 'balanced' as const,
        scenario: 'creation' as const,
        plane: 'capabilities' as const,
        traceId: 'tr-output-cap',
        system: 'You are concise.',
        messages: [{ role: 'user' as const, content: 'hi' }],
      };
      const generated = await gateway.generateText(baseReq);
      expect(generated.text).toBe('OK');
      expect(generated.responseMessages?.length).toBeGreaterThan(0);
      // Creation scenario caps runaway 384k model defaults at 131,072 (ADR-0116 K5),
      // while explicit tight caps reserve headroom for model-default reasoning.
      expect(captured[0]?.maxOutputTokens).toBe(131_072);
      await gateway.generateText({ ...baseReq, maxOutputTokens: 5_000 });
      expect(captured[1]?.maxOutputTokens).toBe(5_000 + 8192);
    } finally {
      tv.cleanup();
      db.close();
    }
  });
  it('records one model_usage row per provider tool-loop step so cache audits see real calls', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://deepseek', 'sk-test-deepseek');
      let call = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'anthropic_messages',
              modelId: 'deepseek-v4.1-flash-1214',
              credentialHandle: 'cred://deepseek',
              baseUrl: 'https://api.deepseek.com/anthropic',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              call += 1;
              if (call === 1) {
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_echo_1',
                      toolName: 'echo',
                      input: JSON.stringify({ msg: 'hi' }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 20, text: 20, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [{ type: 'text', text: 'done' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 2000, noCache: 500, cacheRead: 1500, cacheWrite: 0 },
                  outputTokens: { total: 30, text: 30, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      const result = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr-step-ledger',
        system: 'Use tools concisely.',
        messages: [{ role: 'user', content: 'echo hi' }],
        tools: {
          echo: tool({
            description: 'Echo a message',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { msg: { type: 'string' } },
              required: ['msg'],
            }),
            execute: async (input) => ({
              ok: true,
              msg: (input as { msg: string }).msg,
            }),
          }),
        },
        maxSteps: 4,
      });
      expect(result.text).toBe('done');
      expect(result.inputTokens).toBe(3000);
      expect(result.cacheReadTokens).toBe(1500);
      expect(result.outputTokens).toBe(50);
      const rows = db
        .prepare(
          `SELECT input_tokens, output_tokens, cache_read_tokens
           FROM model_usage WHERE run_id IS NULL AND plane = 'capabilities'
           ORDER BY rowid ASC`,
        )
        .all() as Array<{ input_tokens: number; output_tokens: number; cache_read_tokens: number }>;
      expect(rows).toHaveLength(2);
      expect(rows.reduce((sum, row) => sum + row.input_tokens, 0)).toBe(3000);
      expect(rows.reduce((sum, row) => sum + row.cache_read_tokens, 0)).toBe(1500);
      expect(rows.reduce((sum, row) => sum + row.output_tokens, 0)).toBe(50);
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});

describe('apps/server usage pricing fallback & breakdown', () => {
  it('prices zero-cost usage rows from the built-in catalog and marks unknown models', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = new Date().toISOString();
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO model_usage (id, run_id, plane, provider, model, input_tokens, output_tokens, cache_read_tokens, latency_ms, cost_usd, created_at)
           VALUES ('use_1', NULL, 'interaction', 'openai', 'gpt-5.4', 1000, 100, 200, 20, 0, ?)`,
        ).run(nowIso);
        db.prepare(
          `INSERT INTO model_usage (id, run_id, plane, provider, model, input_tokens, output_tokens, cache_read_tokens, latency_ms, cost_usd, created_at)
           VALUES ('use_2', NULL, 'capabilities', 'acme', 'mystery-model-9', 500, 50, 0, 20, 0, ?)`,
        ).run(nowIso);
      });
      const gateway = new ModelGateway({
        db,
        vault: { getSecret: () => 'unused' } as unknown as SealedVault,
        catalog: { balanced: [] },
      });
      const report = gateway.getUsageBreakdown(undefined, 'UTC');
      expect(report.totals.calls).toBe(2);
      expect(report.totals.priced_tokens).toBe(1100);
      expect(report.totals.unpriced_tokens).toBe(550);
      expect(report.totals.unpriced_calls).toBe(1);
      // 800 uncached * 2.5/1M + 200 cached * 0.25/1M + 100 output * 15/1M
      expect(report.totals.cost_usd).toBeCloseTo(0.00355, 6);
      const pricedRow = report.by_model.find((m) => m.model === 'gpt-5.4');
      const unknownRow = report.by_model.find((m) => m.model === 'mystery-model-9');
      expect(pricedRow?.priced).toBe(true);
      expect(pricedRow?.pricingStatus).toBe('priced');
      expect(unknownRow?.priced).toBe(false);
      expect(unknownRow?.pricingStatus).toBe('unknown');
      expect(report.totals.pricing_catalog_updated_at).toBeTruthy();
    } finally {
      db.close();
    }
  });
});

describe('apps/server OpenAI-compatible raw tool-call cache prefix', () => {
  it('restores the exact raw tool-call arguments string on the next provider step', async () => {
    // JSON whitespace and \u escapes parse to the same object, but reserializing the parsed
    // object changes bytes right after the reasoning block and breaks provider prefix caching.
    const rawArgs = '{ "msg" : "hi\\n\\u4f60\\u597d" }';
    const model = new MockLanguageModelV4({
      provider: 'ailoraCompatible',
      modelId: 'deepseek-v4.1-flash-1214',
      doGenerate: [
        {
          content: [
            { type: 'reasoning', text: 'thinking about the write tool' },
            {
              type: 'tool-call',
              toolCallId: 'tc_raw_1',
              toolName: 'write',
              input: rawArgs,
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 20, text: 5, reasoning: 15 },
          },
          warnings: [],
        },
        {
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 200, noCache: 50, cacheRead: 150, cacheWrite: 0 },
            outputTokens: { total: 10, text: 10, reasoning: 0 },
          },
          warnings: [],
        },
      ],
    });
    const wrapped = wrapOpenAICompatibleRawToolInput(model);
    const result = await generateText({
      model: wrapped,
      prompt: 'write a file',
      stopWhen: stepCountIs(2),
      tools: {
        write: tool({
          description: 'Write a file',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { msg: { type: 'string' } },
            required: ['msg'],
          }),
          execute: async () => ({ ok: true }),
        }),
      },
    });
    expect(result.text).toBe('done');
    expect(model.doGenerateCalls).toHaveLength(2);
    const secondPrompt = model.doGenerateCalls[1]?.prompt ?? [];
    const assistant = secondPrompt.find((message) => message.role === 'assistant');
    expect(assistant).toBeTruthy();
    const toolPart = assistant?.content.find((part) => part.type === 'tool-call');
    expect(toolPart?.type).toBe('tool-call');
    expect(toolPart && 'input' in toolPart ? toolPart.input : undefined).toBe(rawArgs);
  });

  it('compacts oversized OpenAI-compatible tool-call history while preserving small raw calls', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const mediumScript = `export const ledger = ${JSON.stringify('y'.repeat(9000))};`;
      // ~13.5KB serialized write payload: below the old 16KB cutoff but large enough that
      // replaying it uncompacted across a short app run breaks the 97% warm-cache floor.
      const bigHtml = `<!DOCTYPE html>${'x'.repeat(13_500)}`;
      const rawPlan = '{ "steps" : [ { "id" : "s1", "title" : "构建" } ] }';
      const rawMediumWrite = `{ "path" : "ledger.mjs", "content" : ${JSON.stringify(mediumScript)} }`;
      const rawWrite = `{ "path" : "apps/app/index.html", "content" : ${JSON.stringify(bigHtml)} }`;
      const model = new MockLanguageModelV4({
        provider: 'ailoraCompatible',
        modelId: 'compaction-model',
        doGenerate: [
          {
            content: [
              { type: 'reasoning', text: 'thinking about plan and write' },
              { type: 'tool-call', toolCallId: 'call_plan', toolName: 'plan', input: rawPlan },
              {
                type: 'tool-call',
                toolCallId: 'call_medium',
                toolName: 'write',
                input: rawMediumWrite,
              },
              { type: 'tool-call', toolCallId: 'call_write', toolName: 'write', input: rawWrite },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 40, text: 10, reasoning: 30 },
            },
            warnings: [],
          },
          {
            content: [{ type: 'text', text: 'done' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 200, noCache: 50, cacheRead: 150, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          },
        ],
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'compaction-model',
              credentialHandle: 'cred://compaction',
              baseUrl: 'https://compaction.example.com/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () => wrapOpenAICompatibleRawToolInput(model),
      });
      const result = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_compaction',
        prompt: 'build the app',
        maxSteps: 2,
        tools: {
          plan: tool({
            description: 'Plan',
            inputSchema: jsonSchema({ type: 'object', properties: { steps: { type: 'array' } } }),
            execute: async () => ({ ok: true }),
          }),
          write: tool({
            description: 'Write a file',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
            }),
            execute: async () => ({ ok: true }),
          }),
        },
      });
      expect(result.text).toBe('done');
      expect(model.doGenerateCalls).toHaveLength(2);
      const secondPrompt = model.doGenerateCalls[1]?.prompt ?? [];
      const assistant = secondPrompt.find((message) => message.role === 'assistant');
      expect(assistant).toBeTruthy();
      const toolParts = assistant?.content.filter((part) => part.type === 'tool-call') ?? [];
      expect(toolParts).toHaveLength(3);
      const planPart = toolParts[0] as unknown as {
        input?: unknown;
        providerOptions?: Record<string, unknown>;
      };
      const mediumPart = toolParts[1] as unknown as {
        input?: unknown;
        providerOptions?: Record<string, unknown>;
      };
      const writePart = toolParts[2] as unknown as {
        input?: { path?: string; content?: string };
        providerOptions?: Record<string, unknown>;
      };
      // ADR-0116 K1 & K2.1: same-origin active-turn reasoning is preserved intact on
      // `openai_chat`, and hot-path `prepareStep` stays strictly append-only (no Step 2
      // mutation of freshly executed `write` tool inputs that would bust the KV prefix).
      expect(assistant?.content.some((part) => part.type === 'reasoning')).toBe(true);
      expect(
        (
          assistant as
            { providerOptions?: { openaiCompatible?: { reasoning_content?: unknown } } } | undefined
        )?.providerOptions?.openaiCompatible?.reasoning_content,
      ).toBeUndefined();
      // Small, medium, and freshly written payloads stay byte-identical on the hot path.
      expect(planPart.input).toBe(rawPlan);
      expect(mediumPart.input).toBe(rawMediumWrite);
      expect(
        (mediumPart.providerOptions?.['ailoraRawToolInput'] as { raw?: string } | undefined)?.raw,
      ).toBe(rawMediumWrite);
      expect(writePart.input).toBe(rawWrite);
      expect(
        (writePart.providerOptions?.['ailoraRawToolInput'] as { raw?: string } | undefined)?.raw,
      ).toBe(rawWrite);

      // Direct offline compaction helper still compacts >12KB `apps/` writes deterministically.
      const compactedDirect = compactPromptCacheToolInputHistory([
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: 'tc_direct',
              toolName: 'write',
              input: { path: 'apps/app/index.html', content: 'x'.repeat(20_000) },
              providerOptions: { ailoraRawToolInput: { raw: rawWrite } },
            },
          ],
        },
      ] as never);
      const compactedPart = (
        compactedDirect[0] as {
          content: Array<{
            input?: { path?: string; content?: string };
            providerOptions?: Record<string, unknown>;
          }>;
        }
      ).content[0];
      expect(compactedPart?.input?.path).toBe('apps/app/index.html');
      expect(compactedPart?.input?.content).toContain('[omitted');
      expect(compactedPart?.providerOptions?.['ailoraRawToolInput']).toBeUndefined();
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('compacts redundant update_plan inputs deterministically across steps and checkpoint resumes', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://plan-cache', 'sk-plan-cache-test');
      const longSteps = (status: string) => [
        {
          id: 'search',
          title: '在侧栏加入按标题搜索与筛选，支持清空与无结果提示',
          acceptance_criterion: '输入关键词可筛选对应篇目并显示温和提示',
          status,
        },
        {
          id: 'marks',
          title: '为每篇文章加入书签收藏并本地持久化，提供书签筛选入口',
          acceptance_criterion: '刷新后书签仍保留并只显示收藏篇目',
          status,
        },
        {
          id: 'theme',
          title: '调整为更温暖安静的米白暖棕琥珀配色，保留翻篇字号夜读',
          acceptance_criterion: '三篇全文完整且配色温暖低饱和、对比度足够',
          status,
        },
      ];
      const rawLongPlan = JSON.stringify({ steps: longSteps('running') });
      expect(rawLongPlan.length).toBeGreaterThan(320);
      const model = new MockLanguageModelV4({
        provider: 'ailoraCompatible',
        modelId: 'plan-cache-model',
        doGenerate: [
          {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'tc_plan_1',
                toolName: 'update_plan',
                input: rawLongPlan,
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 10, reasoning: 10 },
            },
            warnings: [],
          },
          {
            content: [{ type: 'text', text: 'planned' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 200, noCache: 50, cacheRead: 150, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          },
          {
            content: [{ type: 'text', text: 'resumed' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 220, noCache: 20, cacheRead: 200, cacheWrite: 0 },
              outputTokens: { total: 8, text: 8, reasoning: 0 },
            },
            warnings: [],
          },
        ],
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'plan-cache-model',
              credentialHandle: 'cred://plan-cache',
              baseUrl: 'https://plan-cache.example.com/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () => wrapOpenAICompatibleRawToolInput(model),
      });
      const tools = {
        update_plan: tool({
          description: 'Plan',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { steps: { type: 'array' } },
            required: ['steps'],
          }),
          execute: async () => ({ ok: true, plan_version: 1 }),
        }),
      };
      const first = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_plan_compaction',
        prompt: 'plan the app',
        maxSteps: 2,
        tools,
      });
      expect(first.text).toBe('planned');
      const stepTwoAssistant = model.doGenerateCalls[1]?.prompt.find(
        (message) => message.role === 'assistant',
      );
      const stepTwoPart = stepTwoAssistant?.content.find(
        (part) => part.type === 'tool-call' && part.toolName === 'update_plan',
      ) as { input?: unknown; providerOptions?: Record<string, unknown> } | undefined;
      // ADR-0116 K2.1: hot-path multi-step loops stay strictly append-only (no Step 2 rewrite
      // of `update_plan` arguments), keeping the prompt prefix byte-identical across steps and resume.
      expect(stepTwoPart?.input).toBe(rawLongPlan);
      const stepTwoInputJson = JSON.stringify(stepTwoPart?.input);

      // A resumed generateText call after a checkpoint reuses the persisted responseMessages;
      // the assistant tool-call bytes stay identical across the resume boundary.
      const resumed = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_plan_compaction_resume',
        messages: [...(first.responseMessages ?? [])],
        maxSteps: 1,
        tools,
      });
      expect(resumed.text).toBe('resumed');
      const resumeAssistant = model.doGenerateCalls[2]?.prompt.find(
        (message) => message.role === 'assistant',
      );
      const resumePart = resumeAssistant?.content.find(
        (part) => part.type === 'tool-call' && part.toolName === 'update_plan',
      ) as { input?: unknown } | undefined;
      expect(JSON.stringify(resumePart?.input)).toBe(stepTwoInputJson);

      // Direct offline `compactPromptCacheToolInputHistory` still compacts redundant `update_plan` payloads.
      const directPlanCompacted = compactPromptCacheToolInputHistory([
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: 'tc_plan_direct',
              toolName: 'update_plan',
              input: rawLongPlan,
              providerOptions: { ailoraRawToolInput: { raw: rawLongPlan } },
            },
          ],
        },
      ] as never);
      const directPart = (
        directPlanCompacted[0] as {
          content: Array<{ input?: unknown; providerOptions?: Record<string, unknown> }>;
        }
      ).content[0];
      expect(directPart?.input).toEqual({
        steps: [
          { id: 'search', title: 'search', status: 'running' },
          { id: 'marks', title: 'marks', status: 'running' },
          { id: 'theme', title: 'theme', status: 'running' },
        ],
      });
      expect(directPart?.providerOptions?.['ailoraRawToolInput']).toBeUndefined();

      // Small update_plan payloads and other tools stay byte-identical.
      const smallRaw = '{"steps":[{"id":"s1","title":"build","status":"running"}]}';
      const smallHistory = [
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: 'tc_small',
              toolName: 'update_plan',
              input: smallRaw,
              providerOptions: { ailoraRawToolInput: { raw: smallRaw } },
            },
          ],
        },
      ];
      expect(compactPromptCacheToolInputHistory(smallHistory as never)).toBe(smallHistory);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('patches missing tool results after a truncated multi-tool response so the next round recovers', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://trunc', 'sk-trunc-test');
      const model = new MockLanguageModelV4({
        doGenerate: [
          {
            content: [
              { type: 'reasoning', text: 'plan and write in one turn' },
              {
                type: 'tool-call',
                toolCallId: 'call_plan',
                toolName: 'update_plan',
                input: JSON.stringify({ steps: [{ id: 's1', title: 'build', status: 'running' }] }),
              },
              {
                type: 'tool-call',
                toolCallId: 'call_write',
                toolName: 'write',
                input: '{"path":"apps/app/index.html","content":"<html>truncated',
              },
            ],
            finishReason: { unified: 'length', raw: 'length' },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 40, text: 10, reasoning: 30 },
            },
            warnings: [],
          },
          {
            content: [{ type: 'text', text: 'Recovered after truncation.' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 200, noCache: 50, cacheRead: 150, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          },
        ],
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'truncated-tool-model',
              credentialHandle: 'cred://trunc',
              baseUrl: 'https://trunc.example.com/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () => wrapOpenAICompatibleRawToolInput(model),
      });
      const tools = {
        update_plan: tool({
          description: 'Plan',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { steps: { type: 'array' } },
            required: ['steps'],
          }),
          execute: async () => ({ ok: true }),
        }),
        write: tool({
          description: 'Write',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          }),
          execute: async () => ({ ok: true }),
        }),
      };
      const first = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_truncated_tools',
        prompt: 'build',
        maxSteps: 3,
        tools,
      });
      const messages = [...(first.responseMessages ?? [])];
      const resultMessages = messages.filter((message) => message.role === 'tool');
      const resultIds = resultMessages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content
              .filter((part) => part.type === 'tool-result')
              .map((part) => (part as { toolCallId: string }).toolCallId)
          : [],
      );
      expect(resultIds).toContain('call_plan');
      expect(resultIds).toContain('call_write');
      const patched = resultMessages
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .find(
          (part) =>
            part.type === 'tool-result' &&
            (part as { toolCallId?: string }).toolCallId === 'call_plan',
        ) as { output?: { type?: string; value?: string } } | undefined;
      expect(patched?.output?.type).toBe('error-text');
      expect(patched?.output?.value).toContain('output token limit');
      // The completed response messages are valid input for the next round (no MissingToolResultsError).
      const second = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_truncated_tools_2',
        messages,
        maxSteps: 1,
        tools,
      });
      expect(second.text).toBe('Recovered after truncation.');
      expect(completeMissingToolResults(messages).length).toBeGreaterThanOrEqual(messages.length);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('stops a tool loop immediately after a configured terminal tool executes', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://stop', 'sk-stop-test');
      let call = 0;
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          call += 1;
          if (call === 1) {
            return {
              content: [
                {
                  type: 'tool-call',
                  toolCallId: 'call_finish',
                  toolName: 'finish',
                  input: JSON.stringify({ summary: 'Done.' }),
                },
              ],
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              usage: {
                inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 },
              },
              warnings: [],
            };
          }
          return {
            content: [{ type: 'text', text: 'Unneeded acknowledgement' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 100, noCache: 20, cacheRead: 80, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
            warnings: [],
          };
        },
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'stop-tool-model',
              credentialHandle: 'cred://stop',
              baseUrl: 'https://stop.example.com/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () => wrapOpenAICompatibleRawToolInput(model),
      });
      const result = await gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_stop_tool',
        prompt: 'finish now',
        maxSteps: 4,
        stopWhenToolNames: ['finish'],
        tools: {
          finish: tool({
            description: 'Finish',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
            }),
            execute: async () => ({ ok: true, accepted: true }),
          }),
        },
      });
      expect(result.inputTokens).toBe(100);
      expect(call).toBe(1);
      const messages = result.responseMessages ?? [];
      expect(
        messages.some(
          (message) =>
            message.role === 'tool' &&
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === 'tool-result'),
        ),
      ).toBe(true);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  describe('apps/server gateway cumulative output & repair-tree budgets', () => {
    it('caps total output tokens across multi-step tool calls and enforces repair cost per step on child runs', async () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      const tv = createTempVault();
      try {
        runMigrations(db);
        tv.vault.setSecret('cred://budget', 'sk-budget-test');
        const echoTool = {
          echo: tool({
            description: 'Echo a message',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { n: { type: 'number' } },
              required: ['n'],
            }),
            execute: async (input) => ({ ok: true, n: (input as { n: number }).n }),
          }),
        };

        let outputCalls = 0;
        const seenOutputCaps: Array<number | undefined> = [];
        const outputGateway = new ModelGateway({
          db,
          vault: tv.vault,
          catalog: {
            balanced: [
              {
                provider: 'openai_compatible',
                apiProtocol: 'openai_chat',
                modelId: 'budget-output-model',
                credentialHandle: 'cred://budget',
                baseUrl: 'https://budget.example.com/v1',
                inputCostPer1M: 0,
                outputCostPer1M: 1,
              },
            ],
          },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doGenerate: async (options) => {
                outputCalls += 1;
                const maxOutput = (options as { maxOutputTokens?: number }).maxOutputTokens;
                seenOutputCaps.push(maxOutput);
                const used = Math.min(20, maxOutput ?? 20);
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: `tc_out_${outputCalls}`,
                      toolName: 'echo',
                      input: JSON.stringify({ n: outputCalls }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: used, text: used, reasoning: 0 },
                  },
                  warnings: [],
                };
              },
            }),
        });
        const outResult = await outputGateway.generateText({
          tier: 'balanced',
          plane: 'capabilities',
          traceId: 'tr_gateway_output_cap',
          prompt: 'use echo tools',
          tools: echoTool,
          maxSteps: 6,
          maxOutputTokens: 100,
          maxTotalOutputTokens: 50,
        });
        expect(outputCalls).toBe(3);
        expect(seenOutputCaps).toEqual([50, 30, 10]);
        expect(outResult.outputTokens).toBe(50);
        const outputRows = db
          .prepare(
            "SELECT output_tokens FROM model_usage WHERE run_id IS NULL AND plane = 'capabilities' ORDER BY rowid ASC",
          )
          .all() as Array<{ output_tokens: number }>;
        expect(outputRows.reduce((sum, row) => sum + row.output_tokens, 0)).toBe(50);

        const nowIso = new Date().toISOString();
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_budget_root', 'thread_main', 'ik_budget_root', 'tr_budget_root', 'Budget Root',
                     'react', 'running', 1, 4, 100, 60000, 'async', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO runs (
             id, thread_id, parent_run_id, agent_role, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_budget_child', 'thread_main', 'run_budget_root', 'worker',
                     'ik_budget_child', 'tr_budget_child', 'Budget Child',
                     'react', 'running', 1, 4, 10, 60000, 'async', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES ('run_budget_root', 'repair_cost_guard', ?, ?)`,
          ).run(JSON.stringify({ baseline_run_cost_usd: 0, remaining_usd: 30 }), nowIso);
        });

        let repairCalls = 0;
        const seenRepairCaps: Array<number | undefined> = [];
        const repairGateway = new ModelGateway({
          db,
          vault: tv.vault,
          catalog: {
            balanced: [
              {
                provider: 'openai_compatible',
                apiProtocol: 'openai_chat',
                modelId: 'budget-repair-model',
                credentialHandle: 'cred://budget',
                baseUrl: 'https://budget.example.com/v1',
                inputCostPer1M: 0,
                outputCostPer1M: 1_000_000,
              },
            ],
          },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doGenerate: async (options) => {
                repairCalls += 1;
                const maxOutput = (options as { maxOutputTokens?: number }).maxOutputTokens;
                seenRepairCaps.push(maxOutput);
                const used = Math.min(20, maxOutput ?? 20);
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: `tc_rep_${repairCalls}`,
                      toolName: 'echo',
                      input: JSON.stringify({ n: repairCalls }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: used, text: used, reasoning: 0 },
                  },
                  warnings: [],
                };
              },
            }),
        });
        const repairResult = await repairGateway.generateText({
          tier: 'balanced',
          plane: 'capabilities',
          traceId: 'tr_gateway_repair_cap',
          runId: 'run_budget_child',
          prompt: 'repair the child run',
          tools: echoTool,
          maxSteps: 6,
        });
        expect(repairCalls).toBeGreaterThanOrEqual(2);
        expect(seenRepairCaps.every((cap) => typeof cap === 'number' && cap <= 29)).toBe(true);
        expect(seenRepairCaps[seenRepairCaps.length - 1]).toBe(1);
        expect(repairResult.outputTokens).toBe(29);
        const repairRows = db
          .prepare(
            "SELECT COALESCE(SUM(output_tokens), 0) AS out_tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage WHERE run_id = 'run_budget_child'",
          )
          .get() as { out_tokens: number; cost: number };
        expect(repairRows.out_tokens).toBe(29);
        expect(repairRows.cost).toBeLessThanOrEqual(30);
        await expect(
          repairGateway.generateText({
            tier: 'balanced',
            plane: 'capabilities',
            traceId: 'tr_gateway_repair_cap_exhausted',
            runId: 'run_budget_child',
            prompt: 'another repair call',
            tools: echoTool,
            maxSteps: 6,
          }),
        ).rejects.toMatchObject({ code: 'ERR_CONFLICT' });
      } finally {
        tv.cleanup();
        db.close();
      }
    });

    it('excludes pre-existing concurrent sibling runs from the repair cost guard', async () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      const tv = createTempVault();
      try {
        runMigrations(db);
        tv.vault.setSecret('cred://budget', 'sk-budget-test');
        const nowIso = new Date().toISOString();
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_sib_root', 'thread_main', 'ik_sib_root', 'tr_sib_root', 'Root',
                     'react', 'running', 1, 4, 1000, 60000, 'async', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO runs (
             id, thread_id, parent_run_id, agent_role, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_sib_target', 'thread_main', 'run_sib_root', 'worker',
                     'ik_sib_target', 'tr_sib_target', 'Target',
                     'react', 'running', 1, 4, 10, 60000, 'async', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO runs (
             id, thread_id, parent_run_id, agent_role, idempotency_key, trace_id, title,
             mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
             created_at, updated_at
           ) VALUES ('run_sib_sibling', 'thread_main', 'run_sib_root', 'worker',
                     'ik_sib_sibling', 'tr_sib_sibling', 'Sibling',
                     'react', 'running', 1, 4, 1000, 60000, 'async', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES ('run_sib_root', 'repair_cost_guard', ?, ?)`,
          ).run(
            JSON.stringify({
              baseline_run_cost_usd: 0,
              remaining_usd: 5,
              target_run_id: 'run_sib_target',
              excluded_run_ids: ['run_sib_sibling'],
            }),
            nowIso,
          );
          db.prepare(
            `INSERT INTO model_usage (
               id, run_id, plane, layer, provider, model,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               thinking_tokens, cache_status, latency_ms, cost_usd, created_at
             ) VALUES ('mu_sib_existing', 'run_sib_sibling', 'capabilities', 'worker', 'fake', 'fake',
                       100, 10, 0, 0, 0, 'miss', 10, 100, ?)`,
          ).run(nowIso);
        });
        let siblingCalls = 0;
        let seenCap: number | undefined;
        const siblingGateway = new ModelGateway({
          db,
          vault: tv.vault,
          catalog: {
            balanced: [
              {
                provider: 'openai_compatible',
                apiProtocol: 'openai_chat',
                modelId: 'sibling-model',
                credentialHandle: 'cred://budget',
                baseUrl: 'https://budget.example.com/v1',
                inputCostPer1M: 0,
                outputCostPer1M: 1_000_000,
              },
            ],
          },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doGenerate: async (options) => {
                siblingCalls += 1;
                seenCap = (options as { maxOutputTokens?: number }).maxOutputTokens;
                return {
                  content: [{ type: 'text', text: 'sibling ok' }],
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 8, text: 8, reasoning: 0 },
                  },
                  warnings: [],
                };
              },
            }),
        });
        const result = await siblingGateway.generateText({
          tier: 'balanced',
          plane: 'capabilities',
          traceId: 'tr_sibling_guard',
          runId: 'run_sib_sibling',
          prompt: 'continue unrelated sibling work',
          maxSteps: 1,
        });
        expect(result.text).toBe('sibling ok');
        expect(siblingCalls).toBe(1);
        expect(seenCap).toBeGreaterThan(5);
      } finally {
        tv.cleanup();
        db.close();
      }
    });
  });

  it('classifies HTTP 429 rate-limit text as retryable rate_limit (not quota) and parses Retry-After', () => {
    const rateLimited = classifyErrorDetails(
      new APICallError({
        message: 'Rate limit reached for model deepseek-v4.1-flash-1214',
        url: 'https://api.example.com/v1/chat',
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: true,
        responseHeaders: { 'retry-after': '3' },
      }),
      'tr-rate-msg',
    );
    expect(rateLimited.error.code).toBe('ERR_LLM_RATE_LIMIT');
    expect(rateLimited.errorClass).toBe('rate_limit');
    expect(rateLimited.error.retryable).toBe(true);
    expect(rateLimited.retryAfterMs).toBe(3000);

    const quota = classifyErrorDetails(
      new APICallError({
        message: 'You exceeded your current quota; quota resets next month',
        url: 'https://api.example.com/v1/chat',
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: true,
      }),
      'tr-quota-msg',
    );
    expect(quota.errorClass).toBe('quota');

    const limitReachedWithoutStatus = classifyErrorDetails(
      new Error('Rate limit reached, slow down'),
      'tr-rate-no-status',
    );
    expect(limitReachedWithoutStatus.errorClass).toBe('rate_limit');
    expect(limitReachedWithoutStatus.error.code).toBe('ERR_LLM_RATE_LIMIT');
  });
});

describe('ADR-0075 user-authoritative reasoning binding', () => {
  type Effort =
    | 'default'
    | 'off'
    | 'disabled'
    | 'enabled'
    | 'none'
    | 'minimal'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max';

  type CapturedCall = {
    readonly modelId?: string | undefined;
    readonly providerOptions?: Record<string, unknown> | undefined;
    readonly maxOutputTokens?: number | undefined;
  };
  type MockGenerateOptions = Parameters<NonNullable<MockLanguageModelV4['doGenerate']>>[0];
  type MockGenerateResult = Awaited<ReturnType<NonNullable<MockLanguageModelV4['doGenerate']>>>;

  function textResult(text = 'OK') {
    return {
      content: [{ type: 'text' as const, text }],
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 2, text: 2, reasoning: 0 },
      },
      warnings: [],
    };
  }

  function makeRelayModel(
    id: string,
    overrides: Partial<{
      modelId: string;
      reasoningEffort: Effort;
      reasoningLevels: readonly Effort[];
      maxOutputTokens: number;
    }> = {},
  ) {
    return {
      id,
      modelId: overrides.modelId ?? 'deepseek-v4.1-flash-1214',
      label: id,
      kind: 'chat' as const,
      reasoningEffort: overrides.reasoningEffort ?? ('high' as const),
      reasoningLevels: overrides.reasoningLevels ?? ['disabled', 'low', 'high', 'max'],
      ...(overrides.maxOutputTokens !== undefined
        ? { maxOutputTokens: overrides.maxOutputTokens }
        : {}),
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      enabled: true,
    };
  }

  function makeConfig(params: {
    readonly main?: ReturnType<typeof makeRelayModel>;
    readonly fallback?: ReturnType<typeof makeRelayModel>;
    readonly scenarioReasoning?: Record<string, Effort>;
    readonly providerKind?: 'openai_compatible' | 'anthropic';
    readonly apiProtocol?: 'openai_chat' | 'anthropic_messages';
    readonly baseUrl?: string;
  }) {
    const providerKind = params.providerKind ?? 'openai_compatible';
    const apiProtocol = params.apiProtocol ?? 'openai_chat';
    const baseUrl = params.baseUrl ?? 'https://127.0.0.1:19999/v1';
    const main = params.main ?? makeRelayModel('prof_main');
    const models = [
      main,
      ...(params.fallback
        ? [params.fallback]
        : [
            makeRelayModel('prof_light', {
              reasoningEffort: 'default',
              reasoningLevels: ['off', 'low', 'high'],
            }),
          ]),
    ];
    return {
      version: 2 as const,
      providers: [
        {
          id: 'prv_test',
          name: 'Test Relay',
          providerKind,
          apiProtocol,
          baseUrl,
          allowPrivateHost: true,
          credentialHandle: 'cred://primary',
          enabled: true,
          models,
        },
      ],
      assignments: {
        primaryModelRef: `prv_test:${main.id}`,
        dialogue: `prv_test:${main.id}`,
        worker: `prv_test:${main.id}`,
        router: 'prv_test:prof_light',
        quick: 'prv_test:prof_light',
        watch: 'prv_test:prof_light',
        attention: 'prv_test:prof_light',
      },
      ...(params.scenarioReasoning ? { scenarioReasoning: params.scenarioReasoning } : {}),
    };
  }

  async function setupGateway(
    config: ReturnType<typeof makeConfig>,
    onGenerate?: (
      opts: MockGenerateOptions,
      modelId: string,
    ) => Promise<MockGenerateResult> | MockGenerateResult,
  ) {
    const tv = createTempVault();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const calls: CapturedCall[] = [];
    const gateway = new ModelGateway({
      db,
      vault: tv.vault,
      catalog: {
        balanced: [
          {
            provider: config.providers[0]!.providerKind,
            apiProtocol: config.providers[0]!.apiProtocol,
            baseUrl: config.providers[0]!.baseUrl,
            modelId: config.providers[0]!.models[0]!.modelId,
            credentialHandle: 'cred://primary',
            reasoningEffort: 'high',
            reasoningLevels: ['disabled', 'low', 'high', 'max'],
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
      },
      resolveLanguageModel: (route) =>
        new MockLanguageModelV4({
          doGenerate: async (opts) => {
            calls.push({
              modelId: route.modelId,
              providerOptions: opts.providerOptions as Record<string, unknown> | undefined,
              maxOutputTokens: opts.maxOutputTokens,
            });
            return onGenerate ? onGenerate(opts, route.modelId) : textResult();
          },
        }),
    });
    await gateway.updateProvidersV2Config(config as never);
    return {
      db,
      gateway,
      calls,
      async cleanup() {
        tv.cleanup();
        db.close();
      },
    };
  }

  it('honors the visible creation tier for worker/evaluator and logs the effective reasoning level', async () => {
    // Mirrors the Settings screenshot: 深度与创作 follows the main model whose default is high.
    const h = await setupGateway(makeConfig({ main: makeRelayModel('prof_main') }));
    try {
      const worker = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        traceId: 'tr_worker_high',
        prompt: 'work',
      });
      expect(worker.text).toBe('OK');
      const evaluator = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_eval_high',
        prompt: 'verify',
        maxOutputTokens: 4096,
      });
      expect(evaluator.text).toBe('OK');

      expect(h.calls).toHaveLength(2);
      expect(h.calls[0]?.providerOptions).toEqual({
        ailoraCompatible: {
          thinking: { type: 'enabled' },
          reasoning_effort: 'high',
        },
      });
      expect(h.calls[1]?.providerOptions).toEqual({
        ailoraCompatible: {
          thinking: { type: 'enabled' },
          reasoning_effort: 'high',
        },
      });
      // High reasoning worker keeps generous 131,072 headroom without sending runaway 384k defaults (ADR-0116 K5).
      expect(h.calls[0]?.maxOutputTokens).toBe(131_072);
      // Evaluator's visible 4,096 cap keeps room for the high reasoning budget.
      expect(h.calls[1]?.maxOutputTokens).toBe(4_096 + 16_384);

      const usageRows = h.db
        .prepare('SELECT layer, reasoning_effort FROM model_usage ORDER BY rowid ASC')
        .all() as Array<{ layer: string; reasoning_effort: string }>;
      expect(usageRows.map((row) => row.reasoning_effort)).toEqual(['high', 'high']);
    } finally {
      await h.cleanup();
    }
  });

  it('reserves reasoning headroom for model-default on reasoning-capable routes without sending an explicit field', async () => {
    const h = await setupGateway(
      makeConfig({
        main: makeRelayModel('prof_main', {
          reasoningEffort: 'default' as Effort,
          reasoningLevels: ['disabled', 'low', 'high'],
        }),
      }),
    );
    try {
      const result = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_default_headroom',
        prompt: 'verify',
        maxOutputTokens: 4096,
      });
      expect(result.text).toBe('OK');
      // No explicit reasoning field is sent; provider default remains authoritative.
      expect(h.calls[0]?.providerOptions).toBeUndefined();
      // A reasoning-capable model default still reserves headroom so thinking cannot consume
      // the evaluator's visible 4,096 output cap before a tool call is emitted.
      expect(h.calls[0]?.maxOutputTokens).toBe(4096 + 8192);
      const usage = h.db
        .prepare('SELECT reasoning_effort FROM model_usage ORDER BY rowid DESC LIMIT 1')
        .get() as { reasoning_effort: string };
      expect(usage.reasoning_effort).toBe('default');
    } finally {
      await h.cleanup();
    }
  });

  it('applies explicit per-scenario reasoning levels without silent economy downgrade (ADR-0123)', async () => {
    const h = await setupGateway(
      makeConfig({
        scenarioReasoning: {
          dialogue: 'low',
          creation: 'max',
          quick: 'high',
        },
      }),
    );
    try {
      for (const scenario of ['dialogue', 'creation', 'quick', 'watch', 'steward'] as const) {
        await h.gateway.generateText({
          tier:
            scenario === 'creation' ? 'deep' : scenario === 'dialogue' ? 'balanced' : 'fast_cheap',
          scenario,
          plane:
            scenario === 'dialogue'
              ? 'interaction'
              : scenario === 'creation'
                ? 'capabilities'
                : 'steward',
          traceId: `tr_${scenario}`,
          prompt: 'hi',
        });
      }
      const efforts = h.calls.map((call) => {
        const section = (
          call.providerOptions as Record<string, Record<string, unknown>> | undefined
        )?.ailoraCompatible;
        return (
          section?.['reasoning_effort'] ??
          (section?.['thinking'] as { type?: string } | undefined)?.type
        );
      });
      // ADR-0123: zero silent economy downgrade — unset watch/steward honor prof_light's configured 'default' (provider default, never forced to 'disabled').
      expect(efforts).toEqual(['low', 'max', 'high', undefined, undefined]);

      // Explicit `disabled` still disables reasoning when user explicitly opts in, while `'default'` honors the model default.
      await h.gateway.updateProvidersV2Config({
        ...h.gateway.getProvidersV2Config(),
        scenarioReasoning: { quick: 'disabled', watch: 'low', steward: 'default' },
      });
      h.calls.length = 0;
      for (const scenario of ['quick', 'watch', 'steward'] as const) {
        await h.gateway.generateText({
          tier: 'fast_cheap',
          scenario,
          plane: 'steward',
          traceId: `tr_econ_${scenario}`,
          prompt: 'hi',
        });
      }
      expect(h.calls[0]?.providerOptions).toEqual({
        ailoraCompatible: { thinking: { type: 'disabled' } },
      });
      expect(h.calls[1]?.providerOptions).toEqual({
        ailoraCompatible: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
      });
      expect(h.calls[2]?.providerOptions).toBeUndefined();

      // Setting `watch: 'low'` does NOT leak into `quick` (unset `quick` honors prof_light's configured 'default').
      await h.gateway.updateProvidersV2Config({
        ...h.gateway.getProvidersV2Config(),
        scenarioReasoning: { watch: 'low' },
      });
      h.calls.length = 0;
      await h.gateway.generateText({
        tier: 'fast_cheap',
        scenario: 'quick',
        plane: 'steward',
        traceId: 'tr_legacy_watch',
        prompt: 'hi',
      });
      expect(h.calls[0]?.providerOptions).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it('resolves fallback bindings without downgrading explicit levels and fails closed when none declares it', async () => {
    const unsupported = {
      provider: 'openai_compatible' as const,
      apiProtocol: 'openai_chat' as const,
      modelId: 'relay-unsupported',
      credentialHandle: 'cred://primary',
      baseUrl: 'https://127.0.0.1:19999/v1',
      reasoningEffort: 'high' as const,
      reasoningLevels: ['disabled', 'low'] as const,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const supported = {
      ...unsupported,
      modelId: 'relay-supported',
      reasoningLevels: ['disabled', 'low', 'high', 'max'] as const,
    };
    const bindings = resolveScenarioBindings({
      scenario: 'creation',
      candidates: [unsupported, supported],
      scenarioReasoning: { creation: 'high' },
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.candidate.modelId).toBe('relay-supported');
    expect(bindings[0]?.reasoningLevel).toBe('high');
    expect(() =>
      resolveScenarioBindings({
        scenario: 'creation',
        candidates: [unsupported],
        scenarioReasoning: { creation: 'high' },
      }),
    ).toThrowError(/reasoning level "high"/);

    const h = await setupGateway(
      makeConfig({
        main: makeRelayModel('prof_main', { reasoningLevels: ['disabled', 'low', 'high', 'max'] }),
        fallback: makeRelayModel('prof_fallback', {
          reasoningEffort: 'low',
          reasoningLevels: ['disabled', 'low'],
        }),
        scenarioReasoning: { creation: 'high', dialogue: 'high', quick: 'high' },
      }),
    );
    try {
      await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        traceId: 'tr_fallback_high',
        prompt: 'work',
      });
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]?.providerOptions).toEqual({
        ailoraCompatible: {
          thinking: { type: 'enabled' },
          reasoning_effort: 'high',
        },
      });
    } finally {
      await h.cleanup();
    }
  });

  it('round-trips reasoningLevels and rejects invalid explicit reasoning configuration on save', async () => {
    const studio = {
      profiles: [
        {
          id: 'prof_main',
          name: 'Main',
          provider: 'openai_compatible' as const,
          apiProtocol: 'openai_chat' as const,
          baseUrl: 'https://api.example.com/v1',
          modelId: 'deepseek-v4.1-flash-1214',
          credentialHandle: 'cred://primary',
          reasoningEffort: 'high' as const,
          reasoningLevels: ['disabled', 'low', 'high', 'max'] as const,
          reasoningParamMap: '{"thinking": {"type": reasoningLevel}}',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
      defaultProfileId: 'prof_main',
      assignments: { dialogue: 'prof_main', creation: 'prof_main' },
      scenarioReasoning: { creation: 'high' as const },
    };
    const v2 = synthesizeProvidersV2FromStudio(studio as never);
    expect(v2.providers[0]?.models[0]?.reasoningLevels).toEqual(['disabled', 'low', 'high', 'max']);
    expect(v2.providers[0]?.models[0]?.reasoningParamMap).toBe(
      '{"thinking": {"type": reasoningLevel}}',
    );
    const roundTripped = compileProvidersV2ToStudio(v2);
    expect(roundTripped.profiles[0]?.reasoningLevels).toEqual(['disabled', 'low', 'high', 'max']);
    expect(roundTripped.profiles[0]?.reasoningEffort).toBe('high');
    expect(roundTripped.scenarioReasoning?.creation).toBe('high');

    const tv = createTempVault();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const gateway = new ModelGateway({ db, vault: tv.vault, catalog: { balanced: [] } });
      await expect(
        gateway.updateProvidersV2Config({
          ...v2,
          providers: v2.providers.map((provider) => ({
            ...provider,
            models: provider.models.map((model) => ({
              ...model,
              reasoningEffort: 'max' as const,
              reasoningLevels: ['low', 'high'] as const,
            })),
          })),
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      await expect(
        gateway.updateProvidersV2Config({
          ...v2,
          scenarioReasoning: { creation: 'max' },
          providers: v2.providers.map((provider) => ({
            ...provider,
            models: provider.models.map((model) => ({
              ...model,
              reasoningLevels: ['disabled', 'low', 'high'] as const,
            })),
          })),
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      // Empty levels declare a non-reasoning model; explicit reasoning effort is rejected.
      await expect(
        gateway.updateProvidersV2Config({
          ...v2,
          scenarioReasoning: undefined,
          providers: v2.providers.map((provider) => ({
            ...provider,
            models: provider.models.map((model) => ({
              ...model,
              reasoningEffort: 'high' as const,
              reasoningLevels: [] as const,
            })),
          })),
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('keeps compact output caps when reasoning is off/non-reasoning and fails closed on Anthropic budget conflicts', async () => {
    const off = await setupGateway(
      makeConfig({
        main: makeRelayModel('prof_main', {
          modelId: 'deepseek-v4.1-flash-1214',
          reasoningEffort: 'disabled',
          reasoningLevels: ['disabled', 'low', 'high', 'max'],
          maxOutputTokens: 100_000,
        }),
        scenarioReasoning: { creation: 'disabled' },
      }),
    );
    try {
      await off.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_off_cap',
        prompt: 'hi',
      });
      expect(off.calls[0]?.providerOptions).toEqual({
        ailoraCompatible: { thinking: { type: 'disabled' } },
      });
      // Creation default ceiling is min(modelMax, 131,072) -> 100,000 for this 100k model.
      expect(off.calls[0]?.maxOutputTokens).toBe(100_000);
    } finally {
      await off.cleanup();
    }

    const anthropic = await setupGateway(
      makeConfig({
        providerKind: 'anthropic',
        apiProtocol: 'anthropic_messages',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        main: makeRelayModel('prof_main', {
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          reasoningLevels: ['off', 'low', 'medium', 'high'],
          maxOutputTokens: 128_000,
        }),
        scenarioReasoning: { creation: 'high' },
      }),
    );
    try {
      await anthropic.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_anthropic_budget',
        prompt: 'verify',
        maxOutputTokens: 4096,
      });
      // ADR-0116 K4: pass visible output tokens (4096) without double-adding thinkingBudget,
      // because `@ai-sdk/anthropic` adds `budgetTokens` when building wire `max_tokens`.
      expect(anthropic.calls[0]?.maxOutputTokens).toBe(4096);
      expect(anthropic.calls[0]?.providerOptions).toEqual({
        anthropic: {
          cacheControl: { type: 'ephemeral' },
          thinking: { type: 'enabled', budgetTokens: 16_384 },
        },
      });
      await anthropic.gateway.updateProvidersV2Config({
        ...anthropic.gateway.getProvidersV2Config(),
        providers: anthropic.gateway.getProvidersV2Config().providers.map((provider) => ({
          ...provider,
          models: provider.models.map((model) => ({
            ...model,
            maxOutputTokens: 17_000,
          })),
        })),
      });
      await expect(
        anthropic.gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'verifier',
          traceId: 'tr_anthropic_budget_fail',
          prompt: 'verify',
          maxOutputTokens: 4096,
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_OUTPUT_BUDGET' });
    } finally {
      await anthropic.cleanup();
    }
  });

  it('accepts off/default no-op reasoning for non-reasoning models and normalizes legacy default levels', async () => {
    const config = makeConfig({
      main: makeRelayModel('prof_main', {
        modelId: 'gpt-4o',
        reasoningEffort: 'off',
        reasoningLevels: [],
      }),
    });
    const h = await setupGateway(config as never);
    try {
      const response = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_non_reasoning_off',
        prompt: 'hi',
      });
      expect(response.text).toBe('OK');
      expect(h.calls[0]?.providerOptions).toBeUndefined();
      expect(h.calls[0]?.maxOutputTokens).toBe(16_384);
      const usageRow = h.db
        .prepare('SELECT reasoning_effort FROM model_usage ORDER BY rowid DESC LIMIT 1')
        .get() as { reasoning_effort: string };
      expect(usageRow.reasoning_effort).toBe('default');

      const raw = h.gateway.getProvidersV2Config();
      const withLegacyLevels = {
        ...raw,
        providers: raw.providers.map((provider) => ({
          ...provider,
          models: provider.models.map((model) =>
            model.id === 'prof_main'
              ? {
                  ...model,
                  reasoningEffort: 'low' as const,
                  reasoningLevels: ['default', 'low'] as readonly string[],
                }
              : model,
          ),
        })),
      };
      const validated = await validateProvidersV2Payload(withLegacyLevels);
      expect(
        validated.providers[0]?.models.find((model) => model.id === 'prof_main')?.reasoningLevels,
      ).toEqual(['low']);
      await h.gateway.updateProvidersV2Config(withLegacyLevels as never);
      expect(
        h.gateway
          .getProvidersV2Config()
          .providers[0]?.models.find((model) => model.id === 'prof_main')?.reasoningLevels,
      ).toEqual(['low']);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps connection tests valid when reasoning is enabled on Anthropic', async () => {
    const h = await setupGateway(
      makeConfig({
        providerKind: 'anthropic',
        apiProtocol: 'anthropic_messages',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        main: makeRelayModel('prof_main', {
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          reasoningLevels: ['off', 'low', 'medium', 'high'],
          maxOutputTokens: 128_000,
        }),
        scenarioReasoning: { creation: 'high' },
      }),
    );
    try {
      const result = await h.gateway.testConnection({ profileId: 'prof_main' });
      expect(result.ok).toBe(true);
      expect(h.calls).toHaveLength(1);
      // ADR-0116 K4: visible output (16) is passed to `@ai-sdk/anthropic`, which adds budgetTokens once.
      expect(h.calls[0]?.maxOutputTokens).toBe(16);
      expect(h.calls[0]?.providerOptions).toEqual({
        anthropic: {
          cacheControl: { type: 'ephemeral' },
          thinking: { type: 'enabled', budgetTokens: 16_384 },
        },
      });
      // A maxTotalOutputTokens-only call (no maxOutputTokens) must not assume a 1024 visible floor.
      await h.gateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr_total_cap_only',
        prompt: 'hi',
        maxTotalOutputTokens: 50,
      });
      expect(h.calls[1]?.maxOutputTokens).toBe(50);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps per-step reasoning headroom across multi-step tool calls and fails closed on provider budget rejection', async () => {
    let step = 0;
    const multi = await setupGateway(
      makeConfig({
        providerKind: 'anthropic',
        apiProtocol: 'anthropic_messages',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        main: makeRelayModel('prof_main', {
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          reasoningLevels: ['off', 'low', 'medium', 'high'],
          maxOutputTokens: 128_000,
        }),
        scenarioReasoning: { dialogue: 'high', creation: 'high' },
      }),
      () => {
        step += 1;
        if (step === 1) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call_echo',
                toolName: 'echo',
                input: JSON.stringify({ msg: 'hello' }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 500, text: 500, reasoning: 0 },
            },
            warnings: [],
          };
        }
        return textResult('done');
      },
    );
    try {
      const result = await multi.gateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr_multistep_anthropic_budget',
        prompt: 'use echo',
        maxSteps: 2,
        maxOutputTokens: 600,
        maxTotalOutputTokens: 600,
        tools: {
          echo: tool({
            description: 'Echo',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { msg: { type: 'string' } },
              required: ['msg'],
            }),
            execute: async () => ({ ok: true }),
          }),
        },
      });
      expect(result.text).toBe('done');
      expect(multi.calls).toHaveLength(2);
      // Visible per-step allowance stays 600 on both steps (SDK adds 16_384 thinkingBudget once).
      expect(multi.calls[0]?.maxOutputTokens).toBe(600);
      expect(multi.calls[1]?.maxOutputTokens).toBe(600);
    } finally {
      await multi.cleanup();
    }

    const failing = await setupGateway(
      makeConfig({
        providerKind: 'anthropic',
        apiProtocol: 'anthropic_messages',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        main: makeRelayModel('prof_main', {
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          reasoningLevels: ['off', 'low', 'medium', 'high'],
          maxOutputTokens: 128_000,
        }),
        fallback: makeRelayModel('prof_fallback', {
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'low',
          reasoningLevels: ['off', 'low'],
        }),
        scenarioReasoning: { creation: 'high' },
      }),
      () => {
        throw new APICallError({
          message: 'max_tokens must be greater than thinking.budget_tokens',
          url: 'https://127.0.0.1:19999/anthropic/v1/messages',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({
            error: { message: 'max_tokens must be greater than thinking.budget_tokens' },
          }),
          isRetryable: false,
        });
      },
    );
    try {
      await expect(
        failing.gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'verifier',
          traceId: 'tr_provider_budget_error',
          prompt: 'verify',
          maxOutputTokens: 4096,
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_OUTPUT_BUDGET' });
      // Must not retry with stripped reasoning_effort fields or fall back to a lower level.
      expect(failing.calls).toHaveLength(1);
    } finally {
      await failing.cleanup();
    }
  });

  it('never strips user reasoning on an unrelated generic 400 and never poisons the route', async () => {
    let attempts = 0;
    const h = await setupGateway(makeConfig({ main: makeRelayModel('prof_main') }), () => {
      attempts += 1;
      if (attempts === 1) {
        throw new APICallError({
          message: 'Invalid schema for function echo: required field missing',
          url: 'https://127.0.0.1:19999/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      return textResult();
    });
    try {
      await expect(
        h.gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          traceId: 'tr_generic_400',
          prompt: 'work',
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_INVALID' });
      expect(attempts).toBe(1);
      const retry = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: 'tr_generic_400_next',
        prompt: 'work again',
      });
      expect(retry.text).toBe('OK');
      expect(attempts).toBe(2);
      const section = (
        h.calls[1]?.providerOptions as Record<string, Record<string, unknown>> | undefined
      )?.['ailoraCompatible'];
      expect(section?.['reasoning_effort']).toBe('high');
    } finally {
      await h.cleanup();
    }
  });

  it('persists prompt_cache_key strip across calls without stripping reasoning fields', async () => {
    const tv = createTempVault();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      tv.vault.setSecret('cred://test', 'sk-test-v2');
      let attempts = 0;
      const stripSets: Array<ReadonlySet<string> | undefined> = [];
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              apiProtocol: 'openai_chat',
              modelId: 'relay-model',
              credentialHandle: 'cred://test',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
              maxOutputTokens: 65_536,
              reasoningEffort: 'high',
              reasoningLevels: ['disabled', 'low', 'high'],
            },
          ],
        },
        baseBackoffMs: 1,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (_route, runtimeOpts) => {
          stripSets.push(runtimeOpts?.stripBodyFields);
          return new MockLanguageModelV4({
            doGenerate: async () => {
              attempts += 1;
              if (attempts === 1) {
                throw new APICallError({
                  message: 'Unknown field: prompt_cache_key is unsupported',
                  url: 'https://relay.example.com/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              }
              return {
                content: [{ type: 'text', text: 'OK' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
              };
            },
          });
        },
      });
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_persist_cache_1',
        cacheKey: 'ck_one',
        prompt: 'one',
      });
      expect(attempts).toBe(2);
      expect(stripSets[1]?.has('prompt_cache_key')).toBe(true);
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_persist_cache_2',
        cacheKey: 'ck_two',
        prompt: 'two',
      });
      expect(attempts).toBe(3);
      expect(stripSets[2]?.has('prompt_cache_key')).toBe(true);
      expect(stripSets[2]?.has('reasoning_effort')).toBe(false);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('reserves model-default headroom without failing closed on a smaller model ceiling', async () => {
    const h = await setupGateway(
      makeConfig({
        main: makeRelayModel('prof_main', {
          reasoningEffort: 'default' as Effort,
          reasoningLevels: ['disabled', 'low', 'high'],
          maxOutputTokens: 8_192,
        }),
      }),
    );
    try {
      const result = await h.gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        traceId: 'tr_default_small_ceiling',
        prompt: 'verify',
        maxOutputTokens: 4096,
      });
      expect(result.text).toBe('OK');
      expect(h.calls[0]?.providerOptions).toBeUndefined();
      expect(h.calls[0]?.maxOutputTokens).toBe(8_192);
    } finally {
      await h.cleanup();
    }
  });

  it('validates scenario reasoning against exact compiled assignments and ignores disabled profiles', async () => {
    const tv = createTempVault();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const gateway = new ModelGateway({ db, vault: tv.vault, catalog: { balanced: [] } });
      const baseProvider = {
        name: 'Enabled',
        providerKind: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        baseUrl: 'https://127.0.0.1:19999/v1',
        allowPrivateHost: true,
        credentialHandle: 'cred://primary',
        enabled: true,
      };
      const danglingRouterConfig = {
        version: 2 as const,
        providers: [
          {
            ...baseProvider,
            id: 'p1',
            models: [
              {
                id: 'main',
                modelId: 'deepseek-v4.1-flash-1214',
                label: 'Main',
                kind: 'chat' as const,
                reasoningEffort: 'low' as const,
                reasoningLevels: ['off', 'low', 'high'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'light',
                modelId: 'qwen3.8-max',
                label: 'Light',
                kind: 'chat' as const,
                reasoningEffort: 'low' as const,
                reasoningLevels: ['off', 'low'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'p1:main',
          dialogue: 'p1:main',
          worker: 'p1:main',
          router: 'missing:ref',
          quick: 'p1:main',
          lightweightModelRef: 'p1:light',
        },
        scenarioReasoning: { quick: 'high' as const },
      };
      await expect(
        gateway.updateProvidersV2Config(danglingRouterConfig as never),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

      const lightweightPolicyBase = {
        version: 2 as const,
        providers: [
          {
            ...baseProvider,
            id: 'p1',
            models: [
              {
                id: 'model_a',
                modelId: 'deepseek-v4.1-flash-1214',
                label: 'Model A',
                kind: 'chat' as const,
                reasoningEffort: 'low' as const,
                reasoningLevels: ['off', 'low'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'model_b',
                modelId: 'deepseek-v4.1-flash-1214',
                label: 'Model B',
                kind: 'chat' as const,
                reasoningEffort: 'low' as const,
                reasoningLevels: ['off', 'low', 'high'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'p1:model_a',
          dialogue: 'p1:model_a',
          worker: 'p1:model_a',
          quick: 'p1:model_a',
          watch: 'p1:model_b',
          attention: 'p1:model_b',
        },
      };
      // ADR-0116 K5: `quick` is decoupled from `watch`/`steward`, so `watch: 'high'` applies
      // only to `watch`/`steward` (model_b, which declares `high`) and succeeds, whereas
      // `quick: 'high'` fails validation against model_a (which lacks `high`).
      await expect(
        gateway.updateProvidersV2Config({
          ...lightweightPolicyBase,
          scenarioReasoning: { watch: 'high' as const },
        } as never),
      ).resolves.toBeDefined();
      await expect(
        gateway.updateProvidersV2Config({
          ...lightweightPolicyBase,
          scenarioReasoning: { quick: 'high' as const },
        } as never),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      await expect(
        gateway.updateProvidersV2Config({
          ...lightweightPolicyBase,
          scenarioReasoning: { quick: 'default' as const, watch: 'high' as const },
        } as never),
      ).resolves.toBeDefined();

      const disabledConfig = {
        ...danglingRouterConfig,
        providers: [
          {
            ...baseProvider,
            id: 'p1',
            models: [
              {
                id: 'main',
                modelId: 'deepseek-v4.1-flash-1214',
                label: 'Main',
                kind: 'chat' as const,
                reasoningEffort: 'low' as const,
                reasoningLevels: ['off', 'low'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
          {
            ...baseProvider,
            id: 'p2',
            name: 'Disabled',
            enabled: false,
            models: [
              {
                id: 'disabled_high',
                modelId: 'deepseek-v4.1-flash-1214',
                label: 'Disabled High',
                kind: 'chat' as const,
                reasoningEffort: 'high' as const,
                reasoningLevels: ['off', 'low', 'high'],
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'p1:main',
          dialogue: 'p2:disabled_high',
          worker: 'p1:main',
        },
        scenarioReasoning: { dialogue: 'high' as const },
      };
      await expect(gateway.updateProvidersV2Config(disabledConfig as never)).rejects.toMatchObject({
        code: 'ERR_VALIDATION',
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('ADR-0089: estimates conservative non-zero fallback cost for unpriced remote/relay models while keeping local private hosts free', () => {
    const remoteUnpriced = estimateCostUsd(
      {
        provider: 'openai_compatible',
        modelId: 'my-relay-unknown-model',
        credentialHandle: 'cred://relay',
        baseUrl: 'https://relay.example.com/v1',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        allowPrivateHost: false,
      },
      { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0 },
    );
    // Conservative fallback: $3/1M input + $15/1M output => $3.00 + $1.50 = $4.50
    expect(remoteUnpriced).toBeCloseTo(4.5, 4);

    const localOllama = estimateCostUsd(
      {
        provider: 'openai_compatible',
        modelId: 'my-local-llama',
        credentialHandle: 'cred://ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        allowPrivateHost: true,
      },
      { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0 },
    );
    expect(localOllama).toBe(0);
  });

  it('ADR-0089: scopes rate-limit cooldown per model (allowing sibling relay failover) and retries streamText open and embed() cleanly', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const tv = createTempVault();
    try {
      tv.vault.setSecret('cred://shared-relay', 'relay-key-12345');
      const rateLimitErr = new APICallError({
        message: 'Rate limit exceeded for model-a',
        url: 'https://relay.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: {},
        isRetryable: true,
      });
      const authErr = new APICallError({
        message: 'Invalid API key',
        url: 'https://relay.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 401,
        responseHeaders: {},
        isRetryable: false,
      });

      const modelCalls: string[] = [];
      let streamOpenAttempts = 0;
      let embedAttempts = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'model-a',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'model-b',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [],
          embedding: [
            {
              provider: 'openai_compatible',
              modelId: 'embed-a',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 0.1,
              outputCostPer1M: 0,
            },
            {
              provider: 'openai_compatible',
              modelId: 'embed-b',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 0.1,
              outputCostPer1M: 0,
            },
          ],
        },
        baseBackoffMs: 0,
        rateLimitBackoffMs: 0,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              modelCalls.push(route.modelId);
              if (route.modelId === 'model-a') throw rateLimitErr;
              return {
                content: [{ type: 'text', text: 'served by sibling model-b' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            },
            doStream: async () => {
              streamOpenAttempts += 1;
              if (streamOpenAttempts === 1) throw rateLimitErr;
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 's1' },
                    { type: 'text-delta', id: 's1', delta: 'stream recovered' },
                    { type: 'text-end', id: 's1' },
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
        resolveEmbeddingModel: (route) =>
          new MockEmbeddingModelV4({
            doEmbed: async () => {
              embedAttempts += 1;
              if (route.modelId === 'embed-a') throw rateLimitErr;
              return {
                embeddings: [[0.1, 0.2, 0.3]],
                usage: { tokens: 8 },
                warnings: [],
              };
            },
          }),
      });

      // 1. 429 on model-a retries same route, then fails over to sibling model-b sharing cred://shared-relay.
      const res = await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_sibling_failover',
        prompt: 'hello',
      });
      expect(res.text).toBe('served by sibling model-b');
      expect(modelCalls).toEqual(['model-a', 'model-a', 'model-b']);

      // 2. streamText retries transient open failure on model-b (model-a is cooling, model-b succeeds on attempt 2).
      const streamHandle = await gateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_stream_retry',
        prompt: 'hello stream',
      });
      let streamed = '';
      for await (const delta of streamHandle.textStream) streamed += delta;
      await streamHandle.finalize();
      expect(streamed).toBe('stream recovered');
      expect(streamOpenAttempts).toBe(2);

      // 3. embed() retries transient failure on embed-a and fails over to embed-b.
      const vec = await gateway.embed({
        value: 'hello',
        plane: 'steward',
        traceId: 'tr_embed_failover',
      });
      expect(vec.embedding).toEqual([0.1, 0.2, 0.3]);
      expect(embedAttempts).toBe(3);

      // 4. Auth 401 cools the shared credential so sibling model-b is skipped immediately too.
      const authCalls: string[] = [];
      const authGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'model-a',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'model-b',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [],
          embedding: [],
        },
        baseBackoffMs: 0,
        rateLimitBackoffMs: 0,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              authCalls.push(route.modelId);
              throw authErr;
            },
          }),
      });
      await expect(
        authGateway.generateText({
          tier: 'balanced',
          plane: 'interaction',
          traceId: 'tr_auth_cool',
          prompt: 'hi',
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_AUTH' });
      // model-b shares the cooling credential so it is skipped without wasting an extra call.
      expect(authCalls).toEqual(['model-a']);

      // 5. M4: caller AbortSignal abort never poisons route cooldown or fails over, and
      // recovering on attempt 2 clears cooldown so the next request still hits primary model-a.
      const abortCalls: string[] = [];
      let primaryFlakes = 1;
      const m4Gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'primary-a',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'fallback-b',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [],
          embedding: [],
        },
        baseBackoffMs: 0,
        rateLimitBackoffMs: 0,
        maxAttemptsPerRoute: 2,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              abortCalls.push(route.modelId);
              if (abortCalls.length === 1) {
                throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
              }
              if (route.modelId === 'primary-a' && primaryFlakes > 0) {
                primaryFlakes -= 1;
                throw rateLimitErr;
              }
              return {
                content: [{ type: 'text', text: `served by ${route.modelId}` }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      const abortedController = new AbortController();
      abortedController.abort();
      await expect(
        m4Gateway.generateText({
          tier: 'balanced',
          plane: 'interaction',
          traceId: 'tr_m4_abort',
          prompt: 'stop',
          abortSignal: abortedController.signal,
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
      // Aborted call must NOT fail over to fallback-b.
      expect(abortCalls).toEqual(['primary-a']);

      // Next call still routes to primary-a (not cooled down by abort), flakes once on 429,
      // recovers on attempt 2, AND clears cooldown so the following call also hits primary-a.
      const recovered = await m4Gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_m4_recover',
        prompt: 'recover',
      });
      expect(recovered.model).toBe('primary-a');
      const subsequent = await m4Gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_m4_after_recover',
        prompt: 'still primary',
      });
      expect(subsequent.model).toBe('primary-a');
      expect(abortCalls).toEqual(['primary-a', 'primary-a', 'primary-a', 'primary-a']);

      // 6. R2-M2: credentialCooldownSignature clears on recovery (so primary isn't stuck for 10 min),
      // and streamText open() followed by a 400 error in next() does NOT clear an active cooldown.
      const credCalls: string[] = [];
      let failAuthOnce = true;
      const credRecoveryGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'cred-primary',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'cred-fallback',
              credentialHandle: 'cred://other-relay',
              baseUrl: 'https://other.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [
            {
              provider: 'openai_compatible',
              modelId: 'cred-primary',
              credentialHandle: 'cred://shared-relay',
              baseUrl: 'https://relay.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          embedding: [],
        },
        baseBackoffMs: 0,
        rateLimitBackoffMs: 0,
        maxAttemptsPerRoute: 1,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              credCalls.push(route.modelId);
              if (route.modelId === 'cred-primary' && failAuthOnce) {
                failAuthOnce = false;
                throw authErr;
              }
              return {
                content: [{ type: 'text', text: `ok:${route.modelId}` }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 3, text: 3, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      // First call on balanced hits 401 on cred-primary -> cools cred://shared-relay -> falls over to cred-fallback.
      const r1 = await credRecoveryGateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_r2_cred_1',
        prompt: '1',
      });
      expect(r1.model).toBe('cred-fallback');
      // Single-route fast_cheap forces cred-primary which now succeeds -> clears credentialCooldownSignature.
      const r2 = await credRecoveryGateway.generateText({
        tier: 'fast_cheap',
        plane: 'interaction',
        traceId: 'tr_r2_cred_2',
        prompt: '2',
      });
      expect(r2.model).toBe('cred-primary');
      // Subsequent balanced call MUST return to cred-primary (credential cooldown cleared!).
      const r3 = await credRecoveryGateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_r2_cred_3',
        prompt: '3',
      });
      expect(r3.model).toBe('cred-primary');
      expect(credCalls).toEqual(['cred-primary', 'cred-fallback', 'cred-primary', 'cred-primary']);

      // 7. Runaway stream circuit breakers (stream_max_duration / stream_max_bytes) must NOT
      // same-route-retry 3x — ModelGateway fails over immediately after 1 attempt on the runaway route.
      const makeStageTimeout = (phase: 'stream_max_duration' | 'stream_max_bytes') => {
        const err = new Error(`runaway ${phase}`) as Error & {
          stageDetails?: Record<string, unknown>;
        };
        err.name = 'TimeoutError';
        err.stageDetails = {
          timeout_phase: phase,
          headers_ms: 100,
          first_chunk_ms: 150,
          stream_ms: 360_000,
          total_ms: 360_100,
        };
        return err;
      };
      const runawayGenCalls: string[] = [];
      const runawayStreamCalls: string[] = [];
      const runawayGateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'runaway-primary',
              credentialHandle: 'cred://runaway-a',
              baseUrl: 'https://a.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'steady-fallback',
              credentialHandle: 'cred://runaway-b',
              baseUrl: 'https://b.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          fast_cheap: [
            {
              provider: 'openai_compatible',
              modelId: 'runaway-stream-primary',
              credentialHandle: 'cred://runaway-stream-a',
              baseUrl: 'https://as.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
            {
              provider: 'openai_compatible',
              modelId: 'steady-fallback',
              credentialHandle: 'cred://runaway-b',
              baseUrl: 'https://b.example.com/v1',
              inputCostPer1M: 1,
              outputCostPer1M: 2,
            },
          ],
          embedding: [],
        },
        baseBackoffMs: 0,
        rateLimitBackoffMs: 0,
        maxAttemptsPerRoute: 3,
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              runawayGenCalls.push(route.modelId);
              if (route.modelId === 'runaway-primary') {
                throw makeStageTimeout('stream_max_duration');
              }
              return {
                content: [{ type: 'text', text: 'fallback-ok' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
                warnings: [],
              };
            },
            doStream: async () => {
              runawayStreamCalls.push(route.modelId);
              if (route.modelId === 'runaway-stream-primary') {
                return {
                  stream: new ReadableStream({
                    start(controller) {
                      controller.error(makeStageTimeout('stream_max_bytes'));
                    },
                  }),
                };
              }
              return {
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue({ type: 'text-start', id: 't1' });
                    controller.enqueue({ type: 'text-delta', id: 't1', delta: 'stream-fallback' });
                    controller.enqueue({ type: 'text-end', id: 't1' });
                    controller.enqueue({
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 2, text: 2, reasoning: 0 },
                      },
                    });
                    controller.close();
                  },
                }),
              };
            },
          }),
      });
      const rg = await runawayGateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_runaway_gen',
        prompt: 'hi',
      });
      expect(rg.model).toBe('steady-fallback');
      expect(runawayGenCalls).toEqual(['runaway-primary', 'steady-fallback']);

      const rsHandle = await runawayGateway.streamText({
        tier: 'fast_cheap',
        plane: 'interaction',
        traceId: 'tr_runaway_stream',
        prompt: 'hi',
      });
      let streamedText = '';
      for await (const chunk of rsHandle.textStream) {
        streamedText += chunk;
      }
      expect(streamedText).toBe('stream-fallback');
      expect(runawayStreamCalls).toEqual(['runaway-stream-primary', 'steady-fallback']);
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});
