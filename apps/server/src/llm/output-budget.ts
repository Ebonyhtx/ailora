import { AiloraError } from '@ailora/protocol';
import { resolveApiProtocol, type ModelRouteCandidate, type ModelScenario } from './catalog.js';
import type { ResolvedModelBinding } from './model-binding.js';

// Never leave provider max_tokens at a tiny SDK default (e.g. Anthropic 4096) while a
// reasoning budget consumes most of it; respect the route profile but cap runaway defaults.
export const MAX_DEFAULT_OUTPUT_TOKENS = 65_536;
export const CREATION_DEFAULT_OUTPUT_CEILING = 131_072;
export const DIALOGUE_DEFAULT_OUTPUT_CEILING = 32_768;
export const LIGHTWEIGHT_DEFAULT_OUTPUT_CEILING = 8_192;

const CLAUDE_ADAPTIVE_MODEL_RE =
  /claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|(?:opus|sonnet|haiku)-4[.-][678])/i;

export interface OutputBudgetContext {
  readonly scenario?: ModelScenario | null | undefined;
  readonly layer?: 'main' | 'worker' | 'verifier' | 'steward' | undefined;
  readonly usageScope?:
    'main_turn' | 'sidecar' | 'worker' | 'verifier' | 'steward' | 'unknown' | undefined;
  readonly providerOptions?: Record<string, Record<string, unknown>> | undefined;
}

export function defaultMaxOutputTokensForRoute(
  route: Pick<ModelRouteCandidate, 'maxOutputTokens'>,
): number {
  const configured = route.maxOutputTokens ?? 16_384;
  return Math.max(1_024, Math.min(configured, MAX_DEFAULT_OUTPUT_TOKENS));
}

export function defaultOutputCeilingForContext(
  bindingScenario: ModelScenario | null | undefined,
  context?: OutputBudgetContext,
): number {
  const scenario = context?.scenario ?? bindingScenario;
  const layer = context?.layer;
  const scope = context?.usageScope;
  if (
    scope === 'sidecar' ||
    scope === 'steward' ||
    layer === 'steward' ||
    scenario === 'quick' ||
    scenario === 'steward' ||
    scenario === 'watch'
  ) {
    return LIGHTWEIGHT_DEFAULT_OUTPUT_CEILING;
  }
  if (layer === 'verifier' || scope === 'verifier') {
    return DIALOGUE_DEFAULT_OUTPUT_CEILING;
  }
  if (scenario === 'creation' || layer === 'worker' || scope === 'worker') {
    return CREATION_DEFAULT_OUTPUT_CEILING;
  }
  return DIALOGUE_DEFAULT_OUTPUT_CEILING;
}

/**
 * Extracts explicit budget-thinking tokens when the wire protocol uses a numeric thinking budget
 * (`anthropic.thinking.type === 'enabled'` with `budgetTokens`, or `google.thinkingConfig.thinkingBudget`).
 * Adaptive thinking and effort-only reasoning return `0`.
 */
