import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  LoadAPIKeyError,
  wrapLanguageModel,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelMiddleware,
  type ModelMessage,
  type JSONValue,
} from 'ai';
import {
  BUNDLED_CATALOG,
  compileProviderRequestOptions,
  estimateCatalogCostUsd,
  findProviderTemplate,
  resolveModelMeta,
  type ExplicitReasoningLevel,
} from '@ailora/model-option-map';
import { AiloraError, type AiloraErrorCode } from '@ailora/protocol';
import { validateOutboundUrl, type SealedVault } from '../vault/index.js';

export type ModelTier = 'fast_cheap' | 'balanced' | 'deep' | 'embedding';
export type ProviderKind = 'openai' | 'anthropic' | 'google' | 'openai_compatible';
export type ApiProtocol =
  'openai_responses' | 'openai_chat' | 'anthropic_messages' | 'google_genai';
export type ModelKind = 'chat' | 'embedding' | 'image' | 'video';
export type ModelScenario = 'dialogue' | 'creation' | 'steward' | 'watch' | 'quick';
export type ReasoningEffort =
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

export type ModelErrorClass =
  | 'auth'
  | 'billing'
  | 'quota'
  | 'rate_limit'
  | 'overloaded'
  | 'timeout'
  | 'context_overflow'
  | 'invalid_request'
  | 'network'
  | 'unknown';

export interface ClassifiedModelError {
  readonly error: AiloraError;
  readonly errorClass: ModelErrorClass;
  readonly cooldownMs: number;
  readonly retryAfterMs?: number | undefined;
  readonly rejectedFieldHint?: 'reasoning_effort' | 'prompt_cache_key' | undefined;
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined;
  const raw =
    headers['retry-after'] ??
    headers['Retry-After'] ??
    headers['x-ratelimit-reset-after'] ??
    headers['x-ratelimit-reset'];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(60_000, dateMs - Date.now()));
  }
  return undefined;
}

export interface ModelCapabilities {
  readonly vision?: boolean | undefined;
  readonly pdf?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly video?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly imageGen?: boolean | undefined;
  readonly videoGen?: boolean | undefined;
  readonly promptCaching?: boolean | undefined;
  readonly structuredOutput?: boolean | undefined;
  readonly nativeWebSearch?: boolean | undefined;
  readonly midConversationSystem?: boolean | undefined;
}

export interface ModelRouteCandidate {
  readonly provider: ProviderKind;
  readonly templateId?: string | undefined;
  readonly modelId: string;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelKind?: ModelKind | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly reasoningParamMap?: string | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M?: number | undefined;
  readonly cacheWriteCostPer1M?: number | undefined;
}

export interface InferredModelMeta {
  readonly protocol: ApiProtocol;
  readonly modelKind: ModelKind;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly reasoningLevels: readonly ExplicitReasoningLevel[];
  readonly reasoningParamMap?: string | undefined;
  readonly capabilities: Required<ModelCapabilities>;
}

export function resolveApiProtocol(
  provider: ProviderKind,
  explicit?: ApiProtocol | undefined,
): ApiProtocol {
  if (explicit) return explicit;
  switch (provider) {
    case 'openai':
      return 'openai_responses';
    case 'anthropic':
      return 'anthropic_messages';
    case 'google':
      return 'google_genai';
    case 'openai_compatible':
      return 'openai_chat';
  }
}

