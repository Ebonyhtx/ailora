import {
  canonicalizeReasoningLevel,
  isOffReasoningLevel,
  resolveReasoningBudgetTokens,
  type ExplicitReasoningLevel,
} from '@ailora/model-option-map';
import { AiloraError } from '@ailora/protocol';
import {
  inferModelCapabilities,
  type ModelRouteCandidate,
  type ModelScenario,
  type ReasoningEffort,
} from './catalog.js';

export type ReasoningSource = 'scenario_explicit' | 'model_default' | 'economy' | 'none';

export interface BindingOutputPolicy {
  /**
   * True when reasoning may consume output: an explicit non-off level, or model-default on a
   * model that declares reasoning levels (provider-default thinking may still run).
   */
  readonly reasoningEnabled: boolean;
  readonly reasoningLevel: ReasoningEffort;
  /** Configured/inferred model output ceiling used for reasoning-enabled requests. */
  readonly modelMaxOutputTokens: number;
  /** Reasoning headroom added on top of caller-requested visible output. */
  readonly reasoningBudgetTokens: number;
}

export interface ResolvedModelBinding {
  readonly scenario: ModelScenario | null;
  readonly candidate: ModelRouteCandidate;
  readonly reasoningLevel: ReasoningEffort;
  readonly declaredLevels: readonly ExplicitReasoningLevel[];
  readonly reasoningSource: ReasoningSource;
  readonly outputPolicy: BindingOutputPolicy;
}

export type ScenarioReasoningMap =
  { readonly [K in ModelScenario]?: ReasoningEffort | undefined } | undefined;

function inferredMetaFor(candidate: ModelRouteCandidate) {
  return inferModelCapabilities(candidate);
}

/**
 * Resolves the user's explicit reasoning selection for a scenario.
 * ADR-0116 (K5): `quick` is strictly decoupled from `steward`/`watch` so sidecar/quick
 * calls default to economic low/minimal/off reasoning instead of inheriting steward thinking.
 */
export function scenarioRequestedReasoning(
  scenario: ModelScenario,
  scenarioReasoning: ScenarioReasoningMap,
): { readonly explicit: boolean; readonly level: ReasoningEffort | undefined } {
  if (scenario === 'quick') {
    const value = scenarioReasoning?.quick;
    if (value === undefined || value === 'default') {
      return { explicit: false, level: undefined };
    }
    return { explicit: true, level: value };
  }
  if (scenario === 'watch' || scenario === 'steward') {
    const direct = scenarioReasoning?.[scenario];
    if (direct !== undefined) {
      return { explicit: direct !== 'default', level: direct };
    }
    const siblingKey = scenario === 'watch' ? 'steward' : 'watch';
    const sibling = scenarioReasoning?.[siblingKey];
    if (sibling !== undefined) {
      return { explicit: sibling !== 'default', level: sibling };
    }
    return { explicit: false, level: undefined };
  }
  const value = scenarioReasoning?.[scenario];
  if (value === undefined || value === 'default') return { explicit: false, level: undefined };
  return { explicit: true, level: value };
}

function invalidModelDefaultError(
  candidate: ModelRouteCandidate,
  level: ReasoningEffort,
  levels: readonly ExplicitReasoningLevel[],
): AiloraError {
  return new AiloraError(
    'ERR_LLM_INVALID',
    `Model "${candidate.modelId}" declares default reasoning level "${level}" but its effective levels are [${levels.join(', ')}]`,
  );
}

function buildBinding(params: {
  readonly candidate: ModelRouteCandidate;
  readonly scenario: ModelScenario | null;
  readonly level: ReasoningEffort;
  readonly declaredLevels: readonly ExplicitReasoningLevel[];
  readonly modelMaxOutputTokens: number;
  readonly source: ReasoningSource;
}): ResolvedModelBinding {
  const { candidate, scenario, level, declaredLevels, modelMaxOutputTokens, source } = params;
  // Model-default on a reasoning-capable model may still run provider-default thinking even
  // though no explicit reasoning field is sent; reserve output headroom for that case while
  // off/disabled aliases and non-reasoning models keep the compact caps.
  const declaresReasoning = declaredLevels.some((declared) => !isOffReasoningLevel(declared));
  const reasoningEnabled = level === 'default' ? declaresReasoning : !isOffReasoningLevel(level);
  return {
    scenario,
    candidate: { ...candidate, reasoningEffort: level },
    reasoningLevel: level,
    declaredLevels,
    reasoningSource: source,
    outputPolicy: {
      reasoningEnabled,
      reasoningLevel: level,
      modelMaxOutputTokens,
      reasoningBudgetTokens: reasoningEnabled
        ? resolveReasoningBudgetTokens(level).anthropicBudget
        : 0,
    },
  };
}

/**
 * Resolves one candidate for a scenario. Returns null when an explicit user reasoning level
 * is not declared by that candidate, so fallback can skip it without downgrading the choice.
 * Throws when a stored model default is corrupt (fail closed).
 */
