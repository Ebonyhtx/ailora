import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { deflateRawSync } from 'node:zlib';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  LoadAPIKeyError,
  type EmbeddingModel,
  type LanguageModel,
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
import {
  RAW_TOOL_INPUT_METADATA_KEY,
  isJsonText,
  readRawToolInputMarker,
  withoutRawToolInputMarker,
  wrapOpenAICompatibleRawToolInput,
  wrapProviderReasoningReplay,
  isReasoningReplayRejectedMessage,
  isUnsupportedReasoningFieldMessage,
} from './reasoning-replay.js';

export {
  RAW_TOOL_INPUT_METADATA_KEY,
  wrapOpenAICompatibleRawToolInput,
  wrapProviderReasoningReplay,
};
import { fetchWithSsrfGuard, validateOutboundUrl, type SealedVault } from '../vault/index.js';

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
  readonly rejectedFieldHint?:
    | 'reasoning_effort'
    | 'reasoning_content'
    | 'prompt_cache_key'
    | 'stream_options'
    | 'cache_control'
    | 'tool_choice'
    | undefined;
  readonly reasoningReplayRejected?: boolean | undefined;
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
  readonly responseHeaderTimeoutMs?: number | undefined;
  readonly streamIdleTimeoutMs?: number | undefined;
  readonly streamChunkIdleTimeoutMs?: number | undefined;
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
    readonly preserveExplicitReasoning?: boolean | undefined;
  } = {},
): Record<string, Record<string, JSONValue>> | undefined {
  const stripReasoning =
    options.preserveExplicitReasoning !== true &&
    (options.stripFields?.has('reasoning_effort') || options.stripFields?.has('reasoningEffort'));
  const stripCacheKey =
    options.stripFields?.has('prompt_cache_key') || options.stripFields?.has('promptCacheKey');
  const stripCacheControl =
    options.stripFields?.has('cache_control') || options.stripFields?.has('cacheControl');

  const compiled = compileProviderRequestOptions({
    provider: route.provider,
    templateId: route.templateId,
    baseUrl: route.baseUrl,
    apiProtocol: route.apiProtocol,
    modelId: route.modelId,
    modelKind: route.modelKind,
    capabilities: stripCacheControl
      ? { ...(route.capabilities ?? {}), promptCaching: false }
      : route.capabilities,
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

export const UNPRICED_FALLBACK_INPUT_COST_PER_1M = 3;
export const UNPRICED_FALLBACK_OUTPUT_COST_PER_1M = 15;
export const UNPRICED_FALLBACK_CACHE_READ_COST_PER_1M = 0.75;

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
    if (fallback.status === 'free' || route.allowPrivateHost === true) {
      return 0;
    }
    // ADR-0089: unpriced non-local / relay models use conservative fallback rates so they
    // can never bypass hard USD run budgets (`max_cost_usd`).
    const nonCachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
    const conservativeCost =
      (nonCachedInput / 1_000_000) * UNPRICED_FALLBACK_INPUT_COST_PER_1M +
      (Math.max(0, usage.cacheReadTokens) / 1_000_000) * UNPRICED_FALLBACK_CACHE_READ_COST_PER_1M +
      (Math.max(0, usage.outputTokens) / 1_000_000) * UNPRICED_FALLBACK_OUTPUT_COST_PER_1M;
    return Math.round(conservativeCost * 1_000_000) / 1_000_000;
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

function isThinkingToolChoiceConflictMessage(message: string): boolean {
  return (
    /thinking[\s\S]{0,160}tool[_\s]?choice|tool[_\s]?choice[\s\S]{0,160}thinking/i.test(message) &&
    /(?:may not|cannot|can't|not (?:be )?(?:enabled|supported|allowed|compatible)|incompatible|conflict|forces? tool|forced tool|invalid|disallowed|forbidden|unsupported)/i.test(
      message,
    )
  );
}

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
    const reasoningReplayRejected =
      status === 400 && isReasoningReplayRejectedMessage(combinedMessage);
    const unsupportedFieldMessage = isUnsupportedReasoningFieldMessage(combinedMessage);
    const thinkingToolChoiceConflict =
      status === 400 &&
      !reasoningReplayRejected &&
      isThinkingToolChoiceConflictMessage(combinedMessage);
    const rejectedFieldHint =
      status === 400 && !reasoningReplayRejected
        ? thinkingToolChoiceConflict
          ? 'tool_choice'
          : /prompt[_\s]?cache[_\s]?key/i.test(combinedMessage)
            ? 'prompt_cache_key'
            : /stream[_\s]?options|include[_\s]?usage/i.test(combinedMessage)
              ? 'stream_options'
              : /cache[_\s]?control/i.test(combinedMessage)
                ? 'cache_control'
                : /reasoning[_\s]?content/i.test(combinedMessage) && unsupportedFieldMessage
                  ? 'reasoning_content'
                  : /reasoning[_\s]?effort|thinking/i.test(combinedMessage) &&
                      unsupportedFieldMessage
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
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (/context[_\s]?length|maximum context|too many tokens|prompt is too long/i.test(msg)) {
      return {
        error: new AiloraError('ERR_LLM_INVALID', error.message, {
          traceId,
          httpStatus: status,
          details: { reason: 'context_overflow' },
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
      error: new AiloraError(code, error.message, {
        traceId,
        httpStatus: status,
        ...(thinkingToolChoiceConflict
          ? { details: { reason: 'thinking_tool_choice_conflict' } }
          : {}),
        cause: error,
      }),
      errorClass: status === 400 ? 'invalid_request' : error.isRetryable ? 'rate_limit' : 'unknown',
      cooldownMs: error.isRetryable ? 15_000 : 0,
      ...(rejectedFieldHint ? { rejectedFieldHint } : {}),
      ...(reasoningReplayRejected ? { reasoningReplayRejected: true } : {}),
    };
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      const stageDetails =
        'stageDetails' in error &&
        error.stageDetails &&
        typeof error.stageDetails === 'object' &&
        !Array.isArray(error.stageDetails)
          ? (error.stageDetails as Record<string, unknown>)
          : undefined;
      return {
        error: new AiloraError('ERR_LLM_TIMEOUT', error.message, {
          traceId,
          cause: error,
          ...(stageDetails ? { details: { ...stageDetails } } : {}),
        }),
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

function normalizeEndpointHost(rawHostname: string): string {
  return rawHostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
}

function isLinkLocalOrUnspecifiedIp(host: string): boolean {
  const clean = normalizeEndpointHost(host);
  if (clean === '0.0.0.0' || clean === '::' || clean === 'metadata.google.internal') return true;
  if (clean.startsWith('169.254.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(clean)) return true;
  // WHATWG URL normalizes IPv4-mapped IPv6 literals to hex (e.g. ::ffff:169.254.x.x -> ::ffff:a9fe:xxxx).
  if (
    clean.startsWith('::ffff:169.254.') ||
    clean.startsWith('::ffff:a9fe:') ||
    clean === '::ffff:0.0.0.0' ||
    clean === '::ffff:0:0'
  ) {
    return true;
  }
  return false;
}

function isLoopbackIp(host: string): boolean {
  const clean = normalizeEndpointHost(host);
  return (
    clean === '127.0.0.1' ||
    /^127\.\d+\.\d+\.\d+$/.test(clean) ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === '::ffff:7f00:1'
  );
}

function isLocalLanIpLiteral(host: string): boolean {
  const clean = normalizeEndpointHost(host);
  if (/^10\.\d+\.\d+\.\d+$/.test(clean)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(clean)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(clean)) return true;
  return false;
}

/**
 * Shared hardened endpoint safety check for all model/embedding/image routes.
 * - Normalizes IPv6 brackets cleanly (`[::1]` -> `::1`).
 * - Blocks link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`, `::ffff:a9fe:*`, `0.0.0.0`)
 *   and internal Docker service hostnames (`sandbox-broker`, `ailora-browser`, `172.16-31.*`)
 *   unless explicitly listed in server-side `allowPrivateEgressHosts`.
 * - When `allowPrivateHost: true` and host is `localhost`, resolves DNS and verifies every
 *   returned IP is strictly loopback before allowing.
 */
export async function assertCandidateEndpointSafe(
  route: { readonly baseUrl?: string | undefined; readonly allowPrivateHost?: boolean | undefined },
  allowPrivateEgressHosts: readonly string[],
  options?: { readonly skipValidateOutbound?: boolean | undefined },
): Promise<readonly string[]> {
  if (!route.baseUrl) return allowPrivateEgressHosts;
  let parsed: URL;
  try {
    parsed = new URL(route.baseUrl);
  } catch (cause) {
    throw new AiloraError('ERR_VALIDATION', `Malformed endpoint URL "${route.baseUrl}"`, {
      cause,
    });
  }
  const host = normalizeEndpointHost(parsed.hostname);
  const explicitSet = new Set(allowPrivateEgressHosts.map((h) => normalizeEndpointHost(h)));

  if (isLinkLocalOrUnspecifiedIp(host) && !explicitSet.has(host)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `Blocked link-local or metadata endpoint host "${host}"`,
    );
  }

  let effectiveAllowPrivate: readonly string[] = [...explicitSet];
  if (route.allowPrivateHost === true && !explicitSet.has(host)) {
    if (isIP(host) !== 0 && (isLoopbackIp(host) || isLocalLanIpLiteral(host))) {
      effectiveAllowPrivate = [...explicitSet, host];
    } else if (host === 'localhost') {
      const records = await lookup('localhost', { all: true, verbatim: true });
      if (records.length === 0 || records.some((r) => !isLoopbackIp(r.address))) {
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          'Hostname "localhost" resolved to a non-loopback address',
        );
      }
      effectiveAllowPrivate = [...explicitSet, 'localhost'];
    }
  }

  if (!options?.skipValidateOutbound) {
    await validateOutboundUrl(route.baseUrl, { allowPrivateHosts: effectiveAllowPrivate });
  }
  return effectiveAllowPrivate;
}

/**
 * Wraps LLM/embedding/image provider fetch calls with real SSRF pinning and `redirect: 'manual'`
 * (rejecting 3xx redirects so an attacker model endpoint cannot 302 into internal services or
 * cloud metadata). Preserves `vi.spyOn(globalThis, 'fetch')` in unit tests while still enforcing
 * SSRF validation and 3xx rejection on both paths.
 */
export function createSsrfGuardedProviderFetch(
  route: { readonly baseUrl?: string | undefined; readonly allowPrivateHost?: boolean | undefined },
  allowPrivateEgressHosts: readonly string[],
): typeof globalThis.fetch {
  return async (input, init) => {
    const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const effectiveAllowPrivate = await assertCandidateEndpointSafe(
      { baseUrl: rawUrl, allowPrivateHost: route.allowPrivateHost },
      allowPrivateEgressHosts,
      { skipValidateOutbound: true },
    );
    const mergedInit: RequestInit = isRequestObj
      ? {
          method: init?.method ?? input.method,
          headers: init?.headers ?? input.headers,
          ...(init?.body !== undefined
            ? { body: init.body }
            : input.body !== null
              ? { body: await input.clone().arrayBuffer() }
              : {}),
          ...(init?.signal !== undefined
            ? { signal: init.signal }
            : input.signal
              ? { signal: input.signal }
              : {}),
          redirect: 'manual',
        }
      : { ...(init ?? {}), redirect: 'manual' };
    const isMockedGlobalFetch =
      typeof globalThis.fetch === 'function' && 'mock' in (globalThis.fetch as object);
    const { response } = await fetchWithSsrfGuard(rawUrl, {
      allowPrivateHosts: effectiveAllowPrivate,
      maxRedirects: 0,
      init: mergedInit,
      ...(isMockedGlobalFetch
        ? {
            transport: (target, reqInit) =>
              globalThis.fetch(target.url.toString(), { ...reqInit, redirect: 'manual' }),
          }
        : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `Redirects are forbidden on model provider requests (HTTP ${response.status})`,
      );
    }
    return response;
  };
}

export type LlmTimeoutPhase =
  | 'headers'
  | 'stream_idle'
  | 'stream_max_duration'
  | 'stream_max_bytes'
  | 'degenerate_stream'
  | 'caller_abort';

export interface LlmFetchStageTelemetry {
  readonly requestStartedAt: string;
  readonly headersMs: number | null;
  readonly firstChunkMs: number | null;
  readonly streamMs: number | null;
  readonly totalMs: number;
  readonly timeoutPhase: LlmTimeoutPhase | null;
  readonly httpStatus: number | null;
  readonly ok: boolean;
}

export interface ResponseHeaderTimeoutFetchOptions {
  readonly streamIdleTimeoutMs?: number | undefined;
  readonly streamChunkIdleTimeoutMs?: number | undefined;
  readonly streamMaxDurationMs?: number | undefined;
  readonly streamMaxBytes?: number | undefined;
  readonly onTelemetry?: ((telemetry: LlmFetchStageTelemetry) => void) | undefined;
}

export interface CreateLanguageModelRuntimeOptions {
  readonly promptCacheKey?: string | undefined;
  readonly stripBodyFields?: ReadonlySet<string> | undefined;
  readonly responseHeaderTimeoutMs?: number | undefined;
  readonly streamIdleTimeoutMs?: number | undefined;
  readonly streamChunkIdleTimeoutMs?: number | undefined;
  readonly streamMaxDurationMs?: number | undefined;
  readonly streamMaxBytes?: number | undefined;
  readonly onFetchTelemetry?: ((telemetry: LlmFetchStageTelemetry) => void) | undefined;
}

export const DEFAULT_LLM_RESPONSE_HEADER_TIMEOUT_MS = 300_000;
export const DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS = 60_000;
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_LLM_STREAM_MAX_DURATION_MS = 1_200_000;
export const MAX_LLM_STREAM_MAX_DURATION_MS = 3_600_000;
export const DEFAULT_LLM_STREAM_MAX_BYTES = 64 * 1024 * 1024;
export const MIN_LLM_STREAM_MAX_BYTES = 64 * 1024;
export const MAX_LLM_STREAM_MAX_BYTES = 256 * 1024 * 1024;
export const MIN_LLM_RESPONSE_HEADER_TIMEOUT_MS = 1_000;
export const MAX_LLM_RESPONSE_HEADER_TIMEOUT_MS = 600_000;

function clampConfiguredLlmTimeoutMs(value: number): number {
  return Math.min(
    Math.max(Math.floor(value), MIN_LLM_RESPONSE_HEADER_TIMEOUT_MS),
    MAX_LLM_RESPONSE_HEADER_TIMEOUT_MS,
  );
}

export interface ResolveLlmTimeoutOptions {
  readonly routeTimeoutMs?: number | undefined;
  readonly defaultMs?: number | undefined;
}

export function resolveResponseHeaderTimeoutMs(
  override?: number,
  options?: ResolveLlmTimeoutOptions,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), MAX_LLM_RESPONSE_HEADER_TIMEOUT_MS);
  }
  if (
    options?.routeTimeoutMs !== undefined &&
    Number.isFinite(options.routeTimeoutMs) &&
    options.routeTimeoutMs > 0
  ) {
    return clampConfiguredLlmTimeoutMs(options.routeTimeoutMs);
  }
  const raw = process.env['AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampConfiguredLlmTimeoutMs(parsed);
    }
  }
  return options?.defaultMs ?? DEFAULT_LLM_RESPONSE_HEADER_TIMEOUT_MS;
}

export function resolveStreamIdleTimeoutMs(
  override?: number,
  options?: ResolveLlmTimeoutOptions,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), MAX_LLM_RESPONSE_HEADER_TIMEOUT_MS);
  }
  if (
    options?.routeTimeoutMs !== undefined &&
    Number.isFinite(options.routeTimeoutMs) &&
    options.routeTimeoutMs > 0
  ) {
    return clampConfiguredLlmTimeoutMs(options.routeTimeoutMs);
  }
  const raw = process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampConfiguredLlmTimeoutMs(parsed);
    }
  }
  return options?.defaultMs ?? DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS;
}

