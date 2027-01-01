import { z } from 'zod';
import {
  BUILTIN_SUBAGENT_TEMPLATES,
  isBuiltinSubagentTemplate,
  type BuiltinSubagentTemplate,
  type SubagentTemplate,
} from './agent.js';

/**
 * ADR-0124 WS3: Shared 2-tier model routing & reasoning-effort contract.
 * - Tier 1 (Main Agent): primary model ref + explicit `reasoning_effort`.
 * - Tier 2 (Subagents): defaults to follow Main (`null` / `'default'`), with optional
 *   unified subagent override AND optional collapsed per-template overrides for the 4 built-in
 *   specialist templates (`research`, `worker`, `browser`, `email`).
 * - Maintenance / background (`steward`, `watch`, `quick`): defaults to follow Main with
 *   ZERO silent downgrade and ZERO hidden `maxOutputTokens` caps.
 */
export const MODEL_ROUTING_REASONING_EFFORTS = [
  'default',
  'off',
  'disabled',
  'enabled',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export const ModelRoutingReasoningEffortSchema = z.enum(MODEL_ROUTING_REASONING_EFFORTS);
export type ModelRoutingReasoningEffort = z.infer<typeof ModelRoutingReasoningEffortSchema>;

export const ModelRefStringSchema = z.string().min(1).max(128);

export const SubagentTemplateModelOverrideSchema = z
  .object({
    /** `null` or omitted inherits the unified subagent override (or Main). */
    modelRef: ModelRefStringSchema.nullable().optional(),
    /** `'default'` or omitted inherits the unified subagent reasoning (or Main). */
    reasoningEffort: ModelRoutingReasoningEffortSchema.optional(),
  })
  .strict();
export type SubagentTemplateModelOverride = z.infer<typeof SubagentTemplateModelOverrideSchema>;

export const SubagentTemplateOverridesMapSchema = z
  .object({
    research: SubagentTemplateModelOverrideSchema.optional(),
    worker: SubagentTemplateModelOverrideSchema.optional(),
    browser: SubagentTemplateModelOverrideSchema.optional(),
    email: SubagentTemplateModelOverrideSchema.optional(),
  })
  .strict();
export type SubagentTemplateOverridesMap = z.infer<typeof SubagentTemplateOverridesMapSchema>;

export const TwoTierModelRoutingSchema = z
  .object({
    /** Tier 1: Main Agent primary model reference (`providerId:modelId` or null when unconfigured). */
    mainModelRef: ModelRefStringSchema.nullable().default(null),
    /** Tier 1: Main Agent explicit reasoning effort (`'default'` defers to model default). */
    mainReasoningEffort: ModelRoutingReasoningEffortSchema.optional(),
    /** Tier 2: Optional unified subagent model override (`null`/omitted = follow Main). */
    subagentDefaultModelRef: ModelRefStringSchema.nullable().optional(),
    /** Tier 2: Optional unified subagent reasoning override (`'default'`/omitted = follow Main). */
    subagentDefaultReasoningEffort: ModelRoutingReasoningEffortSchema.optional(),
    /** Tier 2 (collapsed L2 Disclosure): Optional per-template overrides for built-in templates. */
    templateOverrides: SubagentTemplateOverridesMapSchema.optional(),
  })
  .strict();
export type TwoTierModelRouting = z.infer<typeof TwoTierModelRoutingSchema>;

export type ModelRoutingTarget =
  | { readonly role: 'main' }
  | { readonly role: 'maintenance' }
  | {
      readonly role: 'subagent';
      readonly template?: SubagentTemplate | undefined;
      readonly baseTemplate?: BuiltinSubagentTemplate | undefined;
    };

export interface ResolvedTwoTierModelSelection {
  readonly modelRef: string | null;
  readonly reasoningEffort: ModelRoutingReasoningEffort;
  readonly source: 'main' | 'subagent_default' | 'template_override';
  readonly inheritedFromMain: boolean;
}

function resolveBuiltinOverrideKey(
  template?: SubagentTemplate,
  baseTemplate?: BuiltinSubagentTemplate,
): BuiltinSubagentTemplate | undefined {
  if (template && isBuiltinSubagentTemplate(template)) return template;
  if (baseTemplate && (BUILTIN_SUBAGENT_TEMPLATES as readonly string[]).includes(baseTemplate)) {
    return baseTemplate;
  }
  return undefined;
}

/**
 * Deterministically resolves the effective model reference and `reasoning_effort` under
 * ADR-0124's 2-tier configuration (zero silent downgrade):
 * - `main` & `maintenance`: strictly use Tier 1 Main model + Main reasoning effort.
 * - `subagent`: per-template override -> unified subagent override -> Tier 1 Main.
 */
export function resolveTwoTierModelSelection(
  routing: TwoTierModelRouting,
  target: ModelRoutingTarget,
): ResolvedTwoTierModelSelection {
  const mainModelRef = routing.mainModelRef ?? null;
  const mainReasoning: ModelRoutingReasoningEffort = routing.mainReasoningEffort ?? 'default';

  if (target.role === 'main' || target.role === 'maintenance') {
    return {
      modelRef: mainModelRef,
      reasoningEffort: mainReasoning,
      source: 'main',
      inheritedFromMain: true,
    };
  }

  const templateKey = resolveBuiltinOverrideKey(target.template, target.baseTemplate);
  const templateOverride = templateKey ? routing.templateOverrides?.[templateKey] : undefined;

  const subagentDefaultModel = routing.subagentDefaultModelRef ?? null;
  const subagentDefaultReasoning =
    routing.subagentDefaultReasoningEffort && routing.subagentDefaultReasoningEffort !== 'default'
      ? routing.subagentDefaultReasoningEffort
      : undefined;

  const templateModel = templateOverride?.modelRef ?? null;
  const templateReasoning =
    templateOverride?.reasoningEffort && templateOverride.reasoningEffort !== 'default'
      ? templateOverride.reasoningEffort
      : undefined;

  if (templateModel || templateReasoning) {
    return {
      modelRef: templateModel ?? subagentDefaultModel ?? mainModelRef,
      reasoningEffort: templateReasoning ?? subagentDefaultReasoning ?? mainReasoning,
      source: 'template_override',
      inheritedFromMain: false,
    };
  }

  if (subagentDefaultModel || subagentDefaultReasoning) {
    return {
      modelRef: subagentDefaultModel ?? mainModelRef,
      reasoningEffort: subagentDefaultReasoning ?? mainReasoning,
      source: 'subagent_default',
      inheritedFromMain: false,
    };
  }

  return {
    modelRef: mainModelRef,
    reasoningEffort: mainReasoning,
    source: 'main',
    inheritedFromMain: true,
  };
}
