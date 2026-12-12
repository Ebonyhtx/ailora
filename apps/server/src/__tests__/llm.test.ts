import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError } from 'ai';
import { MockEmbeddingModelV4, MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  ModelGateway,
  OtelGenAiAdapter,
  buildPrefixStablePrompt,
  createLanguageModelForRoute,
  type TierCatalog,
} from '../llm/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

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
      localTimeIso: '2026-12-12T08:00:00Z',
      focusMode: 'work',
      archivalClaims: ['Claim A'],
      recentTurnsText: 'Hi Ailora',
    });
    const turn2 = buildPrefixStablePrompt({
      systemContract: 'Be calm and concise.',
      characterPersona: 'Ailora desk companion',
      toolSchemasJson: '{"tools":["search"]}',
      pinnedCoreMemory: 'User prefers paper-like quiet UI.',
      localTimeIso: '2026-12-12T15:30:00Z',
      focusMode: 'deep_focus',
      archivalClaims: ['Claim B', 'Claim C'],
      recentTurnsText: 'New message turn',
    });

    expect(turn1.prefixSha256).toBe(turn2.prefixSha256);
    expect(turn1.dynamicSuffix).not.toBe(turn2.dynamicSuffix);
  });

  it('disables raw content capture by default and redacts opted-in debug payloads', () => {
    const redactor = new SecretRedactor();
    redactor.registerSecret('vault_secret_token_999');

    const safeOtel = new OtelGenAiAdapter({ redactor });
    const hidden = safeOtel.recordSpan({
      traceId: 'tr-1',
      plane: 'interaction',
      operation: 'chat',
      system: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 42,
      status: 'ok',
      rawContentForDebug: 'Secret vault_secret_token_999',
    });
    expect(hidden.attributes['ailora.content_captured']).toBe(false);
    expect(hidden.redactedPreview).toBeUndefined();

    const debugOtel = new OtelGenAiAdapter({ captureContent: true, redactor });
    const captured = debugOtel.recordSpan({
      traceId: 'tr-2',
      plane: 'interaction',
      operation: 'chat',
      system: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 12,
      status: 'ok',
      rawContentForDebug: 'Leaky Bearer top.secret.jwt and vault_secret_token_999',
    });
    expect(captured.attributes['ailora.content_captured']).toBe(true);
    expect(captured.redactedPreview).toBe('Leaky [REDACTED] and [REDACTED]');
  });
});

describe('apps/server ModelGateway billing, fallback & SSRF guards', () => {
  it('writes single-authority model_usage rows and handles retryable fallback vs non-retryable auth halt', async () => {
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
      let unreachableFallbackCalls = 0;

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog,
        baseBackoffMs: 1,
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
              unreachableFallbackCalls += 1;
              return {
                content: [{ type: 'text', text: 'Should never execute' }],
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

      await expect(
        gateway.generateText({
          tier: 'fast_cheap',
          plane: 'steward',
          traceId: 'tr-auth-err',
          prompt: 'Summarize',
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_AUTH', retryable: false });
      expect(unreachableFallbackCalls).toBe(0);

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
      expect(summary.length).toBe(2);
    } finally {
      tv.cleanup();
      db.close();
    }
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