export function resolveStreamChunkIdleTimeoutMs(
  override?: number,
  options?: ResolveLlmTimeoutOptions,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), MAX_LLM_RESPONSE_HEADER_TIMEOUT_MS);
  }
  if (
    options?.routeTimeoutMs !== undefined &&
    Number.isFinite(options.routeTimeoutMs) &&
    options.routeTimeoutMs > 0
  ) {
    return clampConfiguredLlmTimeoutMs(options.routeTimeoutMs);
  }
  const rawChunk = process.env['AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS'];
  if (rawChunk !== undefined && rawChunk.trim() !== '') {
    const parsed = Number(rawChunk);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampConfiguredLlmTimeoutMs(parsed);
    }
  }
  const rawLegacy = process.env['AILORA_LLM_STREAM_IDLE_TIMEOUT_MS'];
  if (rawLegacy !== undefined && rawLegacy.trim() !== '') {
    const parsed = Number(rawLegacy);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampConfiguredLlmTimeoutMs(parsed);
    }
  }
  return options?.defaultMs ?? DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS;
}

export function resolveStreamMaxDurationMs(
  override?: number,
  options?: { readonly minDefaultMs?: number | undefined },
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.min(Math.max(1, Math.floor(override)), MAX_LLM_STREAM_MAX_DURATION_MS);
  }
  const raw = process.env['AILORA_LLM_STREAM_MAX_DURATION_MS'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(
        Math.max(Math.floor(parsed), MIN_LLM_RESPONSE_HEADER_TIMEOUT_MS),
        MAX_LLM_STREAM_MAX_DURATION_MS,
      );
    }
  }
  const floor =
    options?.minDefaultMs !== undefined && Number.isFinite(options.minDefaultMs)
      ? Math.min(Math.floor(options.minDefaultMs), MAX_LLM_STREAM_MAX_DURATION_MS)
      : 0;
  return Math.max(DEFAULT_LLM_STREAM_MAX_DURATION_MS, floor);
}