export function inferModelCapabilities(
  route: Pick<
    ModelRouteCandidate,
    | 'provider'
    | 'templateId'
    | 'baseUrl'
    | 'modelId'
    | 'apiProtocol'
    | 'modelKind'
    | 'contextWindow'
    | 'maxOutputTokens'
    | 'capabilities'
    | 'reasoningLevels'
    | 'reasoningParamMap'
  >,
): InferredModelMeta {
  const resolved = resolveModelMeta({
    provider: route.provider,
    templateId: route.templateId,
    baseUrl: route.baseUrl,
    apiProtocol: route.apiProtocol,
    modelId: route.modelId,
    modelKind: route.modelKind,
    contextWindow: route.contextWindow,
    maxOutputTokens: route.maxOutputTokens,
    capabilities: route.capabilities,
    reasoningLevels: route.reasoningLevels,
    catalog: BUNDLED_CATALOG,
  });

  return {
    protocol: resolved.protocol,
    modelKind: resolved.modelKind,
    contextWindow: resolved.contextWindow,
    maxOutputTokens: resolved.maxOutputTokens,
    reasoningLevels: resolved.reasoningLevels,
    ...(route.reasoningParamMap !== undefined
      ? { reasoningParamMap: route.reasoningParamMap }
      : resolved.reasoningParamMap !== undefined
        ? { reasoningParamMap: resolved.reasoningParamMap }
        : {}),
    capabilities: {
      vision: resolved.capabilities.vision,
      pdf: resolved.capabilities.pdf,
      audio: resolved.capabilities.audio,
      video: resolved.capabilities.video,
      tools: resolved.capabilities.tools,
      reasoning: resolved.capabilities.reasoning,
      imageGen: resolved.capabilities.imageGen,
      videoGen: resolved.capabilities.videoGen,
      promptCaching: resolved.capabilities.promptCaching,
      structuredOutput: resolved.capabilities.structuredOutput,
      nativeWebSearch: resolved.capabilities.nativeWebSearch,
      midConversationSystem: resolved.capabilities.midConversationSystem,
    },
  };
}

export function getBundledCatalogView() {
  return {
    version: BUNDLED_CATALOG.version,
    revision: BUNDLED_CATALOG.revision,
    templates: BUNDLED_CATALOG.templates.map((t) => ({
      ...t,
      displayName: t.name,
      provider: t.providerKind,
      baseUrl: t.defaultBaseUrl,
      defaultModels: t.suggestedModels,
    })),
    models: BUNDLED_CATALOG.models,
    cascadingRules: BUNDLED_CATALOG.cascadingRules ?? [],
    findTemplate: findProviderTemplate,
  };
}

