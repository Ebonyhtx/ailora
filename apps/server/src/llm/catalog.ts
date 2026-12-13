import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  LoadAPIKeyError,
  type EmbeddingModel,
  type LanguageModel,
  type JSONValue,
} from 'ai';
import { AiloraError, type AiloraErrorCode } from '@ailora/protocol';
import { validateOutboundUrl, type SealedVault } from '../vault/index.js';

export type ModelTier = 'fast_cheap' | 'balanced' | 'deep' | 'embedding';
export type ProviderKind = 'openai' | 'anthropic' | 'google' | 'openai_compatible';
export type ApiProtocol =
  'openai_responses' | 'openai_chat' | 'anthropic_messages' | 'google_genai';
export type ModelKind = 'chat' | 'embedding' | 'image';
export type ModelScenario = 'dialogue' | 'creation' | 'steward' | 'watch' | 'quick';
export type ReasoningEffort = 'default' | 'off' | 'low' | 'medium' | 'high';

export interface ModelCapabilities {
  readonly vision?: boolean | undefined;
  readonly pdf?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly video?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly promptCaching?: boolean | undefined;
}

export interface ModelRouteCandidate {
  readonly provider: ProviderKind;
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
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M?: number | undefined;
}

export interface InferredModelMeta {
  readonly protocol: ApiProtocol;
  readonly modelKind: ModelKind;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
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
    | 'modelId'
    | 'apiProtocol'
    | 'modelKind'
    | 'contextWindow'
    | 'maxOutputTokens'
    | 'capabilities'
  >,
): InferredModelMeta {
  const id = route.modelId.toLowerCase();
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);

  const inferredKind: ModelKind =
    route.modelKind ??
    (/embedding|text-embedding|embed|bge-|nomic-embed/.test(id)
      ? 'embedding'
      : /dall-e|gpt-image|imagen|flux|recraft|seedream|wanx|cogview/.test(id)
        ? 'image'
        : 'chat');

  let contextWindow = 128_000;
  let maxOutputTokens = 8_192;
  let vision = false;
  let pdf = false;
  let audio = false;
  let video = false;
  let reasoning = false;
  let promptCaching =
    protocol === 'anthropic_messages' ||
    protocol === 'openai_responses' ||
    protocol === 'openai_chat';

  if (/claude/.test(id)) {
    contextWindow = 200_000;
    maxOutputTokens = /claude-(?:3-7|sonnet-4|opus-4|haiku-4|4)/.test(id) ? 16_384 : 8_192;
    vision = true;
    pdf = true;
    reasoning = /3-7|4|opus|sonnet/.test(id);
    promptCaching = true;
  } else if (/gemini/.test(id)) {
    contextWindow = 1_000_000;
    maxOutputTokens = /2\.5|3/.test(id) ? 16_384 : 8_192;
    vision = true;
    pdf = true;
    audio = true;
    video = true;
    reasoning = /2\.5|3|thinking/.test(id);
  } else if (/(?:^|\/)(?:gpt-5|o1|o3|o4)/.test(id)) {
    contextWindow = 200_000;
    maxOutputTokens = 16_384;
    vision = !/(?:^|\/)o1-mini/.test(id);
    pdf = /gpt-5|o3|o4/.test(id);
    reasoning = true;
    promptCaching = true;
  } else if (/gpt-4\.1|gpt-4o/.test(id)) {
    contextWindow = /gpt-4\.1/.test(id) ? 1_000_000 : 128_000;
    maxOutputTokens = 16_384;
    vision = true;
    pdf = protocol === 'openai_responses';
    promptCaching = true;
  } else if (/deepseek-(?:r1|reasoner)/.test(id)) {
    contextWindow = 128_000;
    maxOutputTokens = 8_192;
    reasoning = true;
  } else if (/deepseek/.test(id)) {
    contextWindow = 128_000;
    maxOutputTokens = 8_192;
    reasoning = /v3\.1|v3\.2|chat/.test(id);
    promptCaching = true;
  } else if (/qwen/.test(id)) {
    contextWindow = 128_000;
    maxOutputTokens = 8_192;
    vision = /vl/.test(id);
    reasoning = /qwq|thinking|qwen3/.test(id);
  } else if (/glm|kimi|moonshot/.test(id)) {
    contextWindow = /moonshot|kimi/.test(id) ? 128_000 : 128_000;
    maxOutputTokens = 8_192;
    vision = /v|vision/.test(id);
    reasoning = /thinking|k2|4\.5/.test(id);
  }

  const ov = route.capabilities;
  return {
    protocol,
    modelKind: inferredKind,
    contextWindow: route.contextWindow ?? contextWindow,
    maxOutputTokens: route.maxOutputTokens ?? maxOutputTokens,
    capabilities: {
      vision: ov?.vision ?? vision,
      pdf: ov?.pdf ?? pdf,
      audio: ov?.audio ?? audio,
      video: ov?.video ?? video,
      tools: ov?.tools ?? inferredKind === 'chat',
      reasoning: ov?.reasoning ?? reasoning,
      promptCaching: ov?.promptCaching ?? promptCaching,
    },
  };
}