export function resolveActiveThinkingBudgetTokens(
  binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'>,
  providerOptions?: Record<string, Record<string, unknown>> | undefined,
): {
  readonly budgetTokens: number;
  readonly addedByAnthropicSdk: boolean;
} {
  const protocol = resolveApiProtocol(binding.candidate.provider, binding.candidate.apiProtocol);
  const anthropicThinking = providerOptions?.['anthropic']?.['thinking'];
  if (
    anthropicThinking &&
    typeof anthropicThinking === 'object' &&
    !Array.isArray(anthropicThinking)
  ) {
    const rec = anthropicThinking as { readonly type?: unknown; readonly budgetTokens?: unknown };
    if (rec.type === 'enabled' && typeof rec.budgetTokens === 'number' && rec.budgetTokens > 0) {
      return {
        budgetTokens: Math.floor(rec.budgetTokens),
        addedByAnthropicSdk: protocol === 'anthropic_messages',
      };
    }
    return { budgetTokens: 0, addedByAnthropicSdk: false };
  }

  const googleThinking = providerOptions?.['google']?.['thinkingConfig'];
  if (googleThinking && typeof googleThinking === 'object' && !Array.isArray(googleThinking)) {
    const rec = googleThinking as { readonly thinkingBudget?: unknown };
    if (typeof rec.thinkingBudget === 'number' && rec.thinkingBudget > 0) {
      return { budgetTokens: Math.floor(rec.thinkingBudget), addedByAnthropicSdk: false };
    }
    return { budgetTokens: 0, addedByAnthropicSdk: false };
  }

  if (
    protocol === 'anthropic_messages' &&
    binding.outputPolicy.reasoningEnabled &&
    binding.outputPolicy.reasoningLevel !== 'default' &&
    !CLAUDE_ADAPTIVE_MODEL_RE.test(binding.candidate.modelId) &&
    binding.outputPolicy.reasoningBudgetTokens > 0
  ) {
    return {
      budgetTokens: binding.outputPolicy.reasoningBudgetTokens,
      addedByAnthropicSdk: true,
    };
  }

  return { budgetTokens: 0, addedByAnthropicSdk: false };
}

/**
 * Resolves the provider `maxOutputTokens` for a binding (ADR-0116 K4 & K5):
 * - Role/scenario default ceilings prevent sending 384k on casual/sidecar turns:
 *   `worker`/`creation` -> `min(modelMax, 131_072)`, `dialogue`/`main_turn`/`verifier` ->
 *   `min(modelMax, 32_768)`, `sidecar`/`quick`/`steward` -> `min(modelMax, 8_192)` while
 *   keeping `maxOutputTokens > thinkingBudget` whenever budget thinking is active.
 * - For Anthropic budget thinking (`thinking: { type: 'enabled', budgetTokens }`), `@ai-sdk/anthropic`
 *   adds `budgetTokens` on top of `maxOutputTokens` when building wire `max_tokens`. Do NOT
 *   double-add `budgetTokens` here; return visible tokens bounded to `modelMax - budgetTokens`.
 */
export function resolveMaxOutputTokensForBinding(
  binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'> & {
    readonly scenario?: ModelScenario | null | undefined;
  },
  requestedMaxOutputTokens?: number | undefined,
  context?: OutputBudgetContext,
): number {
  const policy = binding.outputPolicy;
  const modelMax = Math.max(1, Math.floor(policy.modelMaxOutputTokens));
  const { budgetTokens, addedByAnthropicSdk } = resolveActiveThinkingBudgetTokens(
    binding,
    context?.providerOptions,
  );

  if (requestedMaxOutputTokens !== undefined && Number.isFinite(requestedMaxOutputTokens)) {
    const visible = Math.max(1, Math.floor(requestedMaxOutputTokens));
    if (!policy.reasoningEnabled) {
      return visible;
    }
    if (addedByAnthropicSdk) {
      // `@ai-sdk/anthropic` adds `budgetTokens` to `maxOutputTokens` on the wire; return
      // visible output tokens without double-adding, clamped to leave room under modelMax.
      const maxVisibleForModel = Math.max(1, modelMax - budgetTokens);
      return Math.min(visible, maxVisibleForModel);
    }
    const required = visible + policy.reasoningBudgetTokens;
    if (policy.reasoningLevel === 'default') {
      return Math.max(1, Math.floor(Math.min(modelMax, MAX_DEFAULT_OUTPUT_TOKENS, required)));
    }
    return Math.max(1, Math.floor(Math.min(modelMax, required)));
  }

  const roleCeiling = defaultOutputCeilingForContext(binding.scenario, context);
  let target = Math.max(1_024, Math.min(modelMax, roleCeiling));

  if (addedByAnthropicSdk) {
    // Wire `max_tokens` will be `target + budgetTokens`; clamp `target` so the wire sum
    // stays within `modelMax` while keeping `wireMaxTokens > budgetTokens`.
    if (target + budgetTokens > modelMax) {
      target = Math.max(1, modelMax - budgetTokens);
    }
    return Math.max(1, Math.floor(target));
  }

  if (budgetTokens > 0 && target <= budgetTokens) {
    target = Math.min(modelMax, budgetTokens + 1_024);
  }
  return Math.max(1, Math.floor(target));
}

