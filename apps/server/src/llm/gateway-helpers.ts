import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  asSchema,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import type { ZodTypeAny } from 'zod';
import {
  AiloraError,
  type BuiltinSubagentTemplate,
  type LlmStreamActivityEvent,
  type SubagentTemplate,
} from '@ailora/protocol';
import type { ExplicitReasoningLevel } from '@ailora/model-option-map';
import type { SealedVault } from '../vault/index.js';
import {
  classifyErrorDetails,
  resolveApiProtocol,
  type ApiProtocol,
  type CreateLanguageModelRuntimeOptions,
  type ModelRouteCandidate,
  type ModelScenario,
  type ModelTier,
  type ProviderKind,
  type ReasoningEffort,
  type TierCatalog,
} from './catalog.js';
import type { ModelRequestAdmission } from './request-admission.js';

export type ServerPlane = 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
export type ModelLayer = 'main' | 'worker' | 'verifier' | 'steward';
export type LegacyModelLayer = 'chat' | 'router' | 'watch' | 'attention';
export type CacheStatus = 'hit' | 'miss' | 'unknown';
export type UsageScope = 'main_turn' | 'sidecar' | 'worker' | 'verifier' | 'steward' | 'unknown';

export interface ModelGatewayOptions {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly catalog: TierCatalog;
  readonly allowPrivateEgressHosts?: readonly string[] | undefined;
  readonly maxAttemptsPerRoute?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  /** Minimum wait before retrying a transient rate-limit response on the same route. */
  readonly rateLimitBackoffMs?: number | undefined;
  /** ADR-0076 initial per-bucket admission cap (default 3, matching max concurrent Runs). */
  readonly maxConcurrentRuns?: number | undefined;
  /** Optional shared admission controller for tests/custom wiring; defaults to a process-local one. */
  readonly admission?: ModelRequestAdmission | undefined;
  /**
   * Controls whether `generateText()` uses SSE streaming transport (`streamText`) under the hood
   * to prevent upstream/proxy `headersTimeout` failures during long thinking or code-generation
   * turns. Defaults to `true` for real provider routes and `false` when `resolveLanguageModel`
   * test doubles are injected.
   */
  readonly useStreamingInGenerateText?: boolean | undefined;
  readonly resolveLanguageModel?:
    | ((
        route: ModelRouteCandidate,
        runtimeOptions?: CreateLanguageModelRuntimeOptions,
      ) => Promise<LanguageModel> | LanguageModel)
    | undefined;
  readonly resolveEmbeddingModel?:
    ((route: ModelRouteCandidate) => Promise<EmbeddingModel> | EmbeddingModel) | undefined;
}

export interface TwoTierRouteLookupOptions {
  /**
   * ADR-0124 WS3: Subagent template slug (`'research' | 'worker' | 'browser' | 'email'` or
   * custom workspace template slug) used by `resolveTwoTierModelSelection`.
   */
  readonly subagentTemplate?: SubagentTemplate | undefined;
  /**
   * Optional built-in base template for custom workspace subagent templates so per-template
   * model/reasoning overrides inherit cleanly from the underlying built-in template.
   */
  readonly subagentBaseTemplate?: BuiltinSubagentTemplate | undefined;
}

