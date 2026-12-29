import {
  APICallError,
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
} from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  ModelGateway,
  buildProviderOptionsForRoute,
  classifyErrorDetails,
  createLanguageModelWithSecret,
  isReasoningReplayRejectedMessage,
  projectPromptForReasoningReplay,
  repairRejectedReasoningHistory,
  wrapProviderReasoningReplay,
  type ModelRouteCandidate,
} from '../llm/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createTempVault() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-replay-vault-'));
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  return { vault, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeRoute(overrides: Partial<ModelRouteCandidate> = {}): ModelRouteCandidate {
  return {
    provider: 'openai_compatible',
    apiProtocol: 'openai_chat',
    modelId: 'deepseek-v4.1-flash-1214',
    credentialHandle: 'cred://replay',
    baseUrl: 'https://127.0.0.1:19999/v1',
    allowPrivateHost: true,
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    ...overrides,
  };
}

const echoTool = {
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

function captureFetch(responses: readonly unknown[]) {
  let callIndex = 0;
  const bodies: unknown[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (typeof init?.body === 'string') {
      bodies.push(JSON.parse(init.body) as unknown);
    }
    const next = responses[callIndex];
    callIndex += 1;
    if (next === undefined) throw new Error(`Unexpected fetch call ${callIndex}`);
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { spy, bodies };
}

describe('ADR-0075 Phase 2 provider-owned reasoning replay', () => {
  it('preserves active-turn same-origin OpenAI-compatible reasoning, strips prior turns, and restores raw tool-call bytes', () => {
    const source = {
      protocol: 'openai_chat' as const,
      provider: 'openai_compatible' as const,
      modelId: 'deepseek-v4.1-flash-1214',
      endpoint: 'https://relay.example.com/v1',
    };
    const rawArgs = '{ "msg" : "hi\\n\\u4f60\\u597d" }';
    const activeTurnPrompt = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        providerOptions: { ailoraReasoningSource: source },
        content: [
          {
            type: 'reasoning',
            text: 'secret chain of thought',
            providerOptions: { ailoraReasoningSource: source },
          },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'echo',
            input: { msg: 'parsed object that would lose whitespace' },
            providerOptions: {
              ailoraReasoningSource: source,
              ailoraRawToolInput: { raw: rawArgs },
            },
          },
        ],
      },
    ];
    const first = projectPromptForReasoningReplay(activeTurnPrompt, { source }) as Array<
      Record<string, unknown>
    >;
    const second = projectPromptForReasoningReplay(activeTurnPrompt, { source });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const assistant = first[2] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };
    // Active tool turn (index > lastUserIndex) preserves same-origin reasoning untouched!
    expect(assistant.content[0]).toMatchObject({
      type: 'reasoning',
      text: 'secret chain of thought',
    });
    expect(assistant.content[1]).toMatchObject({
      type: 'tool-call',
      input: rawArgs,
    });
    expect(assistant.providerOptions?.['openaiCompatible']?.['reasoning_content']).toBeUndefined();
    // Projection is idempotent across repeated steps.
    const third = projectPromptForReasoningReplay(first, { source });
    expect(JSON.stringify(third)).toBe(JSON.stringify(first));

    // Completed prior user turns (index < lastUserIndex) strip reasoning without '' placeholder.
    const completedTurnPrompt = [
      ...activeTurnPrompt,
      { role: 'user', content: [{ type: 'text', text: 'follow-up turn' }] },
    ];
    const projectedPrior = projectPromptForReasoningReplay(completedTurnPrompt, {
      source,
    }) as Array<Record<string, unknown>>;
    const priorAssistant = projectedPrior[2] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };
    expect(priorAssistant.content.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(priorAssistant.content[0]).toMatchObject({
      type: 'tool-call',
      input: rawArgs,
    });
    expect(
      priorAssistant.providerOptions?.['openaiCompatible']?.['reasoning_content'],
    ).toBeUndefined();

    // Cross-model active-turn fallback emits empty reasoning_content placeholder on tool-call turn.
    const crossProjected = projectPromptForReasoningReplay(activeTurnPrompt, {
      source: { ...source, modelId: 'other-model' },
    }) as Array<Record<string, unknown>>;
    const crossAssistant = crossProjected[2] as {
      content: Array<Record<string, unknown>>;
      providerOptions?: Record<string, Record<string, unknown>>;
    };
    expect(crossAssistant.content.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(crossAssistant.providerOptions?.['openaiCompatible']?.['reasoning_content']).toBe('');
  });

  it('keeps same-model Anthropic reasoning and strips cross-model/rejected blocks with a stable marker', () => {
    const source = {
      protocol: 'anthropic_messages' as const,
      provider: 'anthropic' as const,
      modelId: 'claude-sonnet-4-5',
      endpoint: 'https://api.anthropic.com',
    };
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'plan',
            providerOptions: {
              anthropic: { signature: 'sig_1' },
              ailoraReasoningSource: source,
            },
          },
          { type: 'tool-call', toolCallId: 't1', toolName: 'echo', input: { msg: 'hi' } },
        ],
      },
    ];
    const same = projectPromptForReasoningReplay(prompt, { source }) as Array<
      Record<string, unknown>
    >;
    expect(same).toBe(prompt);

    const otherSource = { ...source, modelId: 'claude-opus-4-1' };
    const cross = projectPromptForReasoningReplay(prompt, {
      source: otherSource,
    }) as Array<Record<string, unknown>>;
    const crossContent = cross[0]?.['content'] as Array<Record<string, unknown>>;
    expect(crossContent.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(
      (cross[0]?.['providerOptions'] as Record<string, Record<string, unknown>> | undefined)?.[
        'ailoraReasoningReplay'
      ],
    ).toMatchObject({ stripped: true, reason: 'cross_model' });
    // Repeated projections produce the same repaired prefix bytes.
    const crossAgain = projectPromptForReasoningReplay(prompt, {
      source: otherSource,
    });
    expect(JSON.stringify(crossAgain)).toBe(JSON.stringify(cross));

    const rejectedMessages = JSON.parse(JSON.stringify(prompt)) as ModelMessage[];
    const repairedCount = repairRejectedReasoningHistory(rejectedMessages as unknown[]);
    expect(repairedCount).toBe(1);
    const repaired = rejectedMessages[0] as unknown as Record<string, unknown>;
    expect(
      (repaired['content'] as Array<Record<string, unknown>>).some(
        (part) => part['type'] === 'reasoning',
      ),
    ).toBe(false);
    expect(
      (repaired['providerOptions'] as Record<string, Record<string, unknown>>)[
        'ailoraReasoningReplay'
      ],
    ).toMatchObject({ stripped: true, reason: 'rejected', rejected: true });
    const projectedRejected = projectPromptForReasoningReplay(rejectedMessages, {
      source,
    }) as Array<Record<string, unknown>>;
    expect(JSON.stringify(projectedRejected)).toBe(JSON.stringify(rejectedMessages));
  });

  it('keeps same-model OpenAI Responses encrypted reasoning and strips cross-model reasoning', () => {
    const source = {
      protocol: 'openai_responses' as const,
      provider: 'openai' as const,
      modelId: 'gpt-5',
      endpoint: 'https://api.openai.com/v1',
    };
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'summary',
            providerOptions: {
              openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc_1' },
              ailoraReasoningSource: source,
            },
          },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'echo', input: { msg: 'hi' } },
        ],
      },
    ];
    expect(projectPromptForReasoningReplay(prompt, { source })).toBe(prompt);
    const cross = projectPromptForReasoningReplay(prompt, {
      source: { ...source, modelId: 'gpt-5-mini' },
    }) as Array<Record<string, unknown>>;
    const content = cross[0]?.['content'] as Array<Record<string, unknown>>;
    expect(content.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(
      (cross[0]?.['providerOptions'] as Record<string, Record<string, unknown>>)[
        'ailoraReasoningReplay'
      ],
    ).toMatchObject({ stripped: true, reason: 'cross_model' });
  });

  it('keeps same-model Google thought signatures and strips signatures/reasoning cross-model', () => {
    const source = {
      protocol: 'google_genai' as const,
      provider: 'google' as const,
      modelId: 'gemini-2.5-pro',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    };
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'thought',
            providerOptions: {
              google: { thoughtSignature: 'sig_thought' },
              ailoraReasoningSource: source,
            },
          },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'echo',
            input: { msg: 'hi' },
            providerOptions: {
              google: { thoughtSignature: 'sig_call' },
              ailoraReasoningSource: source,
            },
          },
        ],
      },
    ];
    expect(projectPromptForReasoningReplay(prompt, { source })).toBe(prompt);
    const cross = projectPromptForReasoningReplay(prompt, {
      source: { ...source, modelId: 'gemini-2.5-flash' },
    }) as Array<Record<string, unknown>>;
    const content = cross[0]?.['content'] as Array<Record<string, unknown>>;
    expect(content.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(
      (content[0]?.['providerOptions'] as Record<string, unknown> | undefined)?.['google'],
    ).toBeUndefined();
    expect(
      (cross[0]?.['providerOptions'] as Record<string, Record<string, unknown>>)[
        'ailoraReasoningReplay'
      ],
    ).toMatchObject({ stripped: true, reason: 'cross_model' });
  });

  it('detects provider reasoning/signature rejection errors without misclassifying budget errors', () => {
    expect(
      isReasoningReplayRejectedMessage(
        'messages.2.content.0.thinking.signature: Invalid `signature` in `thinking` block',
      ),
    ).toBe(true);
    expect(isReasoningReplayRejectedMessage('Invalid encrypted_content for reasoning item')).toBe(
      true,
    );
    expect(isReasoningReplayRejectedMessage('Invalid thought_signature in functionCall')).toBe(
      true,
    );
    expect(
      isReasoningReplayRejectedMessage('max_tokens must be greater than thinking.budget_tokens'),
    ).toBe(false);
    expect(
      isReasoningReplayRejectedMessage(
        'Expected thinking or redacted_thinking, but found tool_use in assistant message',
      ),
    ).toBe(true);
    expect(
      isReasoningReplayRejectedMessage('Unknown field: reasoning_content is unsupported'),
    ).toBe(false);
    const contentField = classifyErrorDetails(
      new APICallError({
        message: 'Unknown field: reasoning_content is unsupported',
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: 'Unknown field: reasoning_content is unsupported' },
        }),
        isRetryable: false,
      }),
      'tr_content_field',
    );
    expect(contentField.reasoningReplayRejected).toBeUndefined();
    expect(contentField.rejectedFieldHint).toBe('reasoning_content');
    const budget = classifyErrorDetails(
      new APICallError({
        message: 'max_tokens must be greater than thinking.budget_tokens',
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: 'max_tokens must be greater than thinking.budget_tokens' },
        }),
        isRetryable: false,
      }),
      'tr_budget',
    );
    expect(budget.error.code).toBe('ERR_LLM_OUTPUT_BUDGET');
    expect(budget.reasoningReplayRejected).toBeUndefined();
    const signature = classifyErrorDetails(
      new APICallError({
        message: 'invalid signature in thinking block',
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: 'invalid signature in thinking block' } }),
        isRetryable: false,
      }),
      'tr_sig',
    );
    expect(signature.reasoningReplayRejected).toBe(true);
    expect(signature.rejectedFieldHint).toBeUndefined();
  });

  it('stamps streamed reasoning/signature metadata with replay source identity', async () => {
    const model = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-sonnet-4-5',
      doStream: async () => ({
        stream: (await import('ai/test')).simulateReadableStream({
          chunks: [
            { type: 'reasoning-start', id: 'r1' },
            { type: 'reasoning-delta', id: 'r1', delta: 'plan' },
            {
              type: 'reasoning-delta',
              id: 'r1',
              delta: '',
              providerMetadata: { anthropic: { signature: 'sig_stream' } },
            },
            { type: 'reasoning-end', id: 'r1' },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'done' },
            { type: 'text-end', id: 't1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'end_turn' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 3, reasoning: 2 },
              },
            },
          ],
        }),
      }),
    });
    const wrapped = wrapProviderReasoningReplay(model, {
      protocol: 'anthropic_messages',
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      endpoint: 'https://api.anthropic.com',
    });
    const result = streamText({ model: wrapped, prompt: 'go', maxRetries: 0 });
    let text = '';
    for await (const delta of result.textStream) text += delta;
    expect(text).toBe('done');
    const messages = await result.responseMessages;
    const assistant = messages.find((message) => message.role === 'assistant');
    const content = assistant?.content as Array<Record<string, unknown>>;
    const reasoning = content.find((part) => part['type'] === 'reasoning') as
      { providerOptions?: Record<string, Record<string, unknown>> } | undefined;
    expect(reasoning?.providerOptions?.['anthropic']?.['signature']).toBe('sig_stream');
    expect(reasoning?.providerOptions?.['ailoraReasoningSource']).toEqual({
      protocol: 'anthropic_messages',
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      endpoint: 'https://api.anthropic.com',
    });
  });

  it('repairs rejected Anthropic reasoning via gateway retry without disabling reasoning_effort', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const calls: Array<{ prompt: unknown[]; providerOptions?: unknown }> = [];
      let attempt = 0;
      const model = new MockLanguageModelV4({
        provider: 'anthropic.messages',
        modelId: 'claude-sonnet-4-5',
        doGenerate: async (options) => {
          calls.push({
            prompt: options.prompt as unknown[],
            ...(options.providerOptions !== undefined
              ? { providerOptions: options.providerOptions }
              : {}),
          });
          attempt += 1;
          if (attempt === 1) {
            throw new APICallError({
              message: 'invalid signature in thinking block',
              url: 'https://api.anthropic.com/v1/messages',
              requestBodyValues: {},
              statusCode: 400,
              responseBody: JSON.stringify({
                error: { message: 'invalid signature in thinking block' },
              }),
              isRetryable: false,
            });
          }
          return {
            content: [{ type: 'text', text: 'recovered' }],
            finishReason: { unified: 'stop', raw: 'end_turn' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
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
          deep: [
            makeRoute({
              provider: 'anthropic',
              apiProtocol: 'anthropic_messages',
              modelId: 'claude-sonnet-4-5',
              baseUrl: 'https://api.anthropic.com',
              allowPrivateHost: false,
              reasoningEffort: 'high',
              reasoningLevels: ['off', 'low', 'medium', 'high'],
            }),
          ],
        },
        resolveLanguageModel: () => model,
      });
      const messages: ModelMessage[] = [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'stale thought',
              providerOptions: { anthropic: { signature: 'bad_sig' } },
            },
            { type: 'tool-call', toolCallId: 't1', toolName: 'echo', input: { msg: 'hi' } },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 't1',
              toolName: 'echo',
              output: { type: 'json', value: { ok: true } },
            },
          ],
        },
      ];
      const result = await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        usageScope: 'verifier',
        traceId: 'tr_replay_repair',
        messages,
        maxSteps: 1,
      });
      expect(result.text).toBe('recovered');
      expect(calls).toHaveLength(2);
      expect(calls[1]?.providerOptions).toMatchObject({
        anthropic: { thinking: { type: 'enabled' } },
      });
      const secondAssistant = (calls[1]?.prompt as Array<Record<string, unknown>>).find(
        (message) => message['role'] === 'assistant',
      );
      expect(
        (secondAssistant?.['content'] as Array<Record<string, unknown>> | undefined)?.some(
          (part) => part['type'] === 'reasoning',
        ),
      ).toBe(false);
      expect(
        (
          secondAssistant?.['providerOptions'] as
            Record<string, Record<string, unknown>> | undefined
        )?.['ailoraReasoningReplay'],
      ).toMatchObject({ stripped: true, reason: 'rejected', rejected: true });
      expect(
        (messages[1]?.content as Array<Record<string, unknown>>).some(
          (part) => part['type'] === 'reasoning',
        ),
      ).toBe(false);
      const usage = db
        .prepare(
          'SELECT usage_scope, layer, reasoning_effort FROM model_usage ORDER BY rowid DESC LIMIT 1',
        )
        .get() as { usage_scope: string; layer: string; reasoning_effort: string };
      expect(usage).toEqual({
        usage_scope: 'verifier',
        layer: 'verifier',
        reasoning_effort: 'high',
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });

  it('strips unmarked legacy reasoning/signatures fail-closed across protocols', () => {
    const source = {
      protocol: 'anthropic_messages' as const,
      provider: 'anthropic' as const,
      modelId: 'claude-sonnet-4-5',
      endpoint: 'https://api.anthropic.com',
    };
    const legacy = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'legacy unmarked thought',
            providerOptions: { anthropic: { signature: 'sig_legacy' } },
          },
          { type: 'text', text: 'legacy answer' },
        ],
      },
    ];
    const projected = projectPromptForReasoningReplay(legacy, { source }) as Array<
      Record<string, unknown>
    >;
    const content = projected[0]?.['content'] as Array<Record<string, unknown>>;
    expect(content.some((part) => part['type'] === 'reasoning')).toBe(false);
    expect(JSON.stringify(content)).not.toContain('sig_legacy');
    expect(
      (projected[0]?.['providerOptions'] as Record<string, Record<string, unknown>>)[
        'ailoraReasoningReplay'
      ],
    ).toMatchObject({ stripped: true, reason: 'cross_model' });

    const protocolCases = [
      {
        source: {
          protocol: 'openai_chat' as const,
          provider: 'openai_compatible' as const,
          modelId: 'deepseek-v4.1-flash-1214',
        },
        part: { type: 'reasoning', text: 'legacy unmarked thought' },
        secret: 'legacy unmarked thought',
      },
      {
        source: {
          protocol: 'openai_responses' as const,
          provider: 'openai' as const,
          modelId: 'gpt-5',
        },
        part: {
          type: 'reasoning',
          text: 'legacy unmarked thought',
          providerOptions: { openai: { itemId: 'rs_legacy', encryptedContent: 'enc_legacy' } },
        },
        secret: 'enc_legacy',
      },
      {
        source: {
          protocol: 'google_genai' as const,
          provider: 'google' as const,
          modelId: 'gemini-2.5-pro',
        },
        part: {
          type: 'reasoning',
          text: 'legacy unmarked thought',
          providerOptions: { google: { thoughtSignature: 'sig_google_legacy' } },
        },
        secret: 'sig_google_legacy',
      },
    ];
    for (const protocolCase of protocolCases) {
      const legacyMessages = [
        {
          role: 'assistant',
          content: [protocolCase.part, { type: 'text', text: 'legacy answer' }],
        },
      ];
      const next = projectPromptForReasoningReplay(legacyMessages, {
        source: protocolCase.source,
      }) as Array<Record<string, unknown>>;
      const nextContent = next[0]?.['content'] as Array<Record<string, unknown>>;
      expect(
        nextContent.some((part) => part['type'] === 'reasoning'),
        protocolCase.source.protocol,
      ).toBe(false);
      expect(JSON.stringify(nextContent)).not.toContain(protocolCase.secret);
      if (protocolCase.source.protocol !== 'openai_chat') {
        expect(
          (next[0]?.['providerOptions'] as Record<string, Record<string, unknown>>)[
            'ailoraReasoningReplay'
          ],
          protocolCase.source.protocol,
        ).toMatchObject({ stripped: true, reason: 'cross_model' });
      }
    }
  });

  it('keeps OpenAI-compatible empty reasoning placeholder after rejected-history repair', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'bad chain' },
          { type: 'tool-call', toolCallId: 't1', toolName: 'echo', input: { msg: 'hi' } },
        ],
      },
    ];
    expect(repairRejectedReasoningHistory(messages, 'openai_chat')).toBe(1);
    const assistant = messages[0] as Record<string, unknown>;
    expect(
      (assistant['content'] as Array<Record<string, unknown>>).some(
        (part) => part['type'] === 'reasoning',
      ),
    ).toBe(false);
    expect(
      (assistant['providerOptions'] as Record<string, Record<string, unknown>>)['openaiCompatible'],
    ).toMatchObject({ reasoning_content: '' });
    const source = {
      protocol: 'openai_chat' as const,
      provider: 'openai_compatible' as const,
      modelId: 'deepseek-v4.1-flash-1214',
    };
    const projected = projectPromptForReasoningReplay(messages, { source }) as Array<
      Record<string, unknown>
    >;
    expect(
      (projected[0]?.['providerOptions'] as Record<string, Record<string, unknown>>)[
        'openaiCompatible'
      ],
    ).toMatchObject({ reasoning_content: '' });
    const omitted = projectPromptForReasoningReplay(messages, {
      source,
      omitReasoningContentPlaceholder: true,
    }) as Array<Record<string, unknown>>;
    expect(
      (omitted[0]?.['providerOptions'] as Record<string, Record<string, unknown>> | undefined)?.[
        'openaiCompatible'
      ],
    ).toBeUndefined();
  });

  it('repairs rejected Anthropic reasoning on the stream path without stripping effort', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const tv = createTempVault();
    try {
      runMigrations(db);
      const calls: Array<{ prompt: unknown[]; providerOptions?: unknown }> = [];
      let attempt = 0;
      const model = new MockLanguageModelV4({
        provider: 'anthropic.messages',
        modelId: 'claude-sonnet-4-5',
        doStream: async (options) => {
          calls.push({
            prompt: options.prompt as unknown[],
            ...(options.providerOptions !== undefined
              ? { providerOptions: options.providerOptions }
              : {}),
          });
          attempt += 1;
          if (attempt === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'error',
                    error: new APICallError({
                      message: 'invalid signature in thinking block',
                      url: 'https://api.anthropic.com/v1/messages',
                      requestBodyValues: {},
                      statusCode: 400,
                      responseBody: JSON.stringify({
                        error: { message: 'invalid signature in thinking block' },
                      }),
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
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'stream-recovered' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'end_turn' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });
      const gateway = new ModelGateway({
        db,
        vault: tv.vault,
        catalog: {
          deep: [
            makeRoute({
              provider: 'anthropic',
              apiProtocol: 'anthropic_messages',
              modelId: 'claude-sonnet-4-5',
              baseUrl: 'https://api.anthropic.com',
              allowPrivateHost: false,
              reasoningEffort: 'high',
              reasoningLevels: ['off', 'low', 'medium', 'high'],
            }),
          ],
        },
        resolveLanguageModel: () => model,
      });
      const messages: ModelMessage[] = [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'stale thought',
              providerOptions: { anthropic: { signature: 'bad_sig_stream' } },
            },
            { type: 'tool-call', toolCallId: 't1', toolName: 'echo', input: { msg: 'hi' } },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 't1',
              toolName: 'echo',
              output: { type: 'json', value: { ok: true } },
            },
          ],
        },
      ];
      const handle = await gateway.streamText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'verifier',
        usageScope: 'verifier',
        traceId: 'tr_stream_replay_repair',
        messages,
      });
      let streamed = '';
      for await (const delta of handle.textStream) streamed += delta;
      await handle.finalize();
      expect(streamed).toBe('stream-recovered');
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[0]?.prompt)).toContain('bad_sig_stream');
      expect(JSON.stringify(calls[1]?.prompt)).not.toContain('bad_sig_stream');
      expect(JSON.stringify(calls[1]?.prompt)).not.toContain('stale thought');
      expect(calls[1]?.providerOptions).toMatchObject({
        anthropic: { thinking: { type: 'enabled' } },
      });
    } finally {
      tv.cleanup();
      db.close();
    }
  });
});