export function resolveStreamMaxBytes(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.min(Math.max(1, Math.floor(override)), MAX_LLM_STREAM_MAX_BYTES);
  }
  const raw = process.env['AILORA_LLM_STREAM_MAX_BYTES'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(
        Math.max(Math.floor(parsed), MIN_LLM_STREAM_MAX_BYTES),
        MAX_LLM_STREAM_MAX_BYTES,
      );
    }
  }
  return DEFAULT_LLM_STREAM_MAX_BYTES;
}

interface LlmStageTimeoutError extends Error {
  stageDetails: {
    readonly timeout_phase: LlmTimeoutPhase;
    readonly headers_ms: number | null;
    readonly first_chunk_ms: number | null;
    readonly stream_ms: number | null;
    readonly total_ms: number;
  };
}

function createLlmStageTimeoutError(
  message: string,
  stageDetails: LlmStageTimeoutError['stageDetails'],
): LlmStageTimeoutError {
  const err = new Error(message) as LlmStageTimeoutError;
  err.name = 'TimeoutError';
  err.stageDetails = stageDetails;
  return err;
}

const NULL_BODY_HTTP_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Two-phase provider fetch wrapper (ADR-0085 §2 amended by ADR-0087/0116):
 * 1. Bounds initial wait for HTTP response headers (`timeoutMs`, default 300s for chat/reasoning).
 * 2. Clears the header timer on header arrival and applies a pre-first-chunk idle timeout
 *    (`streamIdleTimeoutMs`, default 300s for long thinking before the first body chunk) followed
 *    by a post-first-chunk per-chunk idle timeout (`streamChunkIdleTimeoutMs`, default 120s) that
 *    resets on every received chunk so active long streams complete while mid-stream stalls fail
 *    fast and cleanly.
 * 3. Emits secret-free phase telemetry (`headersMs`, `firstChunkMs`, `streamMs`, `timeoutPhase`).
 */