export interface GenerateChatRequest {
  readonly tier: Exclude<ModelTier, 'embedding'>;
  readonly scenario?: ModelScenario | undefined;
  /** ADR-0124 WS3: Optional subagent template slug for 2-tier model & reasoning resolution. */
  readonly subagentTemplate?: SubagentTemplate | undefined;
  /** ADR-0124 WS3: Optional built-in base template for custom workspace subagent templates. */
  readonly subagentBaseTemplate?: BuiltinSubagentTemplate | undefined;
  readonly plane: ServerPlane;
  readonly layer?: ModelLayer | undefined;
  /** Cache/usage attribution context (ADR-0075); derived from plane/layer when omitted. */
  readonly usageScope?: UsageScope | undefined;
  readonly prefixSha256?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly system?: string | undefined;
  /** Optional ordered system blocks for multi-breakpoint prompt caching (ADR-0113). */
  readonly systemBlocks?:
    readonly { readonly text: string; readonly cacheControl?: boolean | undefined }[] | undefined;
  readonly prompt?: string | undefined;
  readonly messages?: ModelMessage[] | undefined;
  readonly tools?: ToolSet | undefined;
  /** Optional structured final-output schema (ADR-0041 MainTurnResponse contract). */
  readonly outputSchema?: ZodTypeAny | undefined;
  readonly toolChoice?: 'auto' | 'none' | 'required' | undefined;
  readonly maxSteps?: number | undefined;
  /** Stop the multi-step tool loop right after any of these tools executes (e.g. `finish`). */
  readonly stopWhenToolNames?: readonly string[] | undefined;
  /** Optional custom predicate checked after each tool step to halt further model turns immediately. */
  readonly stopWhen?: (() => boolean) | undefined;
  readonly onStepFinish?: ((step: { readonly toolNames: readonly string[] }) => void) | undefined;
  readonly onToolExecutionStart?:
    | ((info: {
        readonly toolName: string;
        readonly toolCallId?: string | undefined;
        readonly input?: unknown;
      }) => void)
    | undefined;
  /** Throttled live streaming progress callback (ADR-0116 K3; never exposes subagent prose). */
  readonly onStreamProgress?: ((event: LlmStreamActivityEvent) => void) | undefined;
  readonly maxOutputTokens?: number | undefined;
  /** Cumulative output-token cap across every model step in this single generateText call. */
  readonly maxTotalOutputTokens?: number | undefined;
  /**
   * ADR-0069 / ADR-0123: restrict candidate routes to models whose resolved capabilities declare
   * vision support. Used by adaptive multimodal `read` vision fallback so visual queries are only
   * attempted with a model that can actually accept image content.
   */
  readonly requireVision?: boolean | undefined;
  readonly temperature?: number | undefined;
  readonly cacheKey?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /**
   * ADR-0076: user-visible observer calls (e.g. acceptance presentation) bypass provider
   * admission queuing and never consume capacity, regardless of accounting `usageScope`.
   */
  readonly observer?: boolean | undefined;
}

export interface GenerateChatResponse {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly costUsd: number;
  readonly latencyMs: number;
  /**
   * Full assistant/tool message trail produced across every tool-loop step in this call.
   * Multi-round workers carry these forward so the model never loses tool results between
   * rounds and never has to re-read the same files or repeat the same lookups.
   */
  readonly responseMessages?: readonly ModelMessage[] | undefined;
}

export interface StreamChatHandle {
  readonly provider: string;
  readonly model: string;
  readonly textStream: AsyncIterable<string>;
  finalize(): Promise<GenerateChatResponse>;
}

export interface EmbedRequest {
  readonly plane: ServerPlane;
  readonly layer?: ModelLayer | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly value: string;
  readonly dimensions?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface EmbedResponse {
  readonly embedding: readonly number[];
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly costUsd: number;
  readonly latencyMs: number;
}

export interface TestProfileInput {
  readonly profileId?: string | undefined;
  readonly provider?: ProviderKind | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelId?: string | undefined;
  readonly credentialHandle?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly reasoningParamMap?: string | undefined;
}

export interface ModelConfigErrorState {
  readonly code: 'ERR_MODEL_CONFIG_CORRUPT';
  readonly message: string;
}

export interface UsageRowEntry {
  readonly runId?: string | undefined;
  readonly plane: ServerPlane;
  readonly layer: ModelLayer;
  readonly usageScope?: UsageScope | undefined;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  readonly cacheStatus: CacheStatus;
  readonly cacheBreakReason?: string | null | undefined;
  readonly reasoningEffort?: string | null | undefined;
  readonly latencyMs: number;
  readonly costUsd: number;
}

export function isRunawayStreamBreaker(details: ReturnType<typeof classifyErrorDetails>): boolean {
  if (details.error.code === 'ERR_LLM_DEGENERATE_STREAM') return true;
  const phase = details.error.details?.['timeout_phase'];
  return phase === 'stream_max_duration' || phase === 'stream_max_bytes';
}

export function deriveUsageScope(
  req: { readonly plane: ServerPlane; readonly usageScope?: UsageScope | undefined },
  layer: ModelLayer,
): UsageScope {
  if (req.usageScope) return req.usageScope;
  switch (req.plane) {
    case 'steward':
      return 'steward';
    case 'capabilities':
      if (layer === 'verifier') return 'verifier';
      return layer === 'worker' ? 'worker' : 'unknown';
    case 'interaction':
      return layer === 'main' ? 'main_turn' : 'sidecar';
    case 'orchestrator':
      return layer === 'worker' ? 'worker' : 'sidecar';
  }
}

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
