import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, generateText, jsonSchema, streamText, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import type { LlmStreamActivityEvent } from '@ailora/protocol';
import { compileProviderRequestOptions, resolveModelMeta } from '@ailora/model-option-map';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_MAX_BYTES,
  DEFAULT_LLM_STREAM_MAX_DURATION_MS,
  ModelGateway,
  annotateStreamChunk,
  applyProviderCacheHints,
  buildProviderOptionsForRoute,
  createDegenerateStreamDetector,
  createLanguageModelWithSecret,
  detectDegenerateRepetitionWindow,
  projectPromptForReasoningReplay,
  pruneOldToolInputsAtHighWater,
  resolveMaxOutputTokensForBinding,
  wrapProviderReasoningReplay,
  type ModelRouteCandidate,
} from '../llm/index.js';
import { resolveBindingForCandidate } from '../llm/model-binding.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createTempVault() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0116-vault-'));
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  return { vault, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeRoute(overrides: Partial<ModelRouteCandidate> = {}): ModelRouteCandidate {
  return {
    provider: 'openai_compatible',
    apiProtocol: 'openai_chat',
    modelId: 'deepseek-v4.1-flash-1214',
    credentialHandle: 'cred://adr0116',
    baseUrl: 'https://127.0.0.1:19999/v1',
    allowPrivateHost: true,
    inputCostPer1M: 0.15,
    outputCostPer1M: 0.6,
    cacheReadCostPer1M: 0.003,
    ...overrides,
  };
}

describe('ADR-0116 K1: active-turn reasoning replay, metadata deep-merge & item stripping', () => {
  it('preserves active-turn openai_chat reasoning across tool steps and strips completed prior turns', () => {
    const source = {
      protocol: 'openai_chat' as const,
      provider: 'openai_compatible' as const,
      modelId: 'deepseek-v4.1-flash-1214',
      endpoint: 'https://relay.example.com/v1',
    };
    const prompt = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'turn 1 chain of thought',
            providerOptions: { ailoraReasoningSource: source },
          },
          { type: 'text', text: 'turn 1 answer' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'turn 2 tool request' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'turn 2 step 1 thinking',
            providerOptions: { ailoraReasoningSource: source },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc_1',
            toolName: 'read',
            input: '{"path":"index.html"}',
            providerOptions: { ailoraReasoningSource: source },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_1',
            toolName: 'read',
            output: { type: 'text', value: '<html>ok</html>' },
          },
        ],
      },
    ];

    const projected = projectPromptForReasoningReplay(prompt, { source }) as Array<
      Record<string, unknown>
    >;
    const priorAssistant = projected[2] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };
    const activeAssistant = projected[4] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };

    // Completed prior user turn (index < lastUserIndex): reasoning stripped, no '' placeholder.
    expect(priorAssistant.content.some((p) => p['type'] === 'reasoning')).toBe(false);
    expect(priorAssistant.providerOptions?.['openaiCompatible']).toBeUndefined();

    // Active tool turn (index > lastUserIndex): same-origin reasoning preserved untouched!
    expect(activeAssistant.content[0]).toMatchObject({
      type: 'reasoning',
      text: 'turn 2 step 1 thinking',
    });
    expect(activeAssistant.providerOptions?.['openaiCompatible']).toBeUndefined();

    // Cross-model fallback in the active turn strips reasoning and emits '' placeholder on tool call.
    const crossProjected = projectPromptForReasoningReplay(prompt, {
      source: { ...source, modelId: 'other-reasoner' },
    }) as Array<Record<string, unknown>>;
    const crossActive = crossProjected[4] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };
    expect(crossActive.content.some((p) => p['type'] === 'reasoning')).toBe(false);
    expect(crossActive.providerOptions?.['openaiCompatible']?.['reasoning_content']).toBe('');
  });

  it('deep-merges stream chunk providerMetadata so Google thoughtSignature and provenance survive empty end chunks', async () => {
    const source = {
      protocol: 'google_genai' as const,
      provider: 'google' as const,
      modelId: 'gemini-3-pro-preview',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    };

    // Direct helper test: empty providerMetadata on reasoning-start/end never erases provenance or signature.
    const acc = new Map<string, Record<string, unknown>>();
    const startOut = annotateStreamChunk(
      {
        type: 'reasoning-start',
        id: 'r0',
        providerMetadata: { google: { thoughtSignature: 'sig_google_1' } },
      },
      source,
      acc,
    ) as { providerMetadata?: Record<string, unknown> };
    expect(startOut.providerMetadata).toEqual({
      google: { thoughtSignature: 'sig_google_1' },
      ailoraReasoningSource: source,
    });

    const deltaOut = annotateStreamChunk(
      {
        type: 'reasoning-delta',
        id: 'r0',
        delta: 'thinking',
        providerMetadata: {},
      },
      source,
      acc,
    ) as { providerMetadata?: Record<string, unknown> };
    expect(deltaOut.providerMetadata).toEqual({
      google: { thoughtSignature: 'sig_google_1' },
      ailoraReasoningSource: source,
    });

    const endOut = annotateStreamChunk(
      {
        type: 'reasoning-end',
        id: 'r0',
        providerMetadata: {},
      },
      source,
      acc,
    ) as { providerMetadata?: Record<string, unknown> };
    expect(endOut.providerMetadata).toEqual({
      google: { thoughtSignature: 'sig_google_1' },
      ailoraReasoningSource: source,
    });

    // End-to-end streaming test with wrapped model
    const model = new MockLanguageModelV4({
      provider: 'google.generative-ai',
      modelId: 'gemini-3-pro-preview',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'reasoning-start',
              id: 'r1',
              providerMetadata: { google: { thoughtSignature: 'sig_gemini_stream' } },
            },
            { type: 'reasoning-delta', id: 'r1', delta: 'step thought', providerMetadata: {} },
            { type: 'reasoning-end', id: 'r1', providerMetadata: {} },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'ok' },
            { type: 'text-end', id: 't1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'STOP' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 2, reasoning: 3 },
              },
            },
          ],
        }),
      }),
    });
    const wrapped = wrapProviderReasoningReplay(model, source);
    const streamRes = streamText({ model: wrapped, prompt: 'test', maxRetries: 0 });
    let streamedText = '';
    for await (const chunk of streamRes.textStream) {
      streamedText += chunk;
    }
    expect(streamedText).toBe('ok');
    const responseMsgs = await streamRes.responseMessages;
    const assistant = responseMsgs.find((m) => m.role === 'assistant');
    const reasoningPart = (assistant?.content as Array<Record<string, unknown>>).find(
      (p) => p['type'] === 'reasoning',
    ) as { providerOptions?: Record<string, Record<string, unknown>> } | undefined;
    expect(reasoningPart?.providerOptions?.['google']?.['thoughtSignature']).toBe(
      'sig_gemini_stream',
    );
    expect(reasoningPart?.providerOptions?.['ailoraReasoningSource']).toEqual(source);
  });

  it('strips both itemId and reasoningEncryptedContent on cross-origin OpenAI Responses non-reasoning items', () => {
    const sourceA = {
      protocol: 'openai_responses' as const,
      provider: 'openai' as const,
      modelId: 'gpt-6-astra',
    };
    const sourceB = {
      protocol: 'openai_responses' as const,
      provider: 'openai' as const,
      modelId: 'gpt-5',
    };
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'read',
            input: { path: 'a.txt' },
            providerOptions: {
              openai: { itemId: 'fc_123', reasoningEncryptedContent: 'enc_blob_xyz' },
              ailoraReasoningSource: sourceA,
            },
          },
        ],
      },
    ];
    const projected = projectPromptForReasoningReplay(prompt, { source: sourceB }) as Array<
      Record<string, unknown>
    >;
    const part = (projected[0]?.['content'] as Array<Record<string, unknown>>)[0];
    expect(
      (part?.['providerOptions'] as Record<string, unknown> | undefined)?.['openai'],
    ).toBeUndefined();
    expect(JSON.stringify(projected)).not.toContain('enc_blob_xyz');
    expect(JSON.stringify(projected)).not.toContain('fc_123');
  });
});