export function resolveBindingForCandidate(
  candidate: ModelRouteCandidate,
  scenario: ModelScenario | null,
  scenarioReasoning: ScenarioReasoningMap = undefined,
): ResolvedModelBinding | null {
  const meta = inferredMetaFor(candidate);
  const declaredLevels = meta.reasoningLevels;
  const modelMaxOutputTokens = meta.maxOutputTokens;
  const requested =
    scenario !== null ? scenarioRequestedReasoning(scenario, scenarioReasoning) : undefined;

  if (requested?.explicit && requested.level !== undefined) {
    const canonical = canonicalizeReasoningLevel(requested.level, declaredLevels);
    if (canonical === undefined) return null;
    return buildBinding({
      candidate,
      scenario,
      level: canonical,
      declaredLevels,
      modelMaxOutputTokens,
      source: 'scenario_explicit',
    });
  }

  // ADR-0123 Pillar B: 100% user-authoritative model & `reasoning_effort` honesty —
  // zero silent lightweight/economy downgrade. Every scenario (dialogue, creation, steward,
  // watch, quick) honors the user's explicit scenario reasoning or the configured model's
  // own `reasoningEffort` setting.
  const modelDefault = candidate.reasoningEffort;
  if (modelDefault !== undefined && modelDefault !== 'default') {
    const canonical = canonicalizeReasoningLevel(modelDefault, declaredLevels);
    if (canonical === undefined) {
      throw invalidModelDefaultError(candidate, modelDefault, declaredLevels);
    }
    return buildBinding({
      candidate,
      scenario,
      level: canonical,
      declaredLevels,
      modelMaxOutputTokens,
      source: 'model_default',
    });
  }

  return buildBinding({
    candidate,
    scenario,
    level: 'default',
    declaredLevels,
    modelMaxOutputTokens,
    source: 'none',
  });
}

export function resolveScenarioBindings(params: {
  readonly scenario: ModelScenario;
  readonly candidates: readonly ModelRouteCandidate[];
  readonly scenarioReasoning?: ScenarioReasoningMap;
}): readonly ResolvedModelBinding[] {
  const { scenario, candidates, scenarioReasoning } = params;
  const requested = scenarioRequestedReasoning(scenario, scenarioReasoning);
  const bindings: ResolvedModelBinding[] = [];
  for (const candidate of candidates) {
    const binding = resolveBindingForCandidate(candidate, scenario, scenarioReasoning);
    if (binding !== null) bindings.push(binding);
  }
  if (bindings.length === 0) {
    if (requested.explicit) {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        `No configured model route for scenario "${scenario}" declares reasoning level "${requested.level}"`,
      );
    }
    throw new AiloraError(
      'ERR_LLM_INVALID',
      `No configured model route could resolve a valid reasoning binding for scenario "${scenario}"`,
    );
  }
  return bindings;
}

export function resolveTierBindings(
  candidates: readonly ModelRouteCandidate[],
): readonly ResolvedModelBinding[] {
  const bindings: ResolvedModelBinding[] = [];
  for (const candidate of candidates) {
    const binding = resolveBindingForCandidate(candidate, null);
    if (binding !== null) bindings.push(binding);
  }
  if (bindings.length === 0) {
    throw new AiloraError('ERR_LLM_INVALID', 'No configured model route could resolve a binding');
  }
  return bindings;
}

/**
 * ADR-0124 WS3: Resolves a single candidate using an explicit 2-tier resolved reasoning effort
 * (`resolveTwoTierModelSelection`) with zero silent downgrade:
 * - Explicit non-`'default'` levels MUST be declared by the candidate (returns `null` to skip).
 * - `'default'` or omitted honors the candidate's own configured `reasoningEffort` (fail-closed if corrupt).
 */
export function resolveBindingWithExplicitReasoning(
  candidate: ModelRouteCandidate,
  scenario: ModelScenario | null,
  explicitReasoningEffort?: ReasoningEffort | undefined,
): ResolvedModelBinding | null {
  const meta = inferredMetaFor(candidate);
  const declaredLevels = meta.reasoningLevels;
  const modelMaxOutputTokens = meta.maxOutputTokens;

  if (explicitReasoningEffort !== undefined && explicitReasoningEffort !== 'default') {
    const canonical = canonicalizeReasoningLevel(explicitReasoningEffort, declaredLevels);
    if (canonical === undefined) return null;
    return buildBinding({
      candidate,
      scenario,
      level: canonical,
      declaredLevels,
      modelMaxOutputTokens,
      source: 'scenario_explicit',
    });
  }

  const modelDefault = candidate.reasoningEffort;
  if (modelDefault !== undefined && modelDefault !== 'default') {
    const canonical = canonicalizeReasoningLevel(modelDefault, declaredLevels);
    if (canonical === undefined) {
      throw invalidModelDefaultError(candidate, modelDefault, declaredLevels);
    }
    return buildBinding({
      candidate,
      scenario,
      level: canonical,
      declaredLevels,
      modelMaxOutputTokens,
      source: 'model_default',
    });
  }

  return buildBinding({
    candidate,
    scenario,
    level: 'default',
    declaredLevels,
    modelMaxOutputTokens,
    source: 'none',
  });
}

export function resolveExplicitReasoningBindings(params: {
  readonly scenario: ModelScenario | null;
  readonly candidates: readonly ModelRouteCandidate[];
  readonly explicitReasoningEffort?: ReasoningEffort | undefined;
  readonly label?: string | undefined;
}): readonly ResolvedModelBinding[] {
  const { scenario, candidates, explicitReasoningEffort, label } = params;
  const bindings: ResolvedModelBinding[] = [];
  for (const candidate of candidates) {
    const binding = resolveBindingWithExplicitReasoning(
      candidate,
      scenario,
      explicitReasoningEffort,
    );
    if (binding !== null) bindings.push(binding);
  }
  if (bindings.length === 0) {
    const targetLabel = label ?? scenario ?? 'active';
    if (explicitReasoningEffort !== undefined && explicitReasoningEffort !== 'default') {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        `No configured model route for "${targetLabel}" declares reasoning level "${explicitReasoningEffort}"`,
      );
    }
    throw new AiloraError(
      'ERR_LLM_INVALID',
      `No configured model route could resolve a valid reasoning binding for "${targetLabel}"`,
    );
  }
  return bindings;
}
