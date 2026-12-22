import type { LanguageModelUsage, ModelMessage } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { resolveApiProtocol, type ModelRouteCandidate } from './catalog.js';
import type { ModelLayer, ServerPlane } from './gateway.js';
import type { ResolvedModelBinding } from './model-binding.js';
// Never leave provider max_tokens at a tiny SDK default (e.g. Anthropic 4096) while a
// reasoning budget consumes most of it; respect the route profile but cap runaway defaults.
export const MAX_DEFAULT_OUTPUT_TOKENS = 65_536;
export function defaultMaxOutputTokensForRoute(
  route: Pick<ModelRouteCandidate, 'maxOutputTokens'>,
): number {
  const configured = route.maxOutputTokens ?? 16_384;
  return Math.max(1_024, Math.min(configured, MAX_DEFAULT_OUTPUT_TOKENS));
}

/**
 * Resolves the provider max_tokens for a binding. Reasoning-off/non-reasoning routes keep the
 * compact historical defaults; reasoning-enabled routes get the model's full configured /
 * inferred output ceiling and enough headroom above the caller's visible-output request for
 * thinking tokens. Cost guards remain enforced by the gateway.
 */
export function resolveMaxOutputTokensForBinding(
  binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'>,
  requestedMaxOutputTokens?: number | undefined,
): number {
  const policy = binding.outputPolicy;
  if (!policy.reasoningEnabled) {
    if (requestedMaxOutputTokens !== undefined && Number.isFinite(requestedMaxOutputTokens)) {
      return Math.max(1, Math.floor(requestedMaxOutputTokens));
    }
    return defaultMaxOutputTokensForRoute(binding.candidate);
  }
  if (requestedMaxOutputTokens === undefined || !Number.isFinite(requestedMaxOutputTokens)) {
    return Math.max(1, Math.floor(policy.modelMaxOutputTokens));
  }
  const visible = Math.max(1, Math.floor(requestedMaxOutputTokens));
  const required = visible + policy.reasoningBudgetTokens;
  return Math.max(1, Math.floor(Math.min(policy.modelMaxOutputTokens, required)));
}

/**
 * Minimum provider max_tokens for one step while reasoning is enabled. Anthropic requires
 * max_tokens to exceed thinking.budget_tokens with room for visible output; keeping this
 * floor for every provider prevents multi-step budget reduction from silently truncating
 * thinking or triggering a provider 400.
 */
export function resolveVisibleOutputTokens(
  requestedMaxOutputTokens?: number | undefined,
  visibleOutputCap?: number | undefined,
): number {
  if (requestedMaxOutputTokens !== undefined && Number.isFinite(requestedMaxOutputTokens)) {
    return Math.max(1, Math.floor(requestedMaxOutputTokens));
  }
  if (visibleOutputCap !== undefined && Number.isFinite(visibleOutputCap)) {
    return Math.min(1_024, Math.max(1, Math.floor(visibleOutputCap)));
  }
  return 1_024;
}

export function minimumStepOutputTokensForBinding(
  binding: Pick<ResolvedModelBinding, 'outputPolicy'>,
  requestedMaxOutputTokens?: number | undefined,
  visibleOutputCap?: number | undefined,
): number {
  if (!binding.outputPolicy.reasoningEnabled) return 1;
  const visible = resolveVisibleOutputTokens(requestedMaxOutputTokens, visibleOutputCap);
  return binding.outputPolicy.reasoningBudgetTokens + visible;
}

/**
 * `maxTotalOutputTokens` historically bounded visible output across a multi-step call. When
 * reasoning is enabled, reserve one reasoning + visible allowance per allowed step so
 * multi-step thinking is never starved by the cumulative stop condition; the expanded cap
 * remains a hard limit on actual output tokens and run cost budgets remain enforced.
 */
export function resolveTotalOutputCapForBinding(
  binding: Pick<ResolvedModelBinding, 'outputPolicy'>,
  requestedCap: number | undefined,
  maxSteps = 1,
): number | undefined {
  if (requestedCap === undefined || !Number.isFinite(requestedCap)) return undefined;
  const visibleCap = Math.max(1, Math.floor(requestedCap));
  if (!binding.outputPolicy.reasoningEnabled) return visibleCap;
  const steps = Math.max(1, Math.floor(Number.isFinite(maxSteps) ? maxSteps : 1));
  return (visibleCap + binding.outputPolicy.reasoningBudgetTokens) * steps;
}