export function buildProviderOptionsForRoute(
  route: Pick<
    ModelRouteCandidate,
    | 'provider'
    | 'templateId'
    | 'baseUrl'
    | 'modelId'
    | 'apiProtocol'
    | 'modelKind'
    | 'reasoningEffort'
    | 'reasoningLevels'
    | 'reasoningParamMap'
    | 'capabilities'
  >,
  options: {
    readonly cacheKey?: string | undefined;
    readonly stripFields?: ReadonlySet<string> | undefined;
  } = {},
): Record<string, Record<string, JSONValue>> | undefined {
  const stripReasoning =
    options.stripFields?.has('reasoning_effort') || options.stripFields?.has('reasoningEffort');
  const stripCacheKey =
    options.stripFields?.has('prompt_cache_key') || options.stripFields?.has('promptCacheKey');

  const compiled = compileProviderRequestOptions({
    provider: route.provider,
    templateId: route.templateId,
    baseUrl: route.baseUrl,
    apiProtocol: route.apiProtocol,
    modelId: route.modelId,
    modelKind: route.modelKind,
    capabilities: route.capabilities,
    reasoningLevels: route.reasoningLevels,
    reasoningEffort: stripReasoning ? 'default' : (route.reasoningEffort ?? 'default'),
    ...(route.reasoningParamMap !== undefined
      ? { reasoningParamMap: route.reasoningParamMap }
      : {}),
    cacheKey: stripCacheKey ? undefined : options.cacheKey,
    catalog: BUNDLED_CATALOG,
  });

  if (!compiled) return undefined;

  const out: Record<string, Record<string, JSONValue>> = {};
  for (const [ns, section] of Object.entries(compiled)) {
    const cleaned: Record<string, JSONValue> = {};
    for (const [k, v] of Object.entries(section)) {
      if (ns === 'ailoraCompatible' && k === 'promptCacheKey') {
        // OpenAI-compatible wire prompt_cache_key is injected cleanly via transformRequestBody
        continue;
      }
      if (
        ns === 'ailoraCompatible' &&
        k === 'reasoningEffort' &&
        (v === 'off' || v === 'disabled' || v === 'none')
      ) {
        cleaned[k] = 'none';
        continue;
      }
      cleaned[k] = v as JSONValue;
    }
    if (Object.keys(cleaned).length > 0) {
      out[ns] = cleaned;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export type TierCatalog = Partial<Record<ModelTier, readonly ModelRouteCandidate[] | undefined>>;

export interface TokenCostInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly timestamp?: string | undefined;
}

export function estimateCostUsd(route: ModelRouteCandidate, usage: TokenCostInput): number {
  const hasConfiguredPrice =
    route.inputCostPer1M > 0 || route.outputCostPer1M > 0 || (route.cacheReadCostPer1M ?? 0) > 0;
  if (!hasConfiguredPrice) {
    const fallback = estimateCatalogCostUsd({
      provider: route.provider,
      model: route.modelId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      ...(usage.timestamp ? { timestamp: usage.timestamp } : {}),
      ...(route.templateId ? { templateId: route.templateId } : {}),
      ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
    });
    if (fallback.status === 'priced') {
      return fallback.costUsd;
    }
  }
  const nonCachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
  const cacheRate = route.cacheReadCostPer1M ?? route.inputCostPer1M * 0.25;
  const cost =
    (nonCachedInput / 1_000_000) * route.inputCostPer1M +
    (usage.cacheReadTokens / 1_000_000) * cacheRate +
    (usage.outputTokens / 1_000_000) * route.outputCostPer1M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/**
 * Classifies SDK and transport failures into a 10-class error taxonomy (`auth`, `billing`,
 * `quota`, `rate_limit`, `overloaded`, `timeout`, `context_overflow`, `invalid_request`,
 * `network`, `unknown`) with cooldown guidance and rejected-field hints.
 */
const BILLING_ERROR_RE =
  /insufficient[_\s]?(?:balance|funds|credits?)|billing|payment|out of credits?|credit balance|余额不足|账户余额|余额用尽|欠费|请充值/i;

export function classifyErrorDetails(error: unknown, traceId?: string): ClassifiedModelError {
  if (error instanceof AiloraError) {
    const errorClass: ModelErrorClass =
      error.code === 'ERR_LLM_AUTH'
        ? 'auth'
        : error.code === 'ERR_LLM_RATE_LIMIT'
          ? 'rate_limit'
          : error.code === 'ERR_LLM_TIMEOUT'
            ? 'timeout'
            : 'invalid_request';
    return { error, errorClass, cooldownMs: errorClass === 'rate_limit' ? 30_000 : 0 };
  }

  if (LoadAPIKeyError.isInstance(error)) {
    return {
      error: new AiloraError('ERR_LLM_AUTH', error.message, { traceId, cause: error }),
      errorClass: 'auth',
      cooldownMs: 300_000,
    };
  }

  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const combinedMessage = `${error.message} ${error.responseBody ?? ''}`;
    const msg = combinedMessage.toLowerCase();
    if (
      status === 400 &&
      /(?:max_tokens|maxoutputtokens)[\s\S]{0,120}(?:thinking|budget_tokens|reasoning[\s_-]?budget)|(?:thinking|budget_tokens|reasoning[\s_-]?budget)[\s\S]{0,120}(?:max_tokens|maxoutputtokens)/i.test(
        combinedMessage,
      )
    ) {
      return {
        error: new AiloraError('ERR_LLM_OUTPUT_BUDGET', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'invalid_request',
        cooldownMs: 0,
      };
    }
    const rejectedFieldHint =
      status === 400
        ? /prompt[_\s]?cache[_\s]?key/i.test(error.message)
          ? 'prompt_cache_key'
          : /reasoning[_\s]?effort|thinking/i.test(error.message)
            ? 'reasoning_effort'
            : undefined
        : undefined;

    if (status === 401 || status === 403) {
      return {
        error: new AiloraError('ERR_LLM_AUTH', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'auth',
        cooldownMs: 300_000,
      };
    }
    if (status === 402 || BILLING_ERROR_RE.test(combinedMessage)) {
      return {
        error: new AiloraError('ERR_LLM_AUTH', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'billing',
        cooldownMs: 600_000,
      };
    }
    const retryAfterMs = parseRetryAfterMs(error.responseHeaders);
    const explicitQuota = /quota|credit|insufficient[_\s]?quota|余额|欠费|充值/i.test(msg);
    if (status === 429 && !explicitQuota) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'rate_limit',
        cooldownMs: 30_000,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    const genericLimitReached = /limit reached/i.test(msg) && !/rate[\s_-]*limit/i.test(msg);
    if (explicitQuota || /quota|credit/i.test(msg) || genericLimitReached) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'quota',
        cooldownMs: 120_000,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (status === 429) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'rate_limit',
        cooldownMs: 30_000,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (status === 503 || status === 529 || /overloaded/i.test(msg)) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'overloaded',
        cooldownMs: 45_000,
      };
    }
    if (/context[_\s]?length|maximum context|too many tokens|prompt is too long/i.test(msg)) {
      return {
        error: new AiloraError('ERR_LLM_INVALID', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'context_overflow',
        cooldownMs: 0,
      };
    }
    if (status === 408 || status === 504 || (status !== undefined && status >= 500)) {
      return {
        error: new AiloraError('ERR_LLM_TIMEOUT', error.message, {
          traceId,
          httpStatus: status,
          cause: error,
        }),
        errorClass: 'timeout',
        cooldownMs: 15_000,
      };
    }
    const code: AiloraErrorCode = error.isRetryable ? 'ERR_LLM_RATE_LIMIT' : 'ERR_LLM_INVALID';
    return {
      error: new AiloraError(code, error.message, { traceId, httpStatus: status, cause: error }),
      errorClass: status === 400 ? 'invalid_request' : error.isRetryable ? 'rate_limit' : 'unknown',
      cooldownMs: error.isRetryable ? 15_000 : 0,
      ...(rejectedFieldHint ? { rejectedFieldHint } : {}),
    };
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return {
        error: new AiloraError('ERR_LLM_TIMEOUT', error.message, { traceId, cause: error }),
        errorClass: 'timeout',
        cooldownMs: 10_000,
      };
    }
    if (BILLING_ERROR_RE.test(error.message)) {
      return {
        error: new AiloraError('ERR_LLM_AUTH', error.message, { traceId, cause: error }),
        errorClass: 'billing',
        cooldownMs: 600_000,
      };
    }
    if (
      /invalid[_\s]?(?:api[_\s]?key|token)|unauthorized|forbidden|authentication/i.test(
        error.message,
      )
    ) {
      return {
        error: new AiloraError('ERR_LLM_AUTH', error.message, { traceId, cause: error }),
        errorClass: 'auth',
        cooldownMs: 300_000,
      };
    }
    if (
      /quota|credit/i.test(error.message) ||
      (/limit reached/i.test(error.message) && !/rate[\s_-]*limit/i.test(error.message))
    ) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, { traceId, cause: error }),
        errorClass: 'quota',
        cooldownMs: 120_000,
      };
    }
    if (/rate[\s_-]*limit|too many requests|throttl/i.test(error.message)) {
      return {
        error: new AiloraError('ERR_LLM_RATE_LIMIT', error.message, { traceId, cause: error }),
        errorClass: 'rate_limit',
        cooldownMs: 30_000,
      };
    }
    if (/econnrefused|enotfound|etimedout|fetch failed|network/i.test(error.message)) {
      return {
        error: new AiloraError('ERR_LLM_TIMEOUT', error.message, { traceId, cause: error }),
        errorClass: 'network',
        cooldownMs: 20_000,
      };
    }
  }

  return {
    error: new AiloraError(
      'ERR_LLM_TIMEOUT',
      error instanceof Error ? error.message : 'Model gateway request failed',
      { traceId, cause: error },
    ),
    errorClass: 'unknown',
    cooldownMs: 10_000,
  };
}

