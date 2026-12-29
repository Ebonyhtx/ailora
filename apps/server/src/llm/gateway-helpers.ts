import { createHash } from 'node:crypto';
import { asSchema, type LanguageModelUsage, type ModelMessage, type ToolSet } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { resolveApiProtocol, type ModelRouteCandidate } from './catalog.js';
import type { ModelLayer, ServerPlane } from './gateway.js';

/**
 * Deterministic CJK/Latin-aware token estimator matching `steward/context-budget.ts` without
 * violating server element import boundaries.
 */
export function estimatePromptTextTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(nonAscii * 1.15 + ascii / 3.8);
}

export function resolveLayerFromRequest(
  layer: ModelLayer | undefined,
  plane: ServerPlane,
): ModelLayer {
  if (layer) return layer;
  switch (plane) {
    case 'interaction':
    case 'orchestrator':
      return 'main';
    case 'capabilities':
      return 'worker';
    case 'steward':
      return 'steward';
  }
}

export function normalizeUsage(usage: LanguageModelUsage | undefined): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly hasCacheMetrics: boolean;
} {
  const rawRead = usage?.inputTokenDetails?.cacheReadTokens;
  const rawWrite = usage?.inputTokenDetails?.cacheWriteTokens;
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: rawRead ?? 0,
    cacheWriteTokens: rawWrite ?? 0,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens ?? 0,
    hasCacheMetrics: rawRead !== undefined || rawWrite !== undefined,
  };
}

export interface SystemPromptBlock {
  readonly text: string;
  readonly cacheControl?: boolean | undefined;
}

const NON_CACHEABLE_ANTHROPIC_PART_TYPES = new Set(['reasoning', 'thinking', 'redacted_thinking']);
const ANTHROPIC_MIN_CACHE_TOKENS = 1_024;
// Reserve 1 of Anthropic's 4 breakpoints for top-level automatic `cache_control`.
const MAX_EXPLICIT_ANTHROPIC_BREAKPOINTS = 3;

function isCacheableAnthropicMessage(msg: ModelMessage): boolean {
  if (msg.role === 'system') {
    return typeof msg.content === 'string' && msg.content.trim().length > 0;
  }
  if (typeof msg.content === 'string') {
    return msg.content.trim().length > 0;
  }
  if (!Array.isArray(msg.content) || msg.content.length === 0) {
    return false;
  }
  // `@ai-sdk/anthropic` attaches message-level `cache_control` to the last non-empty part of
  // an assistant message. Skip messages whose last non-empty part is a non-cacheable
  // thinking/redacted_thinking/reasoning block.
  for (let i = msg.content.length - 1; i >= 0; i -= 1) {
    const part = msg.content[i] as unknown as Record<string, unknown> | undefined;
    if (!part || typeof part !== 'object') continue;
    const partType = typeof part['type'] === 'string' ? part['type'] : '';
    if (
      partType === 'text' &&
      typeof part['text'] === 'string' &&
      part['text'].trim().length === 0
    ) {
      continue;
    }
    return !NON_CACHEABLE_ANTHROPIC_PART_TYPES.has(partType);
  }
  return false;
}

/**
 * Applies Anthropic ephemeral prompt cache breakpoints (`<= 3` explicit blocks, leaving 1 slot
 * for top-level automatic `cacheControl` within Anthropic's 4-breakpoint limit) cleanly without
 * duplicating `system` messages when history already begins with a system entry.
 * Supports multi-block `systemBlocks` (ADR-0113 / ADR-0116) using token estimation (`>= 1024`
 * tokens) and skipping non-cacheable `thinking`/`redacted_thinking` blocks.
 */