export function createResponseHeaderTimeoutFetch(
  timeoutMs: number,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
  options: ResponseHeaderTimeoutFetchOptions = {},
): typeof globalThis.fetch {
  const streamIdleTimeoutMs =
    options.streamIdleTimeoutMs !== undefined
      ? options.streamIdleTimeoutMs
      : resolveStreamIdleTimeoutMs();
  const streamChunkIdleTimeoutMs =
    options.streamChunkIdleTimeoutMs !== undefined
      ? options.streamChunkIdleTimeoutMs
      : options.streamIdleTimeoutMs !== undefined
        ? options.streamIdleTimeoutMs
        : resolveStreamChunkIdleTimeoutMs();
  const streamMaxDurationMs =
    options.streamMaxDurationMs !== undefined
      ? options.streamMaxDurationMs
      : resolveStreamMaxDurationMs(undefined, {
          minDefaultMs: Math.max(streamIdleTimeoutMs, streamChunkIdleTimeoutMs),
        });
  const streamMaxBytes =
    options.streamMaxBytes !== undefined ? options.streamMaxBytes : resolveStreamMaxBytes();
  const onTelemetry = options.onTelemetry;

  return (async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const startedPerf = performance.now();
    const requestStartedAt = new Date().toISOString();
    let telemetryEmitted = false;
    const emitTelemetry = (telemetry: Omit<LlmFetchStageTelemetry, 'requestStartedAt'>): void => {
      if (telemetryEmitted) return;
      telemetryEmitted = true;
      if (!onTelemetry) return;
      try {
        onTelemetry({
          requestStartedAt,
          ...telemetry,
        });
      } catch {
        // Observability hooks must never disrupt provider request execution.
      }
    };

    const externalSignal =
      init?.signal ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    if (externalSignal?.aborted) {
      emitTelemetry({
        headersMs: null,
        firstChunkMs: null,
        streamMs: null,
        totalMs: 0,
        timeoutPhase: 'caller_abort',
        httpStatus: null,
        ok: false,
      });
      throw externalSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const requestAbortController = new AbortController();
    let headerTimedOut = false;
    let headerTimeoutError: LlmStageTimeoutError | null = null;
    // AbortSignal.any keeps caller cancellation and stream-idle cancellation linked to the
    // underlying socket without permanently retaining listeners on a long-lived run signal.
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, requestAbortController.signal])
      : requestAbortController.signal;

    const headerTimer = setTimeout(() => {
      headerTimedOut = true;
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedPerf));
      headerTimeoutError = createLlmStageTimeoutError(
        `Model provider response headers timed out after ${timeoutMs}ms`,
        {
          timeout_phase: 'headers',
          headers_ms: null,
          first_chunk_ms: null,
          stream_ms: null,
          total_ms: elapsedMs,
        },
      );
      requestAbortController.abort(headerTimeoutError);
    }, timeoutMs);
    headerTimer.unref?.();

    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal });
    } catch (error) {
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedPerf));
      if (headerTimedOut && headerTimeoutError) {
        emitTelemetry({
          headersMs: null,
          firstChunkMs: null,
          streamMs: null,
          totalMs: elapsedMs,
          timeoutPhase: 'headers',
          httpStatus: null,
          ok: false,
        });
        throw headerTimeoutError;
      }
      emitTelemetry({
        headersMs: null,
        firstChunkMs: null,
        streamMs: null,
        totalMs: elapsedMs,
        timeoutPhase: externalSignal?.aborted ? 'caller_abort' : null,
        httpStatus: null,
        ok: false,
      });
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }

    const headersPerf = performance.now();
    const headersMs = Math.max(0, Math.round(headersPerf - startedPerf));
    const httpStatus = response.status;

    if (!response.body || NULL_BODY_HTTP_STATUSES.has(httpStatus)) {
      emitTelemetry({
        headersMs,
        firstChunkMs: headersMs,
        streamMs: 0,
        totalMs: headersMs,
        timeoutPhase: null,
        httpStatus,
        ok: response.ok,
      });
      return response;
    }

    const reader = response.body.getReader();
    let firstChunkMs: number | null = null;
    let receivedBytes = 0;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
    // Single mutually-exclusive latch guarantees the first tripped breaker owns both the
    // thrown TimeoutError and the emitted telemetry phase (zero timer/byte/cancel divergence).
    const streamAbort: {
      reason: { readonly phase: LlmTimeoutPhase; readonly error: LlmStageTimeoutError } | null;
    } = { reason: null };
    const getStreamAbort = () => streamAbort.reason;

    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const clearMaxDurationTimer = (): void => {
      if (maxDurationTimer !== null) {
        clearTimeout(maxDurationTimer);
        maxDurationTimer = null;
      }
    };

    const clearAllStreamTimers = (): void => {
      clearIdleTimer();
      clearMaxDurationTimer();
    };

    const tripStreamBreaker = (
      phase: 'stream_idle' | 'stream_max_duration' | 'stream_max_bytes',
      message: string,
    ): LlmStageTimeoutError => {
      if (streamAbort.reason !== null) return streamAbort.reason.error;
      clearAllStreamTimers();
      const nowPerf = performance.now();
      const streamMs = Math.max(0, Math.round(nowPerf - headersPerf));
      const totalMs = Math.max(0, Math.round(nowPerf - startedPerf));
      const err = createLlmStageTimeoutError(message, {
        timeout_phase: phase,
        headers_ms: headersMs,
        first_chunk_ms: firstChunkMs,
        stream_ms: streamMs,
        total_ms: totalMs,
      });
      streamAbort.reason = { phase, error: err };
      requestAbortController.abort(err);
      return err;
    };

    if (streamMaxDurationMs > 0) {
      maxDurationTimer = setTimeout(() => {
        if (externalSignal?.aborted) {
          clearAllStreamTimers();
          return;
        }
        tripStreamBreaker(
          'stream_max_duration',
          `Model provider response stream exceeded max duration of ${streamMaxDurationMs}ms`,
        );
      }, streamMaxDurationMs);
      maxDurationTimer.unref?.();
    }

    const armIdleTimer = (): void => {
      clearIdleTimer();
      const activeIdleTimeoutMs =
        firstChunkMs === null ? streamIdleTimeoutMs : streamChunkIdleTimeoutMs;
      if (!(activeIdleTimeoutMs > 0) || streamAbort.reason !== null || externalSignal?.aborted) {
        return;
      }
      idleTimer = setTimeout(() => {
        if (externalSignal?.aborted) {
          clearAllStreamTimers();
          return;
        }
        tripStreamBreaker(
          'stream_idle',
          `Model provider response stream idle timed out after ${activeIdleTimeoutMs}ms`,
        );
      }, activeIdleTimeoutMs);
      idleTimer.unref?.();
    };

    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const preAbort = getStreamAbort();
        if (preAbort !== null) {
          clearAllStreamTimers();
          const nowPerf = performance.now();
          emitTelemetry({
            headersMs,
            firstChunkMs,
            streamMs: Math.max(0, Math.round(nowPerf - headersPerf)),
            totalMs: Math.max(0, Math.round(nowPerf - startedPerf)),
            timeoutPhase: preAbort.phase,
            httpStatus,
            ok: false,
          });
          await reader.cancel(preAbort.error).catch(() => undefined);
          throw preAbort.error;
        }
        armIdleTimer();
        try {
          const { done, value } = await reader.read();
          clearIdleTimer();
          const postAbort = getStreamAbort();
          if (postAbort !== null) {
            await reader.cancel(postAbort.error).catch(() => undefined);
            throw postAbort.error;
          }
          if (done) {
            clearMaxDurationTimer();
            const nowPerf = performance.now();
            emitTelemetry({
              headersMs,
              firstChunkMs,
              streamMs: Math.max(0, Math.round(nowPerf - headersPerf)),
              totalMs: Math.max(0, Math.round(nowPerf - startedPerf)),
              timeoutPhase: null,
              httpStatus,
              ok: response.ok,
            });
            controller.close();
            return;
          }
          if (value !== undefined) {
            if (firstChunkMs === null && value.byteLength > 0) {
              firstChunkMs = Math.max(0, Math.round(performance.now() - startedPerf));
            }
            receivedBytes += value.byteLength;
            if (streamMaxBytes > 0 && receivedBytes > streamMaxBytes) {
              if (externalSignal?.aborted) {
                clearAllStreamTimers();
                const abortErr =
                  externalSignal.reason instanceof Error
                    ? externalSignal.reason
                    : new DOMException('Aborted', 'AbortError');
                await reader.cancel(abortErr).catch(() => undefined);
                throw abortErr;
              }
              const bytesError = tripStreamBreaker(
                'stream_max_bytes',
                `Model provider response stream exceeded max byte limit of ${streamMaxBytes} bytes`,
              );
              await reader.cancel(bytesError).catch(() => undefined);
              throw bytesError;
            }
            controller.enqueue(value);
          }
        } catch (err) {
          clearAllStreamTimers();
          const nowPerf = performance.now();
          const streamMs = Math.max(0, Math.round(nowPerf - headersPerf));
          const totalMs = Math.max(0, Math.round(nowPerf - startedPerf));
          const caughtAbort = getStreamAbort();
          if (caughtAbort !== null) {
            emitTelemetry({
              headersMs,
              firstChunkMs,
              streamMs,
              totalMs,
              timeoutPhase: caughtAbort.phase,
              httpStatus,
              ok: false,
            });
            throw caughtAbort.error;
          }
          emitTelemetry({
            headersMs,
            firstChunkMs,
            streamMs,
            totalMs,
            timeoutPhase: externalSignal?.aborted ? 'caller_abort' : null,
            httpStatus,
            ok: false,
          });
          throw err;
        }
      },
      async cancel(reason) {
        clearAllStreamTimers();
        const nowPerf = performance.now();
        const cancelledAbort = getStreamAbort();
        emitTelemetry({
          headersMs,
          firstChunkMs,
          streamMs: Math.max(0, Math.round(nowPerf - headersPerf)),
          totalMs: Math.max(0, Math.round(nowPerf - startedPerf)),
          timeoutPhase:
            cancelledAbort !== null
              ? cancelledAbort.phase
              : externalSignal?.aborted
                ? 'caller_abort'
                : null,
          httpStatus,
          ok: cancelledAbort !== null ? false : response.ok,
        });
        try {
          await reader.cancel(reason);
        } catch {
          // ignore reader cancel teardown errors
        }
      },
    });

    const wrappedResponse = new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    if (response.url) {
      try {
        Object.defineProperty(wrappedResponse, 'url', {
          value: response.url,
          configurable: true,
        });
      } catch {
        // non-fatal if host Response defines non-configurable url
      }
    }
    return wrappedResponse;
  }) as typeof globalThis.fetch;
}