export function buildProviderOptionsForRoute(
  route: Pick<
    ModelRouteCandidate,
    'provider' | 'modelId' | 'apiProtocol' | 'reasoningEffort' | 'capabilities'
  >,
  options: { readonly cacheKey?: string | undefined } = {},
): Record<string, Record<string, JSONValue>> | undefined {
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const effort = route.reasoningEffort;
  const out: Record<string, Record<string, JSONValue>> = {};

  const isOpenAiSdk = protocol === 'openai_responses' || route.provider === 'openai';

  if (effort && effort !== 'default') {
    const budgetTokens = effort === 'low' ? 2048 : effort === 'medium' ? 8192 : 16384;
    const id = (route.modelId ?? '').toLowerCase();

    switch (protocol) {
      case 'openai_responses':
      case 'openai_chat': {
        if (isOpenAiSdk) {
          if (/(?:^|\/)(?:o1|o3|o4)/.test(id)) {
            if (effort !== 'off') {
              out['openai'] = { reasoningEffort: effort };
            }
          } else if (/(?:^|\/)gpt-5/.test(id) || route.capabilities?.reasoning) {
            out['openai'] = { reasoningEffort: effort === 'off' ? 'minimal' : effort };
          }
        } else {
          out['ailora-compatible'] = {
            reasoningEffort: effort === 'off' ? 'none' : effort,
          };
        }
        break;
      }
      case 'anthropic_messages': {
        out['anthropic'] =
          effort === 'off'
            ? { thinking: { type: 'disabled' } }
            : { thinking: { type: 'enabled', budgetTokens } };
        break;
      }
      case 'google_genai': {
        const googleBudget = effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 12288;
        out['google'] =
          effort === 'off'
            ? { thinkingConfig: { thinkingBudget: 0 } }
            : { thinkingConfig: { thinkingBudget: googleBudget } };
        break;
      }
    }
  }

  if (
    options.cacheKey &&
    isOpenAiSdk &&
    (protocol === 'openai_responses' || protocol === 'openai_chat')
  ) {
    out['openai'] = {
      ...(out['openai'] ?? {}),
      promptCacheKey: options.cacheKey,
    };
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export type TierCatalog = Partial<Record<ModelTier, readonly ModelRouteCandidate[] | undefined>>;

export interface TokenCostInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
}

export function estimateCostUsd(route: ModelRouteCandidate, usage: TokenCostInput): number {
  const nonCachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
  const cacheRate = route.cacheReadCostPer1M ?? route.inputCostPer1M * 0.25;
  const cost =
    (nonCachedInput / 1_000_000) * route.inputCostPer1M +
    (usage.cacheReadTokens / 1_000_000) * cacheRate +
    (usage.outputTokens / 1_000_000) * route.outputCostPer1M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/**
 * Classifies SDK and transport failures into canonical `AiloraError` codes (`docs/05` Section 3).
 * Auth/invalid errors fail immediately; rate-limit/timeout/5xx trigger backoff & fallback.
 */
export function classifyModelError(error: unknown, traceId?: string): AiloraError {
  if (error instanceof AiloraError) {
    return error;
  }

  if (LoadAPIKeyError.isInstance(error)) {
    return new AiloraError('ERR_LLM_AUTH', error.message, { traceId, cause: error });
  }

  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    let code: AiloraErrorCode = 'ERR_LLM_INVALID';
    if (status === 401 || status === 403) {
      code = 'ERR_LLM_AUTH';
    } else if (status === 429) {
      code = 'ERR_LLM_RATE_LIMIT';
    } else if (status === 408 || status === 504 || (status !== undefined && status >= 500)) {
      code = 'ERR_LLM_TIMEOUT';
    } else if (error.isRetryable) {
      code = 'ERR_LLM_RATE_LIMIT';
    }
    return new AiloraError(code, error.message, {
      traceId,
      httpStatus: status,
      cause: error,
    });
  }

  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new AiloraError('ERR_LLM_TIMEOUT', error.message, { traceId, cause: error });
  }

  return new AiloraError(
    'ERR_LLM_TIMEOUT',
    error instanceof Error ? error.message : 'Model gateway request failed',
    { traceId, cause: error },
  );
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

export async function createLanguageModelWithSecret(
  route: ModelRouteCandidate,
  apiKey: string,
  allowPrivateEgressHosts: readonly string[] = [],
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
      const provider = createOpenAICompatible({
        name: 'ailora-compatible',
        baseURL: route.baseUrl,
        apiKey,
      });
      return provider(route.modelId);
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
): Promise<LanguageModel> {
  await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  const apiKey = vault.getSecret(route.credentialHandle);
  return createLanguageModelWithSecret(route, apiKey, allowPrivateEgressHosts);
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
        name: 'ailora-compatible',
        baseURL: route.baseUrl,
        apiKey,
      });
      return provider.embeddingModel(route.modelId);
    }
    case 'anthropic':
      throw new AiloraError('ERR_LLM_INVALID', 'Anthropic provider does not support embeddings');
  }
}