/**
 * Minimum provider `maxOutputTokens` for one step while reasoning is enabled.
 * For Anthropic budget thinking, `@ai-sdk/anthropic` adds `budgetTokens` on top of
 * `maxOutputTokens`, so the minimum `maxOutputTokens` passed to the SDK is the visible allowance.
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
  binding: Pick<ResolvedModelBinding, 'outputPolicy'> & {
    readonly candidate?: ModelRouteCandidate | undefined;
  },
  requestedMaxOutputTokens?: number | undefined,
  visibleOutputCap?: number | undefined,
  context?: Pick<OutputBudgetContext, 'providerOptions'>,
): number {
  if (!binding.outputPolicy.reasoningEnabled) return 1;
  const visible = resolveVisibleOutputTokens(requestedMaxOutputTokens, visibleOutputCap);
  if (binding.outputPolicy.reasoningLevel === 'default') return visible;
  if (binding.candidate) {
    const { budgetTokens, addedByAnthropicSdk } = resolveActiveThinkingBudgetTokens(
      { candidate: binding.candidate, outputPolicy: binding.outputPolicy },
      context?.providerOptions,
    );
    if (addedByAnthropicSdk || budgetTokens <= 0) {
      // Either `@ai-sdk/anthropic` adds `budgetTokens` on top of `maxOutputTokens` on the wire,
      // or the route uses effort-based/adaptive reasoning without a numeric budget_tokens floor.
      return visible;
    }
    return budgetTokens + visible;
  }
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
 * Validates that reasoning budget + visible output fit within the model's output ceiling and
 * step cap. For Anthropic budget thinking (`thinking.type === 'enabled'`), `@ai-sdk/anthropic`
 * adds `budgetTokens` to `maxOutputTokens` on the wire, so `wireMaxTokens = maxOutputTokens + budgetTokens`.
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
  const { budgetTokens, addedByAnthropicSdk } = resolveActiveThinkingBudgetTokens(
    binding,
    providerOptions,
  );
  const visible = resolveVisibleOutputTokens(requestedMaxOutputTokens, visibleOutputCap);

  if (addedByAnthropicSdk && budgetTokens > 0) {
    const modelMax = Math.max(1, Math.floor(binding.outputPolicy.modelMaxOutputTokens));
    if (budgetTokens + visible > modelMax || maxOutputTokens < visible) {
      throw new AiloraError(
        'ERR_LLM_OUTPUT_BUDGET',
        `Model "${binding.candidate.modelId}" cannot fit reasoning budget ${budgetTokens} + visible output ${visible} within model max_tokens ${modelMax}`,
        {
          details: {
            model: binding.candidate.modelId,
            maxOutputTokens,
            modelMaxOutputTokens: modelMax,
            thinkingBudgetTokens: budgetTokens,
            visibleOutputTokens: visible,
          },
        },
      );
    }
    return;
  }

  const minimum = minimumStepOutputTokensForBinding(
    binding,
    requestedMaxOutputTokens,
    visibleOutputCap,
    { providerOptions },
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
  const explicitBudget =
    typeof (thinking as { readonly budgetTokens?: unknown }).budgetTokens === 'number'
      ? (thinking as { readonly budgetTokens: number }).budgetTokens
      : 0;
  if (explicitBudget <= 0) return;
  if (maxOutputTokens < explicitBudget + visible) {
    throw new AiloraError(
      'ERR_LLM_OUTPUT_BUDGET',
      `Model "${binding.candidate.modelId}" cannot fit reasoning budget ${explicitBudget} + visible output ${visible} within max_tokens ${maxOutputTokens}`,
      {
        details: {
          model: binding.candidate.modelId,
          maxOutputTokens,
          thinkingBudgetTokens: explicitBudget,
          visibleOutputTokens: visible,
        },
      },
    );
  }
}