// Oversized payloads (>12KB serialized, e.g. final `apps/` HTML deliverables) are compacted.
// Intermediate workspace source files (e.g. `src/styles.css`, `src/template.html`, `src/app.js`
// outside `apps/` and `dist/`) keep a 48KB ceiling so multi-file builds never suffer immediate
// short-term amnesia that forces 15+ redundant `read`/`grep`/`sed` re-read turns; keeping them
// intact is deterministic across turns and stays KV-cache-friendly.
const OVERSIZED_HISTORICAL_TOOL_INPUT_CHARS = 12_000;
const SOURCE_HISTORICAL_TOOL_INPUT_CHARS = 48_000;
const COMPACTED_HISTORICAL_TOOL_FIELD_CHARS = 1_200;

function extractToolInputPath(rawMarker: string | undefined, input: unknown): string | null {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const p = (input as Record<string, unknown>)['path'];
    if (typeof p === 'string' && p.trim()) return p.trim();
  }
  if (rawMarker && isJsonText(rawMarker)) {
    try {
      const parsed = JSON.parse(rawMarker) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const p = (parsed as Record<string, unknown>)['path'];
        if (typeof p === 'string' && p.trim()) return p.trim();
      }
    } catch {
      // ignore malformed raw marker
    }
  }
  return null;
}