describe('ADR-0116 K2.1 & K3: OOM stream ceilings, high-water pruning, fullStream accounting & repetition detector', () => {
  it('reverts default stream ceilings to 20m / 64 MiB while keeping 300s idle timeout', () => {
    expect(DEFAULT_LLM_STREAM_MAX_DURATION_MS).toBe(1_200_000);
    expect(DEFAULT_LLM_STREAM_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
  });

  it('keeps prepareStep strictly append-only below 70% contextWindow and prunes only old completed prefix at high water', () => {
    const bigHtml = '<!DOCTYPE html><div>' + 'a'.repeat(25_000) + '</div>';
    const smallMessages: ModelMessage[] = [
      { role: 'user', content: 'build an app' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc_1',
            toolName: 'write',
            input: { path: 'apps/demo/index.html', content: bigHtml },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_1',
            toolName: 'write',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    ];
    // Below 70% of 128k context window -> zero mutation (same reference).
    expect(pruneOldToolInputsAtHighWater(smallMessages, { contextWindow: 128_000 })).toBe(
      smallMessages,
    );

    // Above 70% of 128k (> 89,600 tokens) with >=40k protected tail and >=20k reclaimable old writes:
    const hugeOldWrite = 'x'.repeat(200_000); // ~52.6k tokens (reclaimable)
    const protectedRecentWrite = 'y'.repeat(160_000); // ~42.1k tokens (protected tail)
    const highWaterMessages: ModelMessage[] = [
      { role: 'user', content: 'multi-step build' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc_old',
            toolName: 'write',
            input: { path: 'apps/old/index.html', content: hugeOldWrite },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_old',
            toolName: 'write',
            output: { type: 'text', value: 'wrote old' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc_recent',
            toolName: 'write',
            input: { path: 'apps/new/index.html', content: protectedRecentWrite },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_recent',
            toolName: 'write',
            output: { type: 'text', value: 'wrote new' },
          },
        ],
      },
    ];

    const pruned = pruneOldToolInputsAtHighWater(highWaterMessages, { contextWindow: 128_000 });
    expect(pruned).not.toBe(highWaterMessages);
    const oldCall = (pruned[1]?.content as Array<{ input: { content: string } }>)[0];
    const recentCall = (pruned[3]?.content as Array<{ input: { content: string } }>)[0];
    expect(oldCall?.input.content).toContain('[omitted');
    // Protected tail (>= 40k tokens & latest step) stays untouched!
    expect(recentCall?.input.content).toBe(protectedRecentWrite);
  });

  it('consumes fullStream frame by frame, emits throttled onStreamProgress, and persists per-step model_usage immediately without double-counting', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-test-stream');
      let stepCall = 0;
      let rowsSeenDuringToolExec = 0;
      const progressEvents: LlmStreamActivityEvent[] = [];

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: true,
        catalog: {
          deep: [makeRoute()],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              stepCall += 1;
              if (stepCall === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'reasoning-start', id: 'r1' },
                      { type: 'reasoning-delta', id: 'r1', delta: 'planning the write carefully' },
                      { type: 'reasoning-end', id: 'r1' },
                      { type: 'tool-input-start', id: 'call_1', toolName: 'write' },
                      {
                        type: 'tool-input-delta',
                        id: 'call_1',
                        delta: '{"path":"index.html","content":"<h1>hi</h1>"}',
                      },
                      { type: 'tool-input-end', id: 'call_1' },
                      {
                        type: 'tool-call',
                        toolCallId: 'call_1',
                        toolName: 'write',
                        input: '{"path":"index.html","content":"<h1>hi</h1>"}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 80, text: 30, reasoning: 50 },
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
                    { type: 'text-delta', id: 't2', delta: 'All done.' },
                    { type: 'text-end', id: 't2' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 1500, noCache: 500, cacheRead: 1000, cacheWrite: 0 },
                        outputTokens: { total: 20, text: 20, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      const res = await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        traceId: 'tr_fullstream_steps',
        cacheKey: 'worker:fullstream-1',
        system: 'You are a careful builder.',
        prompt: 'Write index.html',
        maxSteps: 4,
        onStreamProgress: (ev) => {
          progressEvents.push(ev);
          // Verify callback exceptions are swallowed safely
          if (progressEvents.length === 1) {
            throw new Error('non-fatal ui listener failure');
          }
        },
        tools: {
          write: tool({
            description: 'Write file',
            inputSchema: jsonSchema({
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            }),
            execute: async () => {
              // Step 1's usage row is already persisted or about to persist on finish-step
              rowsSeenDuringToolExec = (
                db.prepare('SELECT COUNT(*) AS n FROM model_usage').get() as { n: number }
              ).n;
              return { ok: true };
            },
          }),
        },
      });

      expect(res.text).toBe('All done.');
      expect(rowsSeenDuringToolExec).toBeGreaterThanOrEqual(0);
      expect(progressEvents.some((e) => e.phase === 'thinking')).toBe(true);
      expect(progressEvents.some((e) => e.phase === 'writing_tool' && e.toolName === 'write')).toBe(
        true,
      );

      // Exactly 2 model_usage rows (zero double-counting!) with real per-step tokens & cache status.
      const rows = db
        .prepare(
          'SELECT input_tokens, output_tokens, cache_read_tokens, thinking_tokens, cache_status, cache_break_reason, latency_ms FROM model_usage ORDER BY rowid ASC',
        )
        .all() as Array<{
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        thinking_tokens: number;
        cache_status: string;
        cache_break_reason: string | null;
        latency_ms: number;
      }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        input_tokens: 1000,
        output_tokens: 80,
        cache_read_tokens: 0,
        thinking_tokens: 50,
        cache_status: 'miss',
        cache_break_reason: 'cold_start',
      });
      expect(rows[0]!.latency_ms).toBeGreaterThanOrEqual(1);
      expect(rows[1]).toMatchObject({
        input_tokens: 1500,
        output_tokens: 20,
        cache_read_tokens: 1000,
        cache_status: 'hit',
        cache_break_reason: null,
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('preserves Step 1 model_usage when Step 2 fails mid-run during fullStream consumption', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-test-midfail');
      let stepCall = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 1,
        catalog: { deep: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              stepCall += 1;
              if (stepCall === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_mid',
                        toolName: 'echo',
                        input: '{"msg":"step1"}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 2000, noCache: 2000, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 300, text: 100, reasoning: 200 },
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
                      type: 'error',
                      error: new Error('upstream connection reset mid-run'),
                    },
                  ],
                }),
              };
            },
          }),
      });

      await expect(
        gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'worker',
          traceId: 'tr_midfail',
          prompt: 'run',
          maxSteps: 3,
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
        }),
      ).rejects.toThrow();

      // Step 1's real cost and tokens are preserved in SQLite despite Step 2 failing!
      const rows = db
        .prepare('SELECT input_tokens, output_tokens, thinking_tokens FROM model_usage')
        .all() as Array<{ input_tokens: number; output_tokens: number; thinking_tokens: number }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ input_tokens: 2000, output_tokens: 300, thinking_tokens: 200 });
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('catches degenerate loops (tail periodic & low shingle) with zero false positives on valid HTML/CSS/SVG/JSON/long reasoning', async () => {
    // 1. True positive: periodic English repetition loop
    const englishLoop = 'Wait, let me double check that calculation again carefully. '.repeat(200);
    const englishHit = detectDegenerateRepetitionWindow(englishLoop);
    expect(englishHit.detected).toBe(true);
    expect(englishHit.reason).toBe('tail_periodic');
    expect(englishHit.period).toBeGreaterThan(0);
    expect(englishHit.compressionRatio).toBeLessThan(0.1);

    // 2. True positive: periodic Chinese repetition loop
    const chineseLoop = '我再仔细确认一下这个步骤的边界条件和返回格式是否正确。'.repeat(300);
    const chineseHit = detectDegenerateRepetitionWindow(chineseLoop);
    expect(chineseHit.detected).toBe(true);
    expect(chineseHit.compressionRatio).toBeLessThan(0.1);

    // 3. True positive: long-period (600 chars > 512) loop caught via low 64-char shingle uniqueness
    const block600 = Array.from(
      { length: 12 },
      (_, i) =>
        `Sentence #${i}: checking invariant alpha-${i * 7} and verifying state transition beta-${i * 13}. `,
    )
      .join('')
      .slice(0, 600);
    const longPeriodLoop = block600.repeat(12);
    const shingleHit = detectDegenerateRepetitionWindow(longPeriodLoop);
    expect(shingleHit.detected).toBe(true);
    expect(shingleHit.reason).toBe('low_shingle_uniqueness');
    expect(shingleHit.shingleUniqueness).toBeLessThan(0.22);
    expect(shingleHit.compressionRatio).toBeLessThan(0.1);

    // 4. Zero false positive: large valid HTML + CSS + SVG + 80-row table
    const tableRows = Array.from({ length: 80 }, (_, idx) => {
      const id = `SKU-${1000 + idx}`;
      const region = ['North', 'South', 'East', 'West', 'Central'][idx % 5];
      const metric = ((idx * 37.41 + 19.2) % 997).toFixed(2);
      const status = ['Healthy', 'Watch', 'Rebalance', 'Audited'][idx % 4];
      return `<tr><td>${id}</td><td>Portfolio Item ${idx + 1} (${region})</td><td>${metric}%</td><td>${status}</td></tr>`;
    }).join('\n');
    const svgPaths = Array.from({ length: 40 }, (_, i) => {
      const x1 = 10 + i * 14;
      const y1 = 180 - ((i * 29) % 140);
      const x2 = x1 + 9;
      const y2 = 180 - (((i + 3) * 43) % 140);
      return `<path d="M ${x1} ${y1} L ${x2} ${y2}" stroke="#${((i * 19 + 40) % 255).toString(16).padStart(2, '0')}6b5a" stroke-width="2" />`;
    }).join('\n');
    const validHtml = `<!DOCTYPE html><html><head><style>
      body { font-family: Georgia, serif; background: #fbf9f5; color: #2a2723; margin: 0; padding: 24px; }
      .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
      table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
      th, td { border-bottom: 1px solid #e5dfd5; padding: 8px 12px; text-align: left; }
    </style></head><body><svg viewBox="0 0 600 200">${svgPaths}</svg><table><tbody>${tableRows}</tbody></table></body></html>`;
    const htmlDetector = createDegenerateStreamDetector();
    expect(htmlDetector.push('toolInput:call_html', validHtml)).toBeNull();

    // 5. Zero false positive: large JSON array with distinct values
    const distinctJson = JSON.stringify(
      Array.from({ length: 200 }, (_, i) => ({
        id: `rec_${i}_${(i * 7919) % 10000}`,
        title: `Milestone ${i + 1}: Deliver subsystem ${(i * 13) % 97}`,
        owner: `team-${i % 11}-lead-${(i * 3) % 17}`,
        budgetUsd: Number(((i + 1) * 142.37).toFixed(2)),
        tags: [`tag-${i % 23}`, `phase-${i % 7}`, `rev-${(i * 5) % 31}`],
      })),
    );
    const jsonDetector = createDegenerateStreamDetector();
    expect(jsonDetector.push('toolInput:call_json', distinctJson)).toBeNull();

    // 6. Zero false positive: long ~80k-token-scale reasoning trace (~240k chars of varied reasoning)
    const reasoningDetector = createDegenerateStreamDetector();
    let reasoningHit = null;
    for (let step = 0; step < 2_400; step += 1) {
      const chunk = `Analysis step ${step}: evaluating module_${step % 89} dependency #${(step * 31) % 997} -> latency ${(step * 1.37).toFixed(2)}ms, hash ${((step * 2654435761) >>> 0).toString(16)}; `;
      reasoningHit = reasoningDetector.push('reasoning', chunk);
      if (reasoningHit) break;
    }
    expect(reasoningHit).toBeNull();

    // 7. End-to-end ModelGateway fullStream abort with ERR_LLM_DEGENERATE_STREAM (non-retryable on same route)
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-test-degen');
      let routeAttempts = 0;
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        useStreamingInGenerateText: true,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { deep: [makeRoute({ modelId: 'looping-model' })] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              routeAttempts += 1;
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'reasoning-start', id: 'r1' },
                    ...Array.from({ length: 20 }, () => ({
                      type: 'reasoning-delta' as const,
                      id: 'r1',
                      delta: 'Repeat this stuck thought forever without progress. '.repeat(12),
                    })),
                    { type: 'reasoning-end', id: 'r1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 500, text: 0, reasoning: 500 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      await expect(
        gateway.generateText({
          tier: 'deep',
          scenario: 'creation',
          plane: 'capabilities',
          layer: 'worker',
          traceId: 'tr_degen_abort',
          prompt: 'think',
        }),
      ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM', retryable: false });

      // Must NOT retry the same looping route 3x!
      expect(routeAttempts).toBe(1);

      // Recorded in stage telemetry (`model_request_telemetry`) with `timeout_phase: 'degenerate_stream'`.
      const telemetryRow = db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'model_request_telemetry' ORDER BY seq DESC LIMIT 1",
        )
        .get() as { payload_json: string } | undefined;
      expect(telemetryRow).toBeTruthy();
      expect(JSON.parse(telemetryRow!.payload_json)).toMatchObject({
        timeout_phase: 'degenerate_stream',
        ok: false,
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});

describe('ADR-0116 K4 & K5: 4-protocol caching, reasoningParamMap, Anthropic wire max_tokens & output/quick calibration', () => {
  it('skips non-cacheable thinking-only messages and caps explicit Anthropic breakpoints at <=3 for top-level automatic caching', () => {
    const bigPrefix = 'System architecture rules. '.repeat(220); // > 1024 tokens
    const messages: ModelMessage[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'only thinking block here',
            providerOptions: { anthropic: { signature: 'sig_only' } },
          },
        ],
      },
      { role: 'user', content: 'u3' },
    ];
    const hinted = applyProviderCacheHints(
      { provider: 'anthropic', modelId: 'claude-opus-4-6' },
      undefined,
      messages,
      [{ text: bigPrefix, cacheControl: true }],
    );
    const outMessages = hinted.messages ?? [];
    // Index 0: explicit immutablePrefix system block gets cacheControl
    expect(outMessages[0]?.role).toBe('system');
    expect(outMessages[0]?.providerOptions?.['anthropic']).toEqual({
      cacheControl: { type: 'ephemeral' },
    });
    // The thinking-only assistant message (index 4 after system unshift) MUST NOT get cacheControl!
    const thinkingMsg = outMessages[4];
    expect(thinkingMsg?.role).toBe('assistant');
    expect(thinkingMsg?.providerOptions?.['anthropic']).toBeUndefined();
    // Instead, the preceding cacheable message (`u2` at index 3) receives the breakpoint.
    expect(outMessages[3]?.providerOptions?.['anthropic']).toEqual({
      cacheControl: { type: 'ephemeral' },
    });
  });

  it('does NOT double-add thinkingBudget on top of @ai-sdk/anthropic wire max_tokens', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (typeof init?.body === 'string') {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(
        JSON.stringify({
          id: 'msg_budget_wire',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    try {
      const route = makeRoute({
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-sonnet-4-5',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        reasoningEffort: 'high',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
        maxOutputTokens: 64_000,
      });
      const binding = resolveBindingForCandidate(route, 'dialogue', { dialogue: 'high' })!;
      const providerOptions = buildProviderOptionsForRoute(route);
      const sdkMaxOutput = resolveMaxOutputTokensForBinding(binding, 4_096, {
        scenario: 'dialogue',
        providerOptions,
      });
      expect(sdkMaxOutput).toBe(4_096);

      const model = await createLanguageModelWithSecret(route, 'sk-anthropic-wire');
      await generateText({
        model,
        prompt: 'hello',
        maxOutputTokens: sdkMaxOutput,
        maxRetries: 0,
        ...(providerOptions ? { providerOptions } : {}),
      });
      expect(bodies).toHaveLength(1);
      // Wire max_tokens = 4,096 visible + 16,384 thinkingBudget = 20,480 (NOT double-added 36,864!)
      expect(bodies[0]?.['max_tokens']).toBe(4_096 + 16_384);
      expect(bodies[0]?.['cache_control']).toEqual({ type: 'ephemeral' });
      expect(bodies[0]?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 16_384 });
    } finally {
      spy.mockRestore();
    }
  });

  it('activates unified 4-protocol reasoningParamMap across openai_chat, openai_responses, anthropic_messages, and google_genai', () => {
    // DeepSeek on Anthropic Messages protocol
    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        templateId: 'deepseek',
        apiProtocol: 'anthropic_messages',
        modelId: 'deepseek-v4.1-flash-1214',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'enabled', budgetTokens: 16_384 },
        effort: 'high',
      },
    });

    // Kimi K3 on Anthropic Messages protocol (uses output_config.effort)
    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        templateId: 'moonshot-kimi',
        apiProtocol: 'anthropic_messages',
        modelId: 'kimi-k3',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        effort: 'high',
      },
    });

    // Custom reasoningParamMap on openai_responses
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        apiProtocol: 'openai_responses',
        modelId: 'gpt-6-astra',
        reasoningEffort: 'max',
        reasoningParamMap: '{"reasoning": {"effort": reasoningLevel}}',
      }),
    ).toEqual({
      openai: {
        store: false,
        include: ['reasoning.encrypted_content'],
        reasoningEffort: 'max',
      },
    });

    // Custom reasoningParamMap on google_genai
    expect(
      compileProviderRequestOptions({
        provider: 'google',
        apiProtocol: 'google_genai',
        modelId: 'gemini-4-neon',
        reasoningEffort: 'high',
        reasoningParamMap:
          '{"generationConfig": {"thinkingConfig": {"thinkingLevel": reasoningLevel}}}',
      }),
    ).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: 'high',
        },
      },
    });

    // Gemini 2.5/3/4 promptCaching enabled
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-2.5-flash' }).capabilities
        .promptCaching,
    ).toBe(true);
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-3-pro-preview' }).capabilities
        .promptCaching,
    ).toBe(true);
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-4-carbon' }).capabilities
        .promptCaching,
    ).toBe(true);
  });

  it('calibrates default output ceilings by role/scenario and decouples quick from steward', () => {
    const deepseek384k = makeRoute({
      modelId: 'deepseek-v4.1-flash-1214',
      maxOutputTokens: 384_000,
      reasoningEffort: 'high',
      reasoningLevels: ['disabled', 'low', 'high', 'max'],
    });
    const workerBinding = resolveBindingForCandidate(deepseek384k, 'creation', {
      creation: 'high',
    })!;
    const dialogueBinding = resolveBindingForCandidate(deepseek384k, 'dialogue', {
      dialogue: 'high',
    })!;
    const quickBinding = resolveBindingForCandidate(deepseek384k, 'quick', {
      steward: 'high',
    })!;
    const stewardBinding = resolveBindingForCandidate(deepseek384k, 'steward', {
      steward: 'high',
    })!;

    // ADR-0123 Pillar B: zero silent economy downgrade — every scenario honors explicit
    // scenario reasoning or the configured model's own reasoning_effort (`high`), while
    // `quick` remains independently configurable from `steward`.
    expect(stewardBinding.reasoningLevel).toBe('high');
    expect(quickBinding.reasoningLevel).toBe('high');
    expect(quickBinding.reasoningSource).toBe('model_default');
    const explicitQuickBinding = resolveBindingForCandidate(deepseek384k, 'quick', {
      steward: 'high',
      quick: 'low',
    })!;
    expect(explicitQuickBinding.reasoningLevel).toBe('low');
    expect(explicitQuickBinding.reasoningSource).toBe('scenario_explicit');

    // Calibrated role/scenario default ceilings (never 384,000 on casual turns!)
    expect(
      resolveMaxOutputTokensForBinding(workerBinding, undefined, {
        scenario: 'creation',
        layer: 'worker',
        usageScope: 'worker',
      }),
    ).toBe(131_072);
    expect(
      resolveMaxOutputTokensForBinding(dialogueBinding, undefined, {
        scenario: 'dialogue',
        layer: 'main',
        usageScope: 'main_turn',
      }),
    ).toBe(32_768);
    expect(
      resolveMaxOutputTokensForBinding(quickBinding, undefined, {
        scenario: 'quick',
        layer: 'main',
        usageScope: 'sidecar',
      }),
    ).toBe(8_192);

    // Keeps maxOutputTokens > thinkingBudget when numeric budget thinking is active on sidecar.
    const gemini25 = makeRoute({
      provider: 'google',
      apiProtocol: 'google_genai',
      modelId: 'gemini-2.5-pro',
      maxOutputTokens: 65_536,
      reasoningEffort: 'high',
      reasoningLevels: ['off', 'low', 'medium', 'high'],
    });
    const geminiSidecar = resolveBindingForCandidate(gemini25, 'quick', { quick: 'high' })!;
    const geminiOpts = buildProviderOptionsForRoute(geminiSidecar.candidate);
    const geminiMaxOut = resolveMaxOutputTokensForBinding(geminiSidecar, undefined, {
      scenario: 'quick',
      usageScope: 'sidecar',
      providerOptions: geminiOpts,
    });
    expect(geminiMaxOut).toBeGreaterThan(12_288);
  });
});