describe('ADR-0075 Phase 2 protocol wire replay', () => {
  it('preserves OpenAI-compatible two-step active-turn reasoning_content and raw tool arguments on the wire', async () => {
    const rawArgs = '{ "msg" : "hi\\n\\u4f60\\u597d" }';
    const { spy, bodies } = captureFetch([
      {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'deepseek-v4.1-flash-1214',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              reasoning_content: 'secret chain',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'echo', arguments: rawArgs },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      {
        id: 'chatcmpl-2',
        object: 'chat.completion',
        created: 2,
        model: 'deepseek-v4.1-flash-1214',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'done' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 },
      },
    ]);
    try {
      const route = makeRoute({ reasoningEffort: 'low' });
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      const result = await generateText({
        model,
        prompt: 'go',
        tools: echoTool,
        stopWhen: stepCountIs(2),
        maxRetries: 0,
      });
      expect(result.text).toBe('done');
      expect(bodies).toHaveLength(2);
      const second = bodies[1] as {
        messages: Array<Record<string, unknown>>;
      };
      const first = bodies[0] as { messages: Array<Record<string, unknown>> };
      expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(
        JSON.stringify(first.messages),
      );
      const assistant = second.messages.find((message) => message['role'] === 'assistant') as
        | {
            reasoning_content?: unknown;
            tool_calls?: Array<{ function?: { arguments?: unknown } }>;
          }
        | undefined;
      expect(assistant?.reasoning_content).toBe('secret chain');
      expect(assistant?.tool_calls?.[0]?.function?.arguments).toBe(rawArgs);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps same-model Anthropic thinking+signature through a two-step wire request', async () => {
    const { spy, bodies } = captureFetch([
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig_1' },
          { type: 'tool_use', id: 'toolu_1', name: 'echo', input: { msg: 'hi' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 2 },
      },
    ]);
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
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      const providerOptions = buildProviderOptionsForRoute(route);
      const result = await generateText({
        model,
        prompt: 'go',
        tools: echoTool,
        stopWhen: stepCountIs(2),
        maxRetries: 0,
        ...(providerOptions ? { providerOptions } : {}),
      });
      expect(result.text).toBe('done');
      expect(bodies).toHaveLength(2);
      const second = bodies[1] as {
        messages: Array<{ role: string; content: unknown }>;
        thinking?: unknown;
        max_tokens?: number;
        tools?: unknown;
      };
      const firstBody = bodies[0] as { messages: unknown[]; tools?: unknown };
      expect(JSON.stringify(second.messages.slice(0, firstBody.messages.length))).toBe(
        JSON.stringify(firstBody.messages),
      );
      expect(JSON.stringify(second.tools)).toBe(JSON.stringify(firstBody.tools));
      const assistant = second.messages.find((message) => message.role === 'assistant');
      expect(JSON.stringify(assistant?.content)).toContain('thinking');
      expect(JSON.stringify(assistant?.content)).toContain('sig_1');
      expect(second.thinking).toEqual({ type: 'enabled', budget_tokens: 16_384 });
      expect(second.max_tokens).toBeGreaterThanOrEqual(16_384 + 1024);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves same-model OpenAI Responses encrypted reasoning with store:false for explicit and default effort', async () => {
    for (const reasoningEffort of ['high', 'default'] as const) {
      const { spy, bodies } = captureFetch([
        {
          id: 'resp_1',
          created_at: 1,
          model: 'gpt-5',
          output: [
            {
              type: 'reasoning',
              id: 'rs_1',
              summary: [{ type: 'summary_text', text: 'plan' }],
              encrypted_content: 'enc_1',
            },
            {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'echo',
              arguments: '{"msg":"hi"}',
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 2 },
          },
          status: 'completed',
          incomplete_details: null,
        },
        {
          id: 'resp_2',
          created_at: 2,
          model: 'gpt-5',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'done', annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 20,
            output_tokens: 2,
            total_tokens: 22,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
          status: 'completed',
          incomplete_details: null,
        },
      ]);
      try {
        const route = makeRoute({
          provider: 'openai',
          apiProtocol: 'openai_responses',
          modelId: 'gpt-5',
          baseUrl: 'https://127.0.0.1:19999/v1',
          reasoningEffort,
        });
        const model = await createLanguageModelWithSecret(route, 'sk-replay');
        const providerOptions = buildProviderOptionsForRoute(route);
        const result = await generateText({
          model,
          prompt: 'go',
          tools: echoTool,
          stopWhen: stepCountIs(2),
          maxRetries: 0,
          ...(providerOptions ? { providerOptions } : {}),
        });
        expect(result.text).toBe('done');
        expect(bodies).toHaveLength(2);
        const second = bodies[1] as {
          store?: unknown;
          include?: unknown;
          input: Array<Record<string, unknown>>;
          tools?: unknown;
        };
        const firstBody = bodies[0] as { input: unknown[]; tools?: unknown };
        expect(JSON.stringify(second.input.slice(0, firstBody.input.length))).toBe(
          JSON.stringify(firstBody.input),
        );
        expect(JSON.stringify(second.tools)).toBe(JSON.stringify(firstBody.tools));
        expect(second.store).toBe(false);
        expect(second.include).toContain('reasoning.encrypted_content');
        const reasoningItem = second.input.find((item) => item['type'] === 'reasoning');
        expect(reasoningItem).toMatchObject({
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: 'enc_1',
        });
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('preserves same-model Google thought signatures through a two-step wire request', async () => {
    const { spy, bodies } = captureFetch([
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'plan', thought: true, thoughtSignature: 'sig_thought' },
                {
                  functionCall: { name: 'echo', args: { msg: 'hi' } },
                  thoughtSignature: 'sig_call',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
      {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'done' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, totalTokenCount: 22 },
      },
    ]);
    try {
      const route = makeRoute({
        provider: 'google',
        apiProtocol: 'google_genai',
        modelId: 'gemini-2.5-pro',
        baseUrl: 'https://127.0.0.1:19999/google',
        reasoningEffort: 'high',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      });
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      const providerOptions = buildProviderOptionsForRoute(route);
      const result = await generateText({
        model,
        prompt: 'go',
        tools: echoTool,
        stopWhen: stepCountIs(2),
        maxRetries: 0,
        ...(providerOptions ? { providerOptions } : {}),
      });
      expect(result.text).toBe('done');
      expect(bodies).toHaveLength(2);
      const second = bodies[1] as {
        contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        tools?: unknown;
      };
      const firstBody = bodies[0] as { contents: unknown[]; tools?: unknown };
      expect(JSON.stringify(second.contents.slice(0, firstBody.contents.length))).toBe(
        JSON.stringify(firstBody.contents),
      );
      expect(JSON.stringify(second.tools)).toBe(JSON.stringify(firstBody.tools));
      const modelContent = second.contents.find((content) => content.role === 'model');
      const serialized = JSON.stringify(modelContent?.parts ?? []);
      expect(serialized).toContain('sig_thought');
      expect(serialized).toContain('sig_call');
    } finally {
      spy.mockRestore();
    }
  });

  it('strips cross-model reasoning and signatures on Anthropic/OpenAI Responses/Google wire bodies', async () => {
    const anthropicSource = {
      protocol: 'anthropic_messages' as const,
      provider: 'anthropic' as const,
      modelId: 'claude-sonnet-4-5',
      endpoint: 'https://127.0.0.1:19999/anthropic',
    };
    const anthropicCapture = captureFetch([
      {
        id: 'msg_cross',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-1',
        content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    ]);
    try {
      const route = makeRoute({
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'claude-opus-4-1',
        baseUrl: 'https://127.0.0.1:19999/anthropic',
        reasoningEffort: 'high',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
        maxOutputTokens: 64_000,
      });
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      await generateText({
        model,
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: 'foreign thought',
                providerOptions: {
                  anthropic: { signature: 'sig_foreign' },
                  ailoraReasoningSource: anthropicSource,
                },
              },
              { type: 'text', text: 'previous answer' },
            ],
          },
          { role: 'user', content: 'next' },
        ],
        maxRetries: 0,
      });
      expect(JSON.stringify(anthropicCapture.bodies[0])).not.toContain('sig_foreign');
      expect(JSON.stringify(anthropicCapture.bodies[0])).not.toContain('foreign thought');
      expect(JSON.stringify(anthropicCapture.bodies[0])).toContain('previous answer');
    } finally {
      anthropicCapture.spy.mockRestore();
    }

    const responsesSource = {
      protocol: 'openai_responses' as const,
      provider: 'openai' as const,
      modelId: 'gpt-5',
      endpoint: 'https://127.0.0.1:19999/v1',
    };
    const responsesCapture = captureFetch([
      {
        id: 'resp_cross',
        created_at: 1,
        model: 'gpt-5-mini',
        output: [
          {
            id: 'msg_cross',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'done', annotations: [] }],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
        status: 'completed',
        incomplete_details: null,
      },
    ]);
    try {
      const route = makeRoute({
        provider: 'openai',
        apiProtocol: 'openai_responses',
        modelId: 'gpt-5-mini',
        baseUrl: 'https://127.0.0.1:19999/v1',
        reasoningEffort: 'high',
      });
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      const providerOptions = buildProviderOptionsForRoute(route);
      await generateText({
        model,
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: 'foreign summary',
                providerOptions: {
                  openai: { itemId: 'rs_foreign', reasoningEncryptedContent: 'enc_foreign' },
                  ailoraReasoningSource: responsesSource,
                },
              },
              { type: 'text', text: 'previous answer' },
            ],
          },
          { role: 'user', content: 'next' },
        ],
        maxRetries: 0,
        ...(providerOptions ? { providerOptions } : {}),
      });
      const body = responsesCapture.bodies[0] as { input: Array<Record<string, unknown>> };
      expect(body.input.some((item) => item['type'] === 'reasoning')).toBe(false);
      expect(JSON.stringify(body.input)).not.toContain('enc_foreign');
      expect(JSON.stringify(body.input)).toContain('previous answer');
    } finally {
      responsesCapture.spy.mockRestore();
    }

    const googleSource = {
      protocol: 'google_genai' as const,
      provider: 'google' as const,
      modelId: 'gemini-2.5-pro',
      endpoint: 'https://127.0.0.1:19999/google',
    };
    const googleCapture = captureFetch([
      {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'done' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      },
    ]);
    try {
      const route = makeRoute({
        provider: 'google',
        apiProtocol: 'google_genai',
        modelId: 'gemini-2.5-flash',
        baseUrl: 'https://127.0.0.1:19999/google',
        reasoningEffort: 'high',
        reasoningLevels: ['off', 'low', 'medium', 'high'],
      });
      const model = await createLanguageModelWithSecret(route, 'sk-replay');
      await generateText({
        model,
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: 'foreign thought',
                providerOptions: {
                  google: { thoughtSignature: 'sig_foreign' },
                  ailoraReasoningSource: googleSource,
                },
              },
              { type: 'text', text: 'previous answer' },
            ],
          },
          { role: 'user', content: 'next' },
        ],
        maxRetries: 0,
      });
      const serialized = JSON.stringify(googleCapture.bodies[0]);
      expect(serialized).not.toContain('sig_foreign');
      expect(serialized).not.toContain('foreign thought');
      expect(serialized).toContain('previous answer');
    } finally {
      googleCapture.spy.mockRestore();
    }
  });
});