function compactionThresholdForToolCall(
  toolName: unknown,
  rawMarker: string | undefined,
  input: unknown,
): number {
  if (toolName === 'write' || toolName === 'edit') {
    const relPath = extractToolInputPath(rawMarker, input)
      ?.replace(/\\/g, '/')
      .replace(/^\.\//, '');
    if (
      relPath &&
      !relPath.startsWith('apps/') &&
      !relPath.startsWith('dist/') &&
      !relPath.startsWith('build-out/')
    ) {
      return SOURCE_HISTORICAL_TOOL_INPUT_CHARS;
    }
  }
  return OVERSIZED_HISTORICAL_TOOL_INPUT_CHARS;
}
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
      const threshold = compactionThresholdForToolCall(record.toolName, rawMarker, record.input);
      if ((rawMarker?.length ?? 0) <= threshold && serializedLength <= threshold) {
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

export const DEGENERATE_WINDOW_CHARS = 6_144;
export const DEGENERATE_EVAL_STEP_CHARS = 1_024;
export const DEGENERATE_TAIL_PERIOD_MIN_SPAN_CHARS = 2_048;
export const DEGENERATE_TAIL_MAX_PERIOD_CHARS = 512;
export const DEGENERATE_SHINGLE_CHARS = 64;
export const DEGENERATE_SHINGLE_UNIQUENESS_THRESHOLD = 0.22;
export const DEGENERATE_COMPRESSION_RATIO_THRESHOLD = 0.1;

export interface DegenerateRepetitionDetection {
  readonly detected: boolean;
  readonly reason: 'tail_periodic' | 'low_shingle_uniqueness' | null;
  readonly period: number | null;
  readonly shingleUniqueness: number;
  readonly compressionRatio: number;
}

function findTrailingPeriod(windowText: string): number | null {
  const len = windowText.length;
  if (len < DEGENERATE_TAIL_PERIOD_MIN_SPAN_CHARS) return null;
  const spanStart = len - DEGENERATE_TAIL_PERIOD_MIN_SPAN_CHARS;
  const maxPeriod = Math.min(
    DEGENERATE_TAIL_MAX_PERIOD_CHARS,
    Math.floor(DEGENERATE_TAIL_PERIOD_MIN_SPAN_CHARS / 2),
  );
  for (let p = 1; p <= maxPeriod; p += 1) {
    let matches = true;
    // Scan from the end backwards so non-periodic windows fail on the very first comparison.
    for (let i = len - 1; i >= spanStart + p; i -= 1) {
      if (windowText.charCodeAt(i) !== windowText.charCodeAt(i - p)) {
        matches = false;
        break;
      }
    }
    if (matches) return p;
  }
  return null;
}

function computeRollingShingleUniqueness(windowText: string): number {
  const total = windowText.length - DEGENERATE_SHINGLE_CHARS + 1;
  if (total <= 0) return 1;
  const unique = new Set<string>();
  for (let i = 0; i < total; i += 1) {
    unique.add(windowText.slice(i, i + DEGENERATE_SHINGLE_CHARS));
  }
  return unique.size / total;
}

/**
 * Zero-regex, language-agnostic degenerate repetition detector over a 6,144-char trailing window.
 * Triggers ONLY when BOTH hold:
 * 1. Tail periodic repetition (period 1..512 across >= 2,048 trailing chars) OR 64-char rolling
 *    shingle uniqueness ratio < 0.22; AND
 * 2. Secondary compression confirmation: `deflateRawSync(utf8).length / utf8.length < 0.10`.
 */
export function detectDegenerateRepetitionWindow(
  windowText: string,
): DegenerateRepetitionDetection {
  if (windowText.length < DEGENERATE_WINDOW_CHARS) {
    return {
      detected: false,
      reason: null,
      period: null,
      shingleUniqueness: 1,
      compressionRatio: 1,
    };
  }
  const sample =
    windowText.length > DEGENERATE_WINDOW_CHARS
      ? windowText.slice(windowText.length - DEGENERATE_WINDOW_CHARS)
      : windowText;

  const period = findTrailingPeriod(sample);
  let reason: 'tail_periodic' | 'low_shingle_uniqueness' | null =
    period !== null ? 'tail_periodic' : null;
  let shingleUniqueness = 1;

  if (reason === null) {
    shingleUniqueness = computeRollingShingleUniqueness(sample);
    if (shingleUniqueness < DEGENERATE_SHINGLE_UNIQUENESS_THRESHOLD) {
      reason = 'low_shingle_uniqueness';
    }
  }

  if (reason === null) {
    return {
      detected: false,
      reason: null,
      period: null,
      shingleUniqueness,
      compressionRatio: 1,
    };
  }

  const utf8Bytes = Buffer.from(sample, 'utf8');
  const compressedLength = deflateRawSync(utf8Bytes).length;
  const compressionRatio = utf8Bytes.length > 0 ? compressedLength / utf8Bytes.length : 1;

  if (compressionRatio < DEGENERATE_COMPRESSION_RATIO_THRESHOLD) {
    if (period !== null) {
      shingleUniqueness = computeRollingShingleUniqueness(sample);
    }
    return {
      detected: true,
      reason,
      period,
      shingleUniqueness,
      compressionRatio,
    };
  }

  return {
    detected: false,
    reason: null,
    period,
    shingleUniqueness,
    compressionRatio,
  };
}

export interface DegenerateChannelHit extends DegenerateRepetitionDetection {
  readonly channel: string;
  readonly channelChars: number;
}

/**
 * Channel-isolated degenerate repetition detector for streaming LLM generation (ADR-0116 K3).
 * Keeps independent sliding windows per channel (`reasoning`, `text`, `toolInput:<toolCallId>`)
 * so normal structured tool output and long thinking traces never cross-contaminate.
 */
export class DegenerateStreamDetector {
  private readonly channels = new Map<
    string,
    { buffer: string; totalChars: number; nextEvalAt: number }
  >();

  push(channel: string, delta: string): DegenerateChannelHit | null {
    if (!delta) return null;
    let state = this.channels.get(channel);
    if (!state) {
      state = { buffer: '', totalChars: 0, nextEvalAt: DEGENERATE_WINDOW_CHARS };
      this.channels.set(channel, state);
    }
    state.buffer += delta;
    state.totalChars += delta.length;
    if (state.buffer.length > DEGENERATE_WINDOW_CHARS * 2) {
      state.buffer = state.buffer.slice(state.buffer.length - DEGENERATE_WINDOW_CHARS);
    }
    if (state.totalChars < state.nextEvalAt) {
      return null;
    }
    state.nextEvalAt =
      Math.floor(state.totalChars / DEGENERATE_EVAL_STEP_CHARS) * DEGENERATE_EVAL_STEP_CHARS +
      DEGENERATE_EVAL_STEP_CHARS;
    const sample =
      state.buffer.length > DEGENERATE_WINDOW_CHARS
        ? state.buffer.slice(state.buffer.length - DEGENERATE_WINDOW_CHARS)
        : state.buffer;
    const check = detectDegenerateRepetitionWindow(sample);
    if (!check.detected) return null;
    return {
      ...check,
      channel,
      channelChars: state.totalChars,
    };
  }

  resetChannel(channel: string): void {
    this.channels.delete(channel);
  }

  resetStep(): void {
    this.channels.clear();
  }
}

export function createDegenerateStreamDetector(): DegenerateStreamDetector {
  return new DegenerateStreamDetector();
}

export const HIGH_WATER_PRUNE_CONTEXT_RATIO = 0.7;
export const HIGH_WATER_PROTECTED_TAIL_TOKENS = 40_000;
export const HIGH_WATER_MIN_RECLAIMABLE_TOKENS = 20_000;

function estimateTextTokensLocal(text: string): number {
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

function estimateMessageTokensLocal(message: ModelMessage): number {
  if (typeof message.content === 'string') {
    return estimateTextTokensLocal(message.content) + 4;
  }
  try {
    return estimateTextTokensLocal(JSON.stringify(message.content)) + 4;
  } catch {
    return 64;
  }
}

/**
 * High-water-only tool-input pruner for `prepareStep` (ADR-0116 K2.1):
 * Keeps normal multi-step tool loops strictly append-only (zero prefix mutation on freshly
 * executed `write`/`edit` calls). Only prunes old completed tool inputs outside a protected
 * tail (`>= 40,000` tokens and at least the latest step) when total estimated tokens exceed
 * 70% of `contextWindow` AND at least `20,000` tokens are reclaimable.
 */
export function pruneOldToolInputsAtHighWater(
  messages: ModelMessage[],
  options: {
    readonly contextWindow: number;
    readonly instructions?: unknown;
    readonly highWaterRatio?: number | undefined;
    readonly protectedTailTokens?: number | undefined;
    readonly minReclaimableTokens?: number | undefined;
  },
): ModelMessage[] {
  if (messages.length < 3) return messages;
  const contextWindow = Math.max(8_192, Math.floor(options.contextWindow));
  const highWaterTokens = Math.floor(
    contextWindow * (options.highWaterRatio ?? HIGH_WATER_PRUNE_CONTEXT_RATIO),
  );
  const protectedTailTokens = Math.max(
    1,
    Math.floor(options.protectedTailTokens ?? HIGH_WATER_PROTECTED_TAIL_TOKENS),
  );
  const minReclaimableTokens = Math.max(
    1,
    Math.floor(options.minReclaimableTokens ?? HIGH_WATER_MIN_RECLAIMABLE_TOKENS),
  );

  let instructionsTokens = 0;
  if (typeof options.instructions === 'string') {
    instructionsTokens = estimateTextTokensLocal(options.instructions);
  } else if (options.instructions !== undefined && options.instructions !== null) {
    try {
      instructionsTokens = estimateTextTokensLocal(JSON.stringify(options.instructions));
    } catch {
      instructionsTokens = 0;
    }
  }

  const perMessageTokens = messages.map((msg) => estimateMessageTokensLocal(msg));
  const totalTokens =
    instructionsTokens + perMessageTokens.reduce((sum, tokens) => sum + tokens, 0);
  if (totalTokens <= highWaterTokens) {
    return messages;
  }

  // Always protect at least the trailing `protectedTailTokens` AND the latest assistant/tool turn.
  let tailAccumulated = 0;
  let splitIndex = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    tailAccumulated += perMessageTokens[i] ?? 0;
    splitIndex = i;
    if (tailAccumulated >= protectedTailTokens && i <= messages.length - 2) {
      break;
    }
  }
  if (splitIndex <= 0) return messages;

  // Ensure every compacted assistant tool-call in the candidate prefix already has a completed
  // subsequent tool result (never prune the tail if split falls right after an assistant call).
  while (splitIndex > 0 && messages[splitIndex - 1]?.role === 'assistant') {
    splitIndex -= 1;
  }
  if (splitIndex <= 0) return messages;

  const prefixSlice = messages.slice(0, splitIndex);
  const compactedPrefix = compactPromptCacheToolInputHistory(prefixSlice);
  if (compactedPrefix === prefixSlice) return messages;

  let tokensBefore = 0;
  let tokensAfter = 0;
  for (let i = 0; i < prefixSlice.length; i += 1) {
    tokensBefore += perMessageTokens[i] ?? 0;
    tokensAfter += estimateMessageTokensLocal(compactedPrefix[i]!);
  }
  if (tokensBefore - tokensAfter < minReclaimableTokens) {
    return messages;
  }

  return [...compactedPrefix, ...messages.slice(splitIndex)];
}

export async function createLanguageModelWithSecret(
  route: ModelRouteCandidate,
  apiKey: string,
  allowPrivateEgressHosts: readonly string[] = [],
  runtimeOptions: CreateLanguageModelRuntimeOptions = {},
): Promise<LanguageModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const protocol = route.apiProtocol ?? inferModelCapabilities(route).protocol;
  const replayOptions = {
    protocol,
    provider: route.provider,
    modelId: route.modelId,
    ...(route.baseUrl !== undefined ? { endpoint: route.baseUrl } : {}),
    ...(runtimeOptions?.stripBodyFields?.has('reasoning_content')
      ? { omitReasoningContentPlaceholder: true }
      : {}),
  } as const;

  const baseFetch = createSsrfGuardedProviderFetch(route, allowPrivateEgressHosts);
  const resolvedIdleTimeoutMs = resolveStreamIdleTimeoutMs(runtimeOptions.streamIdleTimeoutMs, {
    routeTimeoutMs: route.streamIdleTimeoutMs,
  });
  const resolvedChunkIdleTimeoutMs = resolveStreamChunkIdleTimeoutMs(
    runtimeOptions.streamChunkIdleTimeoutMs ?? runtimeOptions.streamIdleTimeoutMs,
    {
      routeTimeoutMs: route.streamChunkIdleTimeoutMs ?? route.streamIdleTimeoutMs,
    },
  );
  const providerFetch = createResponseHeaderTimeoutFetch(
    resolveResponseHeaderTimeoutMs(runtimeOptions.responseHeaderTimeoutMs, {
      routeTimeoutMs: route.responseHeaderTimeoutMs,
    }),
    baseFetch,
    {
      streamIdleTimeoutMs: resolvedIdleTimeoutMs,
      streamChunkIdleTimeoutMs: resolvedChunkIdleTimeoutMs,
      streamMaxDurationMs: resolveStreamMaxDurationMs(runtimeOptions.streamMaxDurationMs, {
        minDefaultMs: Math.max(resolvedIdleTimeoutMs, resolvedChunkIdleTimeoutMs),
      }),
      streamMaxBytes: resolveStreamMaxBytes(runtimeOptions.streamMaxBytes),
      ...(runtimeOptions.onFetchTelemetry ? { onTelemetry: runtimeOptions.onFetchTelemetry } : {}),
    },
  );

  switch (protocol) {
    case 'openai_responses': {
      const provider = createOpenAI({
        apiKey,
        fetch: providerFetch,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return wrapProviderReasoningReplay(provider.responses(route.modelId), replayOptions);
    }
    case 'openai_chat': {
      if (route.provider === 'openai') {
        const provider = createOpenAI({
          apiKey,
          fetch: providerFetch,
          ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
        });
        return wrapProviderReasoningReplay(provider.chat(route.modelId), replayOptions);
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
        fetch: providerFetch,
        includeUsage: !strip?.has('stream_options'),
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
      return wrapProviderReasoningReplay(provider(route.modelId), replayOptions);
    }
    case 'anthropic_messages': {
      const provider = createAnthropic({
        apiKey,
        fetch: providerFetch,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return wrapProviderReasoningReplay(provider(route.modelId), replayOptions);
    }
    case 'google_genai': {
      const provider = createGoogleGenerativeAI({
        apiKey,
        fetch: providerFetch,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return wrapProviderReasoningReplay(provider(route.modelId), replayOptions);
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
  const apiKey = vault.getSecretForNamespace(route.credentialHandle, 'model');
  return createLanguageModelWithSecret(route, apiKey, allowPrivateEgressHosts, runtimeOptions);
}

export async function createEmbeddingModelForRoute(
  route: ModelRouteCandidate,
  vault: SealedVault,
  allowPrivateEgressHosts: readonly string[] = [],
): Promise<EmbeddingModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const apiKey = vault.getSecretForNamespace(route.credentialHandle, 'model');
  const baseFetch = createSsrfGuardedProviderFetch(route, allowPrivateEgressHosts);
  const providerFetch = createResponseHeaderTimeoutFetch(
    resolveResponseHeaderTimeoutMs(undefined, {
      routeTimeoutMs: route.responseHeaderTimeoutMs,
      defaultMs: DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS,
    }),
    baseFetch,
    {
      streamIdleTimeoutMs: resolveStreamIdleTimeoutMs(undefined, {
        routeTimeoutMs: route.streamIdleTimeoutMs,
        defaultMs: DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS,
      }),
      streamChunkIdleTimeoutMs: resolveStreamChunkIdleTimeoutMs(undefined, {
        routeTimeoutMs: route.streamChunkIdleTimeoutMs ?? route.streamIdleTimeoutMs,
        defaultMs: DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS,
      }),
    },
  );

  switch (route.provider) {
    case 'openai': {
      const provider = createOpenAI({
        apiKey,
        fetch: providerFetch,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider.embedding(route.modelId);
    }
    case 'google': {
      const provider = createGoogleGenerativeAI({
        apiKey,
        fetch: providerFetch,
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
        fetch: providerFetch,
      });
      return provider.embeddingModel(route.modelId);
    }
    case 'anthropic':
      throw new AiloraError('ERR_LLM_INVALID', 'Anthropic provider does not support embeddings');
  }
}