export function applyProviderCacheHints(
  route: Pick<ModelRouteCandidate, 'provider' | 'modelId' | 'apiProtocol' | 'capabilities'>,
  system: string | undefined,
  messages: ModelMessage[] | undefined,
  systemBlocks?: readonly SystemPromptBlock[] | undefined,
): {
  readonly system: string | undefined;
  readonly messages: ModelMessage[] | undefined;
} {
  const nonEmptyBlocks = (systemBlocks ?? []).filter((b) => b.text.trim().length > 0);
  const effectiveSystem =
    nonEmptyBlocks.length > 0 ? nonEmptyBlocks.map((b) => b.text).join('\n\n') : system;

  if (!messages || messages.length === 0) {
    return { system: effectiveSystem, messages };
  }
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const cachingEnabled = route.capabilities?.promptCaching ?? true;
  if (protocol !== 'anthropic_messages' || !cachingEnabled) {
    return { system: effectiveSystem, messages };
  }

  const annotated: ModelMessage[] = messages.map((m) => ({ ...m }));
  let nextSystem = effectiveSystem;
  let breakpointsUsed = 0;

  if (annotated[0]?.role !== 'system') {
    if (nonEmptyBlocks.length > 0) {
      const systemMessages: ModelMessage[] = [];
      for (const block of nonEmptyBlocks) {
        const shouldCache =
          block.cacheControl !== false &&
          estimatePromptTextTokens(block.text) >= ANTHROPIC_MIN_CACHE_TOKENS &&
          breakpointsUsed < MAX_EXPLICIT_ANTHROPIC_BREAKPOINTS - 1;
        if (shouldCache) {
          breakpointsUsed += 1;
          systemMessages.push({
            role: 'system',
            content: block.text,
            providerOptions: {
              anthropic: {
                cacheControl: { type: 'ephemeral' },
              },
            },
          });
        } else {
          systemMessages.push({
            role: 'system',
            content: block.text,
          });
        }
      }
      if (breakpointsUsed > 0) {
        annotated.unshift(...systemMessages);
        nextSystem = undefined;
      }
    } else if (nextSystem && estimatePromptTextTokens(nextSystem) >= ANTHROPIC_MIN_CACHE_TOKENS) {
      annotated.unshift({
        role: 'system',
        content: nextSystem,
        providerOptions: {
          anthropic: {
            cacheControl: { type: 'ephemeral' },
          },
        },
      });
      nextSystem = undefined;
      breakpointsUsed += 1;
    }
  }

  if (messages.length >= 4 && breakpointsUsed < MAX_EXPLICIT_ANTHROPIC_BREAKPOINTS) {
    for (let bpIdx = annotated.length - 2; bpIdx >= 0; bpIdx -= 1) {
      const bpMsg = annotated[bpIdx];
      if (!bpMsg || bpMsg.role === 'system' || !isCacheableAnthropicMessage(bpMsg)) {
        continue;
      }
      annotated[bpIdx] = {
        ...bpMsg,
        providerOptions: {
          ...(bpMsg.providerOptions ?? {}),
          anthropic: {
            ...((bpMsg.providerOptions?.['anthropic'] as Record<string, unknown> | undefined) ??
              {}),
            cacheControl: { type: 'ephemeral' },
          },
        },
      } as ModelMessage;
      breakpointsUsed += 1;
      break;
    }
  }

  // Enforce hard <= 3 explicit breakpoints cap (reserving 1 slot for top-level automatic cache)
  // and remove any pre-annotated breakpoint sitting on a non-cacheable thinking-only message.
  let seenBp = 0;
  for (let i = 0; i < annotated.length; i += 1) {
    const msg = annotated[i] as unknown as Record<string, unknown>;
    const po = msg['providerOptions'] as Record<string, Record<string, unknown>> | undefined;
    if (po?.['anthropic']?.['cacheControl']) {
      const cacheable = isCacheableAnthropicMessage(annotated[i]!);
      if (cacheable) seenBp += 1;
      if (!cacheable || seenBp > MAX_EXPLICIT_ANTHROPIC_BREAKPOINTS) {
        const nextAnthropic = { ...po['anthropic'] };
        delete nextAnthropic['cacheControl'];
        const nextPo: Record<string, unknown> = { ...po };
        if (Object.keys(nextAnthropic).length > 0) {
          nextPo['anthropic'] = nextAnthropic;
        } else {
          delete nextPo['anthropic'];
        }
        const nextMsg: Record<string, unknown> = { ...msg };
        if (Object.keys(nextPo).length > 0) {
          nextMsg['providerOptions'] = nextPo;
        } else {
          delete nextMsg['providerOptions'];
        }
        annotated[i] = nextMsg as unknown as ModelMessage;
      }
    }
  }

  return { system: nextSystem, messages: annotated };
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? '';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: string[] = [];
  for (const key of keys) {
    const item = obj[key];
    if (item === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableJsonStringify(item)}`);
  }
  return `{${entries.join(',')}}`;
}

/**
 * Returns deterministically sorted `tools`, explicit `toolOrder`, and a stable SHA-256
 * fingerprint of the canonical tool definitions so tool schemas are byte-identical across calls.
 */
export function canonicalizeToolsForCache(tools: ToolSet | undefined): {
  readonly sortedTools: ToolSet | undefined;
  readonly toolOrder: readonly string[] | undefined;
  readonly toolsSha256: string;
} {
  if (!tools) {
    return { sortedTools: undefined, toolOrder: undefined, toolsSha256: '' };
  }
  const toolOrder = Object.keys(tools).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (toolOrder.length === 0) {
    return { sortedTools: tools, toolOrder: [], toolsSha256: '' };
  }
  const sortedTools: ToolSet = {};
  const descriptorParts: string[] = [];
  for (const name of toolOrder) {
    const def = tools[name];
    if (!def) continue;
    sortedTools[name] = def;
    const record = def as unknown as {
      readonly description?: unknown;
      readonly inputSchema?: unknown;
    };
    let schemaJson = '';
    if (record.inputSchema !== undefined) {
      try {
        schemaJson = stableJsonStringify(asSchema(record.inputSchema as never).jsonSchema);
      } catch {
        schemaJson = typeof record.inputSchema;
      }
    }
    descriptorParts.push(
      `${name}:${typeof record.description === 'string' ? record.description : ''}:${schemaJson}`,
    );
  }
  const toolsSha256 = createHash('sha256').update(descriptorParts.join('\n'), 'utf8').digest('hex');
  return { sortedTools, toolOrder, toolsSha256 };
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted before retry backoff'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted during retry backoff'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function extractStepToolNames(step: {
  readonly toolCalls?: readonly { toolName: string }[];
}): string[] {
  return (step.toolCalls ?? []).map((tc) => tc.toolName);
}