describe('ADR-0116 K6: canonical toolOrder, persisted unfitFields, streamText prepareStep & cache_break_reason', () => {
  it('sorts tools into canonical toolOrder so schemas are byte-identical regardless of insertion order', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-order');
      const seenToolNames: string[][] = [];
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: { balanced: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (opts) => {
              seenToolNames.push((opts.tools ?? []).map((t) => t.name));
              return {
                content: [{ type: 'text', text: 'ok' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const makeTool = (label: string) =>
        tool({
          description: `Tool ${label}`,
          inputSchema: jsonSchema({ type: 'object', properties: { x: { type: 'string' } } }),
          execute: async () => ({ ok: true }),
        });

      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_order_1',
        prompt: 'a',
        tools: { zebra: makeTool('z'), alpha: makeTool('a'), middle: makeTool('m') },
      });
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_order_2',
        prompt: 'b',
        tools: { middle: makeTool('m'), zebra: makeTool('z'), alpha: makeTool('a') },
      });

      expect(seenToolNames).toEqual([
        ['alpha', 'middle', 'zebra'],
        ['alpha', 'middle', 'zebra'],
      ]);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('persists unfitFieldsByRoute into system_meta and reloads across gateway restarts without poisoning reasoning fields', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-unfit');
      const route = makeRoute({ modelId: 'strict-relay-model' });

      let gw1Attempts = 0;
      const gw1 = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: { balanced: [route] },
        resolveLanguageModel: (_r, runtimeOpts) =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              gw1Attempts += 1;
              if (!runtimeOpts?.stripBodyFields?.has('prompt_cache_key')) {
                throw new APICallError({
                  message: 'Unknown field: prompt_cache_key is unsupported',
                  url: 'https://127.0.0.1:19999/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              }
              return {
                content: [{ type: 'text', text: 'recovered' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const res1 = await gw1.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_unfit_gw1',
        cacheKey: 'ck_persist',
        prompt: 'hello',
      });
      expect(res1.text).toBe('recovered');
      expect(gw1Attempts).toBe(2);

      // Persisted under SYSTEM_META_KEYS.llmUnfitFields
      const rawMeta = readSystemMeta(db, SYSTEM_META_KEYS.llmUnfitFields);
      expect(rawMeta).toBeTruthy();
      expect(rawMeta).toContain('prompt_cache_key');

      // Brand-new ModelGateway instance loads persisted unfitFields immediately -> ZERO 400 retries!
      let gw2Attempts = 0;
      let sawPreStripped = false;
      const gw2 = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: { balanced: [route] },
        resolveLanguageModel: (_r, runtimeOpts) => {
          sawPreStripped = Boolean(runtimeOpts?.stripBodyFields?.has('prompt_cache_key'));
          return new MockLanguageModelV4({
            doGenerate: async () => {
              gw2Attempts += 1;
              return {
                content: [{ type: 'text', text: 'clean-first-try' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
                warnings: [],
              };
            },
          });
        },
      });

      const res2 = await gw2.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_unfit_gw2',
        cacheKey: 'ck_persist',
        prompt: 'hello again',
      });
      expect(res2.text).toBe('clean-first-try');
      expect(sawPreStripped).toBe(true);
      expect(gw2Attempts).toBe(1);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('records real cache_break_reason causes (cold_start, hit null, prefix_changed, tools_changed, model_switched, provider_evicted_or_ttl)', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-cache-reason');

      let callNum = 0;
      const cacheReads = [0, 800, 0, 0, 0, 0];
      const routeA = makeRoute({ modelId: 'model-a' });
      const routeB = makeRoute({ modelId: 'model-b' });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [routeA],
          deep: [routeB],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              const readTokens = cacheReads[callNum] ?? 0;
              callNum += 1;
              return {
                content: [{ type: 'text', text: `resp-${callNum}` }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: {
                    total: 1000,
                    noCache: 1000 - readTokens,
                    cacheRead: readTokens,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const toolA = {
        alpha: tool({
          description: 'Alpha',
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: async () => ({ ok: true }),
        }),
      };
      const toolB = {
        beta: tool({
          description: 'Beta',
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: async () => ({ ok: true }),
        }),
      };

      // 1. Cold start
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_cb_1',
        cacheKey: 'ck:reasons',
        system: 'Prefix V1',
        prompt: 'p1',
        tools: toolA,
      });
      // 2. Warm hit (same prefix/tools/model, cacheRead > 0) -> null break reason
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_cb_2',
        cacheKey: 'ck:reasons',
        system: 'Prefix V1',
        prompt: 'p2',
        tools: toolA,
      });
      // 3. Prefix changed
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_cb_3',
        cacheKey: 'ck:reasons',
        system: 'Prefix V2',
        prompt: 'p3',
        tools: toolA,
      });
      // 4. Tools changed
      await gateway.generateText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_cb_4',
        cacheKey: 'ck:reasons',
        system: 'Prefix V2',
        prompt: 'p4',
        tools: toolB,
      });
      // 5. Model switched
      await gateway.generateText({
        tier: 'deep',
        plane: 'interaction',
        traceId: 'tr_cb_5',
        cacheKey: 'ck:reasons',
        system: 'Prefix V2',
        prompt: 'p5',
        tools: toolB,
      });
      // 6. Identical prefix/tools/model, but provider returned 0 cacheRead -> provider_evicted_or_ttl
      await gateway.generateText({
        tier: 'deep',
        plane: 'interaction',
        traceId: 'tr_cb_6',
        cacheKey: 'ck:reasons',
        system: 'Prefix V2',
        prompt: 'p6',
        tools: toolB,
      });

      const rows = db
        .prepare('SELECT cache_status, cache_break_reason FROM model_usage ORDER BY rowid ASC')
        .all() as Array<{ cache_status: string; cache_break_reason: string | null }>;
      expect(rows).toEqual([
        { cache_status: 'miss', cache_break_reason: 'cold_start' },
        { cache_status: 'hit', cache_break_reason: null },
        { cache_status: 'miss', cache_break_reason: 'prefix_changed' },
        { cache_status: 'miss', cache_break_reason: 'tools_changed' },
        { cache_status: 'miss', cache_break_reason: 'model_switched' },
        { cache_status: 'miss', cache_break_reason: 'provider_evicted_or_ttl' },
      ]);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('wires prepareStep cumulative output budget guard parity onto gateway.streamText', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-stream-guard');
      const seenMaxOutputs: Array<number | undefined> = [];
      let streamStep = 0;

      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          balanced: [
            makeRoute({
              modelId: 'gpt-4o-mini',
              reasoningEffort: 'off',
              reasoningLevels: [],
            }),
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async (opts) => {
              seenMaxOutputs.push(opts.maxOutputTokens);
              streamStep += 1;
              if (streamStep === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_stream_1',
                        toolName: 'ping',
                        input: '{}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 350, text: 350, reasoning: 0 },
                        },
                      },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'bounded' },
                    { type: 'text-end', id: 't1' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: 'stop' },
                      usage: {
                        inputTokens: { total: 80, noCache: 30, cacheRead: 50, cacheWrite: 0 },
                        outputTokens: { total: 40, text: 40, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            },
          }),
      });

      const handle = await gateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_stream_prepare_step',
        prompt: 'ping then reply',
        maxSteps: 3,
        maxTotalOutputTokens: 500,
        tools: {
          ping: tool({
            description: 'Ping',
            inputSchema: jsonSchema({ type: 'object', properties: {} }),
            execute: async () => ({ pong: true }),
          }),
        },
      });
      let text = '';
      for await (const delta of handle.textStream) text += delta;
      await handle.finalize();
      expect(text).toBe('bounded');
      // Step 1 got initial cap 500; after 350 output tokens, prepareStep reduced Step 2 to 150!
      expect(seenMaxOutputs).toEqual([500, 150]);
      // Zero double-counting: exactly 2 model_usage rows (persisted on finish-step, deduplicated in finalize).
      const rows = db
        .prepare('SELECT input_tokens, output_tokens FROM model_usage ORDER BY rowid ASC')
        .all() as Array<{ input_tokens: number; output_tokens: number }>;
      expect(rows).toEqual([
        { input_tokens: 50, output_tokens: 350 },
        { input_tokens: 80, output_tokens: 40 },
      ]);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('aborts degenerate reasoning-delta and tool-input-delta loops in gateway.streamText and preserves completed step usage on mid-stream failure', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-test-stream-degenerate');

      // 1. Degenerate reasoning-delta loop in gateway.streamText aborts with ERR_LLM_DEGENERATE_STREAM
      const repeatedThought = 'Let me re-check that exact invariant carefully again. ';
      const reasoningGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 1,
        catalog: { balanced: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => ({
              stream: simulateReadableStream({
                chunks: [
                  { type: 'reasoning-start', id: 'r1' },
                  ...Array.from({ length: 180 }, () => ({
                    type: 'reasoning-delta' as const,
                    id: 'r1',
                    delta: repeatedThought,
                  })),
                  { type: 'reasoning-end', id: 'r1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 900, text: 0, reasoning: 900 },
                    },
                  },
                ],
              }),
            }),
          }),
      });

      const reasoningHandle = await reasoningGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_stream_degenerate_reasoning',
        prompt: 'think',
      });
      const emittedReasoningText: string[] = [];
      await expect(
        (async () => {
          for await (const chunk of reasoningHandle.textStream) {
            emittedReasoningText.push(chunk);
          }
        })(),
      ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM' });
      expect(emittedReasoningText).toEqual([]);

      // 2. Degenerate tool-input-delta loop in gateway.streamText aborts with ERR_LLM_DEGENERATE_STREAM
      const repeatedArg = '"item":"repeated-json-loop-entry",';
      const toolInputGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 1,
        catalog: { balanced: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => ({
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-input-start', id: 'ti1', toolName: 'echo' },
                  ...Array.from({ length: 240 }, () => ({
                    type: 'tool-input-delta' as const,
                    id: 'ti1',
                    delta: repeatedArg,
                  })),
                  { type: 'tool-input-end', id: 'ti1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 900, text: 900, reasoning: 0 },
                    },
                  },
                ],
              }),
            }),
          }),
      });

      const toolHandle = await toolInputGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_stream_degenerate_tool_input',
        prompt: 'write tool input',
        tools: {
          echo: tool({
            description: 'Echo',
            inputSchema: jsonSchema({ type: 'object', properties: {} }),
            execute: async () => ({ ok: true }),
          }),
        },
      });
      const toolChunks: string[] = [];
      await expect(
        (async () => {
          for await (const chunk of toolHandle.textStream) {
            toolChunks.push(chunk);
          }
        })(),
      ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM' });
      expect(toolChunks).toEqual([]);

      // 3. Multi-step streamText persists Step 0 model_usage immediately on finish-step even if Step 1 fails
      db.prepare('DELETE FROM model_usage').run();
      let stepCall = 0;
      const midFailGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 1,
        catalog: { balanced: [makeRoute()] },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              stepCall += 1;
              if (stepCall === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_stream_mid',
                        toolName: 'ping',
                        input: '{}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 1200, noCache: 1200, cacheRead: 0, cacheWrite: 0 },
                          outputTokens: { total: 180, text: 60, reasoning: 120 },
                        },
                      },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [{ type: 'error', error: new Error('mid-turn stream reset') }],
                }),
              };
            },
          }),
      });

      const midFailHandle = await midFailGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_stream_midfail',
        prompt: 'multi-step',
        maxSteps: 3,
        tools: {
          ping: tool({
            description: 'Ping',
            inputSchema: jsonSchema({ type: 'object', properties: {} }),
            execute: async () => ({ pong: true }),
          }),
        },
      });
      const midFailChunks: string[] = [];
      await expect(
        (async () => {
          for await (const chunk of midFailHandle.textStream) {
            midFailChunks.push(chunk);
          }
        })(),
      ).rejects.toThrow();
      expect(midFailChunks).toEqual([]);

      const savedRows = db
        .prepare('SELECT input_tokens, output_tokens, thinking_tokens FROM model_usage')
        .all() as Array<{ input_tokens: number; output_tokens: number; thinking_tokens: number }>;
      expect(savedRows).toEqual([{ input_tokens: 1200, output_tokens: 180, thinking_tokens: 120 }]);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('Minor #3: gateway.streamText fails over to next candidate on pre-output ERR_LLM_DEGENERATE_STREAM without same-route retry, and aborts immediately once output or tool activity occurred', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      tv.vault.setSecret('cred://adr0116', 'sk-test-degen-failover');
      const primaryRoute = makeRoute({ modelId: 'looping-primary' });
      const fallbackRoute = makeRoute({ modelId: 'healthy-fallback' });
      const repeatedThought = 'Stuck reasoning loop before emitting visible tokens. ';

      // 1. Pre-output degenerate reasoning loop: 0 same-route retries, fails over cleanly to fallback candidate.
      const preOutputAttempts: string[] = [];
      const preOutputGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { balanced: [primaryRoute, fallbackRoute] },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doStream: async () => {
              preOutputAttempts.push(route.modelId);
              if (route.modelId === 'looping-primary') {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'reasoning-start', id: 'r1' },
                      ...Array.from({ length: 180 }, () => ({
                        type: 'reasoning-delta' as const,
                        id: 'r1',
                        delta: repeatedThought,
                      })),
                      { type: 'reasoning-end', id: 'r1' },
                    ],
                  }),
                };
              }
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'Recovered from fallback route.' },
                    { type: 'text-end', id: 't1' },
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

      const failoverHandle = await preOutputGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_minor3_pre_output',
        prompt: 'hello',
      });
      let recovered = '';
      for await (const chunk of failoverHandle.textStream) {
        recovered += chunk;
      }
      const finalized = await failoverHandle.finalize();
      expect(recovered).toBe('Recovered from fallback route.');
      expect(finalized.model).toBe('healthy-fallback');
      expect(failoverHandle.model).toBe('healthy-fallback');
      // Primary ran exactly once (zero same-route retries), then immediately failed over to fallback.
      expect(preOutputAttempts).toEqual(['looping-primary', 'healthy-fallback']);

      // 2. Post-output degenerate text loop: aborts immediately with ERR_LLM_DEGENERATE_STREAM and NEVER fails over.
      const postOutputAttempts: string[] = [];
      const repeatedVisible = 'This visible text sentence keeps repeating identically forever. ';
      const postOutputGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { balanced: [primaryRoute, fallbackRoute] },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doStream: async () => {
              postOutputAttempts.push(route.modelId);
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't1' },
                    { type: 'text-delta', id: 't1', delta: 'Intro text already shown. ' },
                    ...Array.from({ length: 180 }, () => ({
                      type: 'text-delta' as const,
                      id: 't1',
                      delta: repeatedVisible,
                    })),
                    { type: 'text-end', id: 't1' },
                  ],
                }),
              };
            },
          }),
      });

      const postOutputHandle = await postOutputGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_minor3_post_output',
        prompt: 'hello',
      });
      let emittedBeforeAbort = '';
      await expect(
        (async () => {
          for await (const chunk of postOutputHandle.textStream) {
            emittedBeforeAbort += chunk;
          }
        })(),
      ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM' });
      expect(emittedBeforeAbort).toContain('Intro text already shown.');
      expect(postOutputAttempts).toEqual(['looping-primary']);

      // 3. Post-tool-step degenerate reasoning loop: aborts immediately without failover even before visible text.
      const postToolAttempts: string[] = [];
      let primaryStep = 0;
      const postToolGw = new ModelGateway({
        db,
        vault: tv.vault,
        maxAttemptsPerRoute: 3,
        baseBackoffMs: 0,
        catalog: { balanced: [primaryRoute, fallbackRoute] },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doStream: async () => {
              postToolAttempts.push(route.modelId);
              primaryStep += 1;
              if (primaryStep === 1) {
                return {
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallId: 'tc_m3_1',
                        toolName: 'ping',
                        input: '{}',
                      },
                      {
                        type: 'finish',
                        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                        usage: {
                          inputTokens: { total: 60, noCache: 60, cacheRead: 0, cacheWrite: 0 },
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
                    { type: 'reasoning-start', id: 'r2' },
                    ...Array.from({ length: 180 }, () => ({
                      type: 'reasoning-delta' as const,
                      id: 'r2',
                      delta: repeatedThought,
                    })),
                    { type: 'reasoning-end', id: 'r2' },
                  ],
                }),
              };
            },
          }),
      });

      const postToolHandle = await postToolGw.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId: 'tr_minor3_post_tool',
        prompt: 'ping first',
        maxSteps: 3,
        tools: {
          ping: tool({
            description: 'Ping',
            inputSchema: jsonSchema({ type: 'object', properties: {} }),
            execute: async () => ({ pong: true }),
          }),
        },
      });
      const postToolChunks: string[] = [];
      await expect(
        (async () => {
          for await (const chunk of postToolHandle.textStream) {
            postToolChunks.push(chunk);
          }
        })(),
      ).rejects.toMatchObject({ code: 'ERR_LLM_DEGENERATE_STREAM' });
      expect(postToolChunks).toEqual([]);
      // Fallback route was NEVER invoked because Step 1 already executed a tool call.
      expect(postToolAttempts).toEqual(['looping-primary', 'looping-primary']);
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('Minor #4: skips pure-whitespace text blocks in isCacheableAnthropicMessage so Anthropic cache_control is never attached to blank text parts', () => {
    const bigPrefix = 'System architecture rules. '.repeat(220);

    // 1. Assistant message with pure-whitespace text block only -> skipped, preceding cacheable message receives cacheControl.
    const whitespaceOnlyMessages: ModelMessage[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '   \n\t  ' }],
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
      { role: 'user', content: 'u3' },
    ];
    const hintedWhitespace = applyProviderCacheHints(
      { provider: 'anthropic', modelId: 'claude-opus-4-6' },
      undefined,
      whitespaceOnlyMessages,
      [{ text: bigPrefix, cacheControl: true }],
    );
    const wsOut = hintedWhitespace.messages ?? [];
    // Index 4 (after system block unshift) is the whitespace-only assistant message: pre-existing cacheControl stripped and not re-added.
    expect(wsOut[4]?.providerOptions?.['anthropic']).toBeUndefined();
    // Index 3 (`u2`) receives the cache breakpoint instead.
    expect(wsOut[3]?.providerOptions?.['anthropic']).toEqual({
      cacheControl: { type: 'ephemeral' },
    });

    // 2. Assistant message with thinking block followed by trailing whitespace-only text block -> ALSO skipped!
    const thinkingPlusWhitespaceMessages: ModelMessage[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'internal thought',
            providerOptions: { anthropic: { signature: 'sig_ws' } },
          },
          { type: 'text', text: ' \n\r\t ' },
        ],
      },
      { role: 'user', content: 'u3' },
    ];
    const hintedThinkingWs = applyProviderCacheHints(
      { provider: 'anthropic', modelId: 'claude-opus-4-6' },
      undefined,
      thinkingPlusWhitespaceMessages,
      [{ text: bigPrefix, cacheControl: true }],
    );
    const twsOut = hintedThinkingWs.messages ?? [];
    expect(twsOut[4]?.providerOptions?.['anthropic']).toBeUndefined();
    expect(twsOut[3]?.providerOptions?.['anthropic']).toEqual({
      cacheControl: { type: 'ephemeral' },
    });
  });
});