/**
 * Anthropic requires `max_tokens >= thinking.budget_tokens + visible output`. Fail closed with
 * a clear budget error instead of letting the provider reject or truncate thinking silently.
 */
export function assertReasoningOutputBudget(params: {
  readonly binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'>;
  readonly providerOptions: Record<string, Record<string, unknown>> | undefined;
  readonly maxOutputTokens: number;
  readonly requestedMaxOutputTokens?: number | undefined;
  readonly visibleOutputCap?: number | undefined;
}): void {
  const { binding, providerOptions, maxOutputTokens, requestedMaxOutputTokens, visibleOutputCap } =
    params;
  if (!binding.outputPolicy.reasoningEnabled) return;
  const minimum = minimumStepOutputTokensForBinding(
    binding,
    requestedMaxOutputTokens,
    visibleOutputCap,
  );
  if (maxOutputTokens < minimum) {
    throw new AiloraError(
      'ERR_LLM_OUTPUT_BUDGET',
      `Model "${binding.candidate.modelId}" requires at least ${minimum} max_tokens for reasoning level "${binding.outputPolicy.reasoningLevel}", got ${maxOutputTokens}`,
      {
        details: {
          model: binding.candidate.modelId,
          reasoningLevel: binding.outputPolicy.reasoningLevel,
          maxOutputTokens,
          minimumOutputTokens: minimum,
        },
      },
    );
  }
  const anthropic = providerOptions?.['anthropic'];
  const thinking = anthropic?.['thinking'];
  if (!thinking || typeof thinking !== 'object') return;
  const budgetTokens =
    typeof (thinking as { readonly budgetTokens?: unknown }).budgetTokens === 'number'
      ? (thinking as { readonly budgetTokens: number }).budgetTokens
      : 0;
  if (budgetTokens <= 0) return;
  const visible = resolveVisibleOutputTokens(requestedMaxOutputTokens, visibleOutputCap);
  if (maxOutputTokens < budgetTokens + visible) {
    throw new AiloraError(
      'ERR_LLM_OUTPUT_BUDGET',
      `Model "${binding.candidate.modelId}" cannot fit reasoning budget ${budgetTokens} + visible output ${visible} within max_tokens ${maxOutputTokens}`,
      {
        details: {
          model: binding.candidate.modelId,
          maxOutputTokens,
          thinkingBudgetTokens: budgetTokens,
          visibleOutputTokens: visible,
        },
      },
    );
  }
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

/**
 * Applies Anthropic ephemeral prompt cache breakpoints (`<= 4` total) cleanly without
 * duplicating `system` messages when history already begins with a system entry.
 */
export function applyProviderCacheHints(
  route: Pick<ModelRouteCandidate, 'provider' | 'modelId' | 'apiProtocol' | 'capabilities'>,
  system: string | undefined,
  messages: ModelMessage[] | undefined,
): {
  readonly system: string | undefined;
  readonly messages: ModelMessage[] | undefined;
} {
  if (!messages || messages.length === 0) {
    return { system, messages };
  }
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const cachingEnabled = route.capabilities?.promptCaching ?? true;
  if (protocol !== 'anthropic_messages' || !cachingEnabled) {
    return { system, messages };
  }

  const annotated: ModelMessage[] = messages.map((m) => ({ ...m }));
  let nextSystem = system;
  let breakpointsUsed = 0;

  if (nextSystem && nextSystem.length >= 1024 && annotated[0]?.role !== 'system') {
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

  if (messages.length >= 4 && breakpointsUsed < 4) {
    const bpIdx = annotated.length - 2;
    const bpMsg = annotated[bpIdx];
    if (bpMsg) {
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
    }
  }

  // Enforce hard <= 4 cache breakpoints cap across any pre-annotated message arrays
  let seenBp = 0;
  for (let i = 0; i < annotated.length; i += 1) {
    const msg = annotated[i] as unknown as Record<string, unknown>;
    const po = msg['providerOptions'] as Record<string, Record<string, unknown>> | undefined;
    if (po?.['anthropic']?.['cacheControl']) {
      seenBp += 1;
      if (seenBp > 4) {
        const nextAnthropic = { ...po['anthropic'] };
        delete nextAnthropic['cacheControl'];
        annotated[i] = {
          ...annotated[i]!,
          providerOptions: {
            ...po,
            anthropic: nextAnthropic,
          },
        } as ModelMessage;
      }
    }
  }

  return { system: nextSystem, messages: annotated };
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