export function classifyModelError(error: unknown, traceId?: string): AiloraError {
  return classifyErrorDetails(error, traceId).error;
}

async function assertCandidateEndpointSafe(
  route: ModelRouteCandidate,
  allowPrivateEgressHosts: readonly string[],
): Promise<void> {
  if (!route.baseUrl) return;
  const host = new URL(route.baseUrl).hostname.toLowerCase();
  const allowedHosts = route.allowPrivateHost
    ? [...allowPrivateEgressHosts, host]
    : allowPrivateEgressHosts;
  await validateOutboundUrl(route.baseUrl, { allowPrivateHosts: allowedHosts });
}

export interface CreateLanguageModelRuntimeOptions {
  readonly promptCacheKey?: string | undefined;
  readonly stripBodyFields?: ReadonlySet<string> | undefined;
}

const RAW_TOOL_INPUT_METADATA_KEY = 'ailoraRawToolInput';

interface RawToolCallPartLike {
  type?: unknown;
  input?: unknown;
  providerOptions?: unknown;
  providerMetadata?: unknown;
}

function readRawToolInputMarker(providerOptions: unknown): string | undefined {
  if (!providerOptions || typeof providerOptions !== 'object') return undefined;
  const marker = (providerOptions as Record<string, unknown>)[RAW_TOOL_INPUT_METADATA_KEY];
  if (!marker || typeof marker !== 'object') return undefined;
  const raw = (marker as Record<string, unknown>)['raw'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function isJsonText(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function attachRawToolInputMarker<T extends object>(part: T): T {
  const record = part as RawToolCallPartLike;
  if (
    record.type !== 'tool-call' ||
    typeof record.input !== 'string' ||
    record.input.length === 0
  ) {
    return part;
  }
  const existing =
    record.providerMetadata && typeof record.providerMetadata === 'object'
      ? (record.providerMetadata as Record<string, unknown>)
      : {};
  return {
    ...part,
    providerMetadata: {
      ...existing,
      [RAW_TOOL_INPUT_METADATA_KEY]: { raw: record.input },
    },
  } as T;
}

// Oversized payloads (>12KB serialized, e.g. full HTML app writes) are compacted. Normal small
// source/document writes (~9KB verified in tests) stay byte-identical; two ~14KB app writes in a
// short 4-step run otherwise leave an uncached assistant tail large enough to breach the 97%
// warm prompt-cache floor. The placeholder keeps the persisted tool result authoritative.
const OVERSIZED_HISTORICAL_TOOL_INPUT_CHARS = 12_000;
const COMPACTED_HISTORICAL_TOOL_FIELD_CHARS = 1_200;
// `update_plan` results already echo the canonical persisted plan (id/seq/title/status) on every
// prompt. Replaying the full model-authored steps (including long criteria fields) in the
// assistant tool call duplicates that payload on each step/resume, inflating the uncached tail.
// Keeping only id/title-placeholder/status is schema-compatible, deterministic across replays
// (so the KV-cache prefix stays byte-identical), and leaves the tool result authoritative.
const COMPACTABLE_PLAN_TOOL_NAMES = new Set(['update_plan']);
const PLAN_TOOL_INPUT_COMPACTION_MIN_CHARS = 320;

function compactHistoricalToolInputValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length <= COMPACTED_HISTORICAL_TOOL_FIELD_CHARS) return value;
    return `[omitted ${value.length} chars from prior tool-call history to keep the prompt cache small. If this call's tool result succeeded, its persisted result is authoritative — do NOT read files back to verify or redo the call. If the call failed, follow its error and repair normally.]`;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => compactHistoricalToolInputValue(entry));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = compactHistoricalToolInputValue(entry);
    }
    return out;
  }
  return value;
}

