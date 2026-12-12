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
export type ReasoningEffort = 'default' | 'off' | 'low' | 'medium' | 'high';

export interface ModelRouteCandidate {
  readonly provider: ProviderKind;
  readonly modelId: string;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M?: number | undefined;
}

export function buildProviderOptionsForRoute(
  route: Pick<ModelRouteCandidate, 'provider' | 'reasoningEffort'>,
): Record<string, Record<string, JSONValue>> | undefined {
  const effort = route.reasoningEffort;
  if (!effort || effort === 'default') return undefined;

  const budgetTokens = effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 10240;
  switch (route.provider) {
    case 'openai':
      return {
        openai: {
          reasoningEffort: effort === 'off' ? 'minimal' : effort,
        },
      };
    case 'anthropic':
      return effort === 'off'
        ? { anthropic: { thinking: { type: 'disabled' } } }
        : { anthropic: { thinking: { type: 'enabled', budgetTokens } } };
    case 'google':
      return effort === 'off'
        ? { google: { thinkingConfig: { thinkingBudget: 0 } } }
        : { google: { thinkingConfig: { thinkingBudget: budgetTokens } } };
    case 'openai_compatible':
      return {
        'ailora-compatible': {
          reasoningEffort: effort === 'off' ? 'none' : effort,
        },
      };
  }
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

  switch (route.provider) {
    case 'openai': {
      const provider = createOpenAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider(route.modelId);
    }
    case 'anthropic': {
      const provider = createAnthropic({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider(route.modelId);
    }
    case 'google': {
      const provider = createGoogleGenerativeAI({
        apiKey,
        ...(route.baseUrl !== undefined ? { baseURL: route.baseUrl } : {}),
      });
      return provider(route.modelId);
    }
    case 'openai_compatible': {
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
