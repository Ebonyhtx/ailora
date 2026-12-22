import { AiloraError } from '@ailora/protocol';
import type { ModelRouteCandidate } from './catalog.js';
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
 * compact historical defaults. Explicit non-default reasoning levels use the model's configured
 * / inferred output ceiling; model-default on a reasoning-capable route keeps the compact route
 * clamp when no visible cap is requested and adds thinking headroom to tight caller caps.
 * Cost guards remain enforced by the gateway.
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
    // Model-default on a reasoning-capable route keeps the compact historical route ceiling
    // unless the caller explicitly enables a level; it still reserves headroom for tight
    // visible-output requests below.
    if (policy.reasoningLevel === 'default') {
      return defaultMaxOutputTokensForRoute(binding.candidate);
    }
    return Math.max(1, Math.floor(policy.modelMaxOutputTokens));
  }
  const visible = Math.max(1, Math.floor(requestedMaxOutputTokens));
  const required = visible + policy.reasoningBudgetTokens;
  if (policy.reasoningLevel === 'default') {
    return Math.max(1, Math.floor(Math.min(policy.modelMaxOutputTokens, 65_536, required)));
  }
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
  // Model-default sends no explicit thinking budget; reserve headroom when the model allows
  // it, but do not fail closed for small output ceilings the provider manages on its own.
  if (binding.outputPolicy.reasoningLevel === 'default') return visible;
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