function parseHistoricalPlanToolInput(
  rawMarker: string | undefined,
  input: unknown,
): Record<string, unknown> | null {
  const candidates: unknown[] = [rawMarker, input];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      if (!isJsonText(candidate)) continue;
      try {
        const parsed = JSON.parse(candidate) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
    } else if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return null;
}

function compactHistoricalPlanToolInput(
  rawMarker: string | undefined,
  input: unknown,
): unknown | null {
  const record = parseHistoricalPlanToolInput(rawMarker, input);
  if (!record) return null;
  const steps = record['steps'];
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let serializedLength = 0;
  try {
    serializedLength = Buffer.byteLength(JSON.stringify(record), 'utf8');
  } catch {
    return null;
  }
  if (serializedLength <= PLAN_TOOL_INPUT_COMPACTION_MIN_CHARS) return null;
  const compactSteps = steps.map((step, index) => {
    const fallback = `s${index + 1}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      return { id: fallback, title: fallback };
    }
    const entry = step as Record<string, unknown>;
    const rawId =
      typeof entry['id'] === 'string' && entry['id'].trim()
        ? entry['id'].trim().slice(0, 40)
        : fallback;
    const rawStatus = typeof entry['status'] === 'string' ? entry['status'] : '';
    const status = rawStatus === 'in_progress' ? 'running' : rawStatus;
    return { id: rawId, title: rawId, ...(status ? { status } : {}) };
  });
  const compacted = { steps: compactSteps };
  try {
    if (Buffer.byteLength(JSON.stringify(compacted), 'utf8') >= serializedLength) return null;
  } catch {
    return null;
  }
  return compacted;
}

function withoutRawToolInputMarker(
  providerOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!providerOptions || typeof providerOptions !== 'object') return undefined;
  const rest = { ...providerOptions };
  delete rest[RAW_TOOL_INPUT_METADATA_KEY];
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Keeps historical OpenAI-compatible tool-call prompts cache-friendly across multi-step
 * runs and checkpoint resumes. Oversized tool payloads (>12KB serialized, for example a full
 * HTML app write) are replaced by a compact deterministic placeholder; normal small
 * source/document writes stay byte-identical so the model never feels nudged to re-read a file
 * it just wrote. Redundant `update_plan` arguments are reduced to the canonical step ids and
 * statuses already echoed by the persisted tool result, without changing the prefix bytes
 * across steps or resumed calls. Historical assistant reasoning is dropped separately by
 * `wrapOpenAICompatibleRawToolInput`. Persisted conversation records stay untouched.
 */
export function compactPromptCacheToolInputHistory(messages: ModelMessage[]): ModelMessage[] {
  let changed = false;
  const nextMessages = messages.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    let contentChanged = false;
    const nextContent: typeof message.content = [];
    for (const part of message.content) {
      if (!part || typeof part !== 'object') {
        nextContent.push(part);
        continue;
      }
      if (part.type !== 'tool-call') {
        nextContent.push(part);
        continue;
      }
      const record = part as unknown as {
        readonly toolName?: unknown;
        readonly providerOptions?: Record<string, unknown> | undefined;
        readonly input?: unknown;
      };
      const rawMarker = readRawToolInputMarker(record.providerOptions);
      if (typeof record.toolName === 'string' && COMPACTABLE_PLAN_TOOL_NAMES.has(record.toolName)) {
        const compactedPlan = compactHistoricalPlanToolInput(rawMarker, record.input);
        if (compactedPlan !== null) {
          contentChanged = true;
          const nextProviderOptions = withoutRawToolInputMarker(record.providerOptions);
          const nextPart = { ...(part as unknown as Record<string, unknown>) };
          delete nextPart['providerOptions'];
          nextContent.push({
            ...nextPart,
            input: compactedPlan,
            ...(nextProviderOptions ? { providerOptions: nextProviderOptions } : {}),
          } as (typeof message.content)[number]);
          continue;
        }
      }
      let serializedLength = 0;
      try {
        serializedLength = Buffer.byteLength(JSON.stringify(record.input ?? {}), 'utf8');
      } catch {
        serializedLength = 0;
      }
      if (
        (rawMarker?.length ?? 0) <= OVERSIZED_HISTORICAL_TOOL_INPUT_CHARS &&
        serializedLength <= OVERSIZED_HISTORICAL_TOOL_INPUT_CHARS
      ) {
        nextContent.push(part);
        continue;
      }
      contentChanged = true;
      const nextProviderOptions = withoutRawToolInputMarker(record.providerOptions);
      const nextPart = { ...(part as unknown as Record<string, unknown>) };
      delete nextPart['providerOptions'];
      nextContent.push({
        ...nextPart,
        input: compactHistoricalToolInputValue(record.input),
        ...(nextProviderOptions ? { providerOptions: nextProviderOptions } : {}),
      } as (typeof message.content)[number]);
    }
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content: nextContent } as ModelMessage;
  });
  return changed ? nextMessages : messages;
}

/**
 * OpenAI-compatible prompt cache middleware.
 *
 * 1. Preserve byte-identical assistant tool-call arguments across provider steps/rounds. The AI
 *    SDK parses streamed `function.arguments` into an object for tool execution and reserializes
 *    that object for the next provider request. Even semantically identical JSON can differ in
 *    whitespace/escaping from what the model emitted, which breaks the provider KV-cache prefix
 *    and turns the whole tool call payload into a cache miss. OpenAI-compatible chat accepts the
 *    raw JSON string as tool-call input, so we stash the emitted string in provider metadata and
 *    restore it on the next request.
 * 2. Drop historical assistant `reasoning` parts before provider replay on the third-party
 *    OpenAI-compatible chat path (`openai_compatible` + `openai_chat`, e.g. DeepSeek). For that
 *    path prior CoT is optional in later tool-call requests, and replaying long reasoning makes
 *    the next prompt's biggest segment depend on provider-side generation caching, which can
 *    partially miss. Tool calls/results alone keep the uncached suffix tiny and prefix-cache
 *    reuse stable. Native `openai` chat, `openai_responses`, Anthropic, and Google routes do not
 *    pass through this middleware and keep their own reasoning/signature/item semantics.
 */
export function wrapOpenAICompatibleRawToolInput(
  model: Exclude<LanguageModel, string>,
): LanguageModel {
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      const prompt = (params as unknown as { prompt?: unknown }).prompt;
      if (!Array.isArray(prompt)) return params;
      let changed = false;
      const nextPrompt = prompt.map((message) => {
        if (!message || typeof message !== 'object') return message;
        const record = message as {
          role?: unknown;
          content?: unknown;
          providerOptions?: Record<string, unknown>;
        };
        if (record.role !== 'assistant' || !Array.isArray(record.content)) return message;
        let contentChanged = false;
        let removedReasoning = false;
        const nextContent: unknown[] = [];
        for (const part of record.content) {
          if (!part || typeof part !== 'object') {
            nextContent.push(part);
            continue;
          }
          const partType = (part as { type?: unknown }).type;
          if (partType === 'reasoning') {
            contentChanged = true;
            removedReasoning = true;
            continue;
          }
          const toolPart = part as RawToolCallPartLike;
          if (toolPart.type !== 'tool-call') {
            nextContent.push(part);
            continue;
          }
          const raw = readRawToolInputMarker(toolPart.providerOptions);
          if (!raw || !isJsonText(raw) || toolPart.input === raw) {
            nextContent.push(part);
            continue;
          }
          contentChanged = true;
          nextContent.push({ ...toolPart, input: raw });
        }
        if (!contentChanged || nextContent.length === 0) return message;
        changed = true;
        const nextMessage: Record<string, unknown> = { ...record, content: nextContent };
        // DeepSeek-style thinking relays re-inject cached chain-of-thought when a historical
        // assistant tool-call message omits `reasoning_content`, inflating the next prompt by
        // the whole CoT and breaking the prefix cache as soon as a new user turn drops it.
        // Send an explicit empty placeholder so the dropped CoT stays dropped across tool-loop
        // steps and checkpoint resumes (both requests keep the same cached prefix).
        if (
          removedReasoning &&
          nextContent.some(
            (part) =>
              Boolean(part) &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'tool-call',
          )
        ) {
          const existing = record.providerOptions;
          const existingCompatible =
            existing &&
            typeof existing['openaiCompatible'] === 'object' &&
            existing['openaiCompatible']
              ? (existing['openaiCompatible'] as Record<string, unknown>)
              : {};
          nextMessage['providerOptions'] = {
            ...(existing ?? {}),
            openaiCompatible: {
              ...existingCompatible,
              reasoning_content: '',
            },
          };
        }
        return nextMessage;
      });
      return changed ? ({ ...params, prompt: nextPrompt } as typeof params) : params;
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) => attachRawToolInputMarker(part)),
      };
    },
    wrapStream: async ({ doStream }) => {
      const result = await doStream();
      const stream = result.stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            controller.enqueue(attachRawToolInputMarker(chunk as object));
          },
        }),
      );
      return { ...result, stream };
    },
  };
  return wrapLanguageModel({ model, middleware });
}

export async function createLanguageModelWithSecret(
  route: ModelRouteCandidate,
  apiKey: string,
  allowPrivateEgressHosts: readonly string[] = [],
  runtimeOptions: CreateLanguageModelRuntimeOptions = {},
): Promise<LanguageModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);

  switch (protocol) {
    case 'openai_responses': {
      const provider = createOpenAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider.responses(route.modelId);
    }
    case 'openai_chat': {
      if (route.provider === 'openai') {
        const provider = createOpenAI({
          apiKey,
          ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
        });
        return provider.chat(route.modelId);
      }
      if (!route.baseUrl) {
        throw new AiloraError(
          'ERR_LLM_INVALID',
          `openai_compatible route "${route.modelId}" requires baseUrl`,
        );
      }
      const strip = runtimeOptions.stripBodyFields;
      const cacheKey = runtimeOptions.promptCacheKey;
      const provider = createOpenAICompatible({
        name: 'ailoraCompatible',
        baseURL: route.baseUrl,
        apiKey,
        ...(cacheKey || (strip && strip.size > 0)
          ? {
              transformRequestBody: (args: Record<string, unknown>) => {
                const next: Record<string, unknown> = { ...args };
                if (cacheKey && !strip?.has('prompt_cache_key')) {
                  next['prompt_cache_key'] = cacheKey;
                }
                if (strip) {
                  for (const field of strip) {
                    delete next[field];
                  }
                }
                return next;
              },
            }
          : {}),
      });
      return wrapOpenAICompatibleRawToolInput(provider(route.modelId));
    }
    case 'anthropic_messages': {
      const provider = createAnthropic({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider(route.modelId);
    }
    case 'google_genai': {
      const provider = createGoogleGenerativeAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider(route.modelId);
    }
  }
}

export async function createLanguageModelForRoute(
  route: ModelRouteCandidate,
  vault: SealedVault,
  allowPrivateEgressHosts: readonly string[] = [],
  runtimeOptions: CreateLanguageModelRuntimeOptions = {},
): Promise<LanguageModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const apiKey = vault.getSecret(route.credentialHandle);
  return createLanguageModelWithSecret(route, apiKey, allowPrivateEgressHosts, runtimeOptions);
}

export async function createEmbeddingModelForRoute(
  route: ModelRouteCandidate,
  vault: SealedVault,
  allowPrivateEgressHosts: readonly string[] = [],
): Promise<EmbeddingModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const apiKey = vault.getSecret(route.credentialHandle);

  switch (route.provider) {
    case 'openai': {
      const provider = createOpenAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider.embedding(route.modelId);
    }
    case 'google': {
      const provider = createGoogleGenerativeAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider.embedding(route.modelId);
    }
    case 'openai_compatible': {
      if (!route.baseUrl) {
        throw new AiloraError(
          'ERR_LLM_INVALID',
          `openai_compatible embedding route "${route.modelId}" requires baseUrl`,
        );
      }
      const provider = createOpenAICompatible({
        name: 'ailoraCompatible',
        baseURL: route.baseUrl,
        apiKey,
      });
      return provider.embeddingModel(route.modelId);
    }
    case 'anthropic':
      throw new AiloraError('ERR_LLM_INVALID', 'Anthropic provider does not support embeddings');
  }
}
