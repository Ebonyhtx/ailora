import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  AiloraError,
  BUILTIN_SUBAGENT_TEMPLATES,
  CredentialHandleSchema,
  SubagentTemplateOverridesMapSchema,
  TwoTierModelRoutingSchema,
  safeJsonParse,
  type BuiltinSubagentTemplate,
  type SubagentTemplateOverridesMap,
  type TwoTierModelRouting,
} from '@ailora/protocol';
import {
  BUNDLED_CATALOG,
  canonicalizeReasoningLevel,
  resolveModelMeta,
  type ExplicitReasoningLevel,
} from '@ailora/model-option-map';
import { SYSTEM_META_KEYS } from '../config/system-meta.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { scenarioRequestedReasoning } from './model-binding.js';
import {
  assertCandidateEndpointSafe,
  type ApiProtocol,
  type ModelCapabilities,
  type ModelKind,
  type ModelRouteCandidate,
  type ModelTier,
  type ReasoningEffort,
  type TierCatalog,
} from './catalog.js';

export const CATALOG_META_KEY = SYSTEM_META_KEYS.llmCatalog;
export const MODEL_PROFILES_META_KEY = SYSTEM_META_KEYS.llmProfiles;
export const PROVIDERS_V2_META_KEY = SYSTEM_META_KEYS.llmProvidersV2;

export const ReasoningEffortSchema = z.enum([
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
]);
export const ExplicitReasoningLevelSchema = z.enum([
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
]);
export const StoredReasoningLevelsSchema = z
  .array(z.union([ExplicitReasoningLevelSchema, z.literal('default')]))
  .max(12)
  .transform((levels) =>
    levels.filter((level): level is ExplicitReasoningLevel => level !== 'default'),
  )
  .optional();
export const ApiProtocolSchema = z.enum([
  'openai_responses',
  'openai_chat',
  'anthropic_messages',
  'google_genai',
]);
export const ModelKindSchema = z.enum(['chat', 'embedding', 'image', 'video']);
export const ModelCapabilitiesSchema = z
  .object({
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    audio: z.boolean().optional(),
    video: z.boolean().optional(),
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    imageGen: z.boolean().optional(),
    videoGen: z.boolean().optional(),
    promptCaching: z.boolean().optional(),
    structuredOutput: z.boolean().optional(),
    nativeWebSearch: z.boolean().optional(),
    midConversationSystem: z.boolean().optional(),
  })
  .strict();

export const ModelRouteCandidateSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    templateId: z.string().min(1).max(64).optional(),
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
    apiProtocol: ApiProtocolSchema.optional(),
    modelKind: ModelKindSchema.optional(),
    contextWindow: z.number().int().min(1024).max(4_000_000).optional(),
    maxOutputTokens: z.number().int().min(128).max(4_000_000).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    reasoningLevels: StoredReasoningLevelsSchema,
    reasoningParamMap: z.string().max(4000).optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
    responseHeaderTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamChunkIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.provider === 'openai_compatible' && !val.baseUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: 'openai_compatible requires an explicit baseUrl',
      });
    }
  });

export const TierCatalogSchema = z
  .object({
    fast_cheap: z.array(ModelRouteCandidateSchema).optional(),
    balanced: z.array(ModelRouteCandidateSchema).optional(),
    deep: z.array(ModelRouteCandidateSchema).optional(),
    embedding: z.array(ModelRouteCandidateSchema).optional(),
  })
  .strict();

export const ModelProfileSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(80),
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    templateId: z.string().min(1).max(64).optional(),
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
    apiProtocol: ApiProtocolSchema.optional(),
    modelKind: ModelKindSchema.optional(),
    contextWindow: z.number().int().min(1024).max(4_000_000).optional(),
    maxOutputTokens: z.number().int().min(128).max(4_000_000).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    reasoningLevels: StoredReasoningLevelsSchema,
    reasoningParamMap: z.string().max(4000).optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
    responseHeaderTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamChunkIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.provider === 'openai_compatible' && !val.baseUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: 'openai_compatible profile requires an explicit baseUrl',
      });
    }
  });

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const ScenarioAssignmentsSchema = z
  .object({
    dialogue: z.string().min(1).max(64).nullable().optional(),
    creation: z.string().min(1).max(64).nullable().optional(),
    steward: z.string().min(1).max(64).nullable().optional(),
    watch: z.string().min(1).max(64).nullable().optional(),
    quick: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

export const ScenarioReasoningSchema = z
  .object({
    dialogue: ReasoningEffortSchema.optional(),
    creation: ReasoningEffortSchema.optional(),
    steward: ReasoningEffortSchema.optional(),
    watch: ReasoningEffortSchema.optional(),
    quick: ReasoningEffortSchema.optional(),
  })
  .strict();

export const MediaGenerationConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    profileId: z.string().min(1).max(64).optional(),
    provider: z.enum(['openai', 'openai_compatible']).default('openai_compatible'),
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
  })
  .strict();

export type MediaGenerationConfig = z.infer<typeof MediaGenerationConfigSchema>;

export const ModelStudioConfigSchema = z
  .object({
    profiles: z.array(ModelProfileSchema).max(32),
    defaultProfileId: z.string().min(1).max(64).nullable(),
    assignments: ScenarioAssignmentsSchema,
    scenarioReasoning: ScenarioReasoningSchema.optional(),
    mediaGeneration: MediaGenerationConfigSchema.nullable().optional(),
  })
  .strict();

export type ModelStudioConfig = z.infer<typeof ModelStudioConfigSchema>;

// V2 Provider-first Configuration Model (llm_providers_v2)
export const ModelEntryV2Schema = z
  .object({
    id: z.string().min(1).max(64),
    modelId: z.string().min(1).max(160),
    label: z.string().min(1).max(80).optional(),
    kind: ModelKindSchema.default('chat'),
    smartConfig: z.boolean().optional(),
    contextWindow: z.number().int().min(1024).max(4_000_000).optional(),
    maxOutputTokens: z.number().int().min(128).max(4_000_000).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    reasoningLevels: StoredReasoningLevelsSchema,
    reasoningParamMap: z.string().max(4000).optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
    responseHeaderTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamChunkIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

export type ModelEntryV2 = z.infer<typeof ModelEntryV2Schema>;

export const ProviderEntryV2Schema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(80),
    templateId: z.string().min(1).max(64).optional(),
    providerKind: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    apiProtocol: ApiProtocolSchema,
    baseUrl: z.string().url().optional(),
    credentialHandle: CredentialHandleSchema,
    allowPrivateHost: z.boolean().optional(),
    responseHeaderTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    streamChunkIdleTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
    enabled: z.boolean().default(true),
    models: z.array(ModelEntryV2Schema).max(64),
  })
  .strict();

export type ProviderEntryV2 = z.infer<typeof ProviderEntryV2Schema>;

export const LayerAssignmentsV2Schema = z
  .object({
    primaryModelRef: z.string().min(1).max(128).nullable().default(null),
    lightweightModelRef: z.string().min(1).max(128).nullable().optional(),
    dialogue: z.string().min(1).max(128).nullable().optional(),
    worker: z.string().min(1).max(128).nullable().optional(),
    router: z.string().min(1).max(128).nullable().optional(),
    watch: z.string().min(1).max(128).nullable().optional(),
    attention: z.string().min(1).max(128).nullable().optional(),
    quick: z.string().min(1).max(128).nullable().optional(),
    media: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();

const ProvidersConfigV2BaseSchema = z
  .object({
    version: z.literal(2).default(2),
    providers: z.array(ProviderEntryV2Schema).max(32),
    assignments: LayerAssignmentsV2Schema,
    scenarioReasoning: ScenarioReasoningSchema.optional(),
    /** ADR-0124 WS3: Optional per-template model/reasoning overrides for built-in subagent templates. */
    subagentTemplateOverrides: SubagentTemplateOverridesMapSchema.optional(),
    /** Canonical media-generation settings; null/omitted means none configured. */
    mediaGeneration: MediaGenerationConfigSchema.nullable().optional(),
  })
  .strict();

export const ProvidersConfigV2Schema = ProvidersConfigV2BaseSchema.superRefine((val, ctx) => {
  const providerIds = new Set<string>();
  const modelIds = new Set<string>();
  for (const [pi, prv] of val.providers.entries()) {
    if (providerIds.has(prv.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providers', pi, 'id'],
        message: `Duplicate provider id "${prv.id}"`,
      });
    }
    providerIds.add(prv.id);
    for (const [mi, mdl] of prv.models.entries()) {
      if (modelIds.has(mdl.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['providers', pi, 'models', mi, 'id'],
          message: `Duplicate model id "${mdl.id}"`,
        });
      }
      modelIds.add(mdl.id);
    }
  }
});

export type ProvidersConfigV2 = z.infer<typeof ProvidersConfigV2Schema>;

function normalizeCapabilities(
  caps: z.input<typeof ModelCapabilitiesSchema> | undefined,
): ModelCapabilities | undefined {
  if (!caps) return undefined;
  return {
    ...(caps.vision !== undefined ? { vision: caps.vision } : {}),
    ...(caps.pdf !== undefined ? { pdf: caps.pdf } : {}),
    ...(caps.audio !== undefined ? { audio: caps.audio } : {}),
    ...(caps.video !== undefined ? { video: caps.video } : {}),
    ...(caps.tools !== undefined ? { tools: caps.tools } : {}),
    ...(caps.reasoning !== undefined ? { reasoning: caps.reasoning } : {}),
    ...(caps.imageGen !== undefined ? { imageGen: caps.imageGen } : {}),
    ...(caps.videoGen !== undefined ? { videoGen: caps.videoGen } : {}),
    ...(caps.promptCaching !== undefined ? { promptCaching: caps.promptCaching } : {}),
    ...(caps.structuredOutput !== undefined ? { structuredOutput: caps.structuredOutput } : {}),
    ...(caps.nativeWebSearch !== undefined ? { nativeWebSearch: caps.nativeWebSearch } : {}),
    ...(caps.midConversationSystem !== undefined
      ? { midConversationSystem: caps.midConversationSystem }
      : {}),
  };
}

function normalizeCandidate(r: z.input<typeof ModelRouteCandidateSchema>): ModelRouteCandidate {
  const normalizedCaps = normalizeCapabilities(r.capabilities);
  return {
    provider: r.provider,
    modelId: r.modelId,
    credentialHandle: r.credentialHandle,
    inputCostPer1M: r.inputCostPer1M ?? 0,
    outputCostPer1M: r.outputCostPer1M ?? 0,
    ...(r.templateId !== undefined ? { templateId: r.templateId } : {}),
    ...(r.baseUrl !== undefined ? { baseUrl: r.baseUrl } : {}),
    ...(r.allowPrivateHost !== undefined ? { allowPrivateHost: r.allowPrivateHost } : {}),
    ...(r.apiProtocol !== undefined ? { apiProtocol: r.apiProtocol as ApiProtocol } : {}),
    ...(r.modelKind !== undefined ? { modelKind: r.modelKind as ModelKind } : {}),
    ...(r.contextWindow !== undefined ? { contextWindow: r.contextWindow } : {}),
    ...(r.maxOutputTokens !== undefined ? { maxOutputTokens: r.maxOutputTokens } : {}),
    ...(normalizedCaps !== undefined ? { capabilities: normalizedCaps } : {}),
    ...(r.reasoningEffort !== undefined
      ? { reasoningEffort: r.reasoningEffort as ReasoningEffort }
      : {}),
    ...(r.reasoningLevels !== undefined
      ? { reasoningLevels: r.reasoningLevels as readonly ExplicitReasoningLevel[] }
      : {}),
    ...(r.reasoningParamMap !== undefined ? { reasoningParamMap: r.reasoningParamMap } : {}),
    ...(r.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: r.cacheReadCostPer1M } : {}),
    ...(r.cacheWriteCostPer1M !== undefined ? { cacheWriteCostPer1M: r.cacheWriteCostPer1M } : {}),
    ...(r.responseHeaderTimeoutMs !== undefined
      ? { responseHeaderTimeoutMs: r.responseHeaderTimeoutMs }
      : {}),
    ...(r.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: r.streamIdleTimeoutMs } : {}),
    ...(r.streamChunkIdleTimeoutMs !== undefined
      ? { streamChunkIdleTimeoutMs: r.streamChunkIdleTimeoutMs }
      : {}),
  };
}

function normalizeCatalog(raw: z.input<typeof TierCatalogSchema>): TierCatalog {
  const result: Partial<Record<ModelTier, readonly ModelRouteCandidate[] | undefined>> = {};
  for (const tier of ['fast_cheap', 'balanced', 'deep', 'embedding'] as const) {
    const routes = raw[tier];
    if (routes !== undefined) {
      result[tier] = routes.map(normalizeCandidate);
    }
  }
  return result;
}

export function profileToCandidate(profile: ModelProfile): ModelRouteCandidate {
  return normalizeCandidate(profile);
}

function profileFromCandidate(
  c: ModelRouteCandidate,
  fallbackLabel: string,
  forceEmbedding: boolean,
): Omit<ModelProfile, 'id'> {
  const modelKind = c.modelKind ?? (forceEmbedding ? 'embedding' : undefined);
  return {
    name: c.modelId || fallbackLabel,
    provider: c.provider,
    modelId: c.modelId,
    credentialHandle: c.credentialHandle,
    inputCostPer1M: c.inputCostPer1M ?? 0,
    outputCostPer1M: c.outputCostPer1M ?? 0,
    reasoningEffort: c.reasoningEffort ?? 'default',
    ...(c.reasoningLevels !== undefined ? { reasoningLevels: [...c.reasoningLevels] } : {}),
    ...(c.reasoningParamMap !== undefined ? { reasoningParamMap: c.reasoningParamMap } : {}),
    ...(c.templateId !== undefined ? { templateId: c.templateId } : {}),
    ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
    ...(c.allowPrivateHost !== undefined ? { allowPrivateHost: c.allowPrivateHost } : {}),
    ...(c.apiProtocol !== undefined ? { apiProtocol: c.apiProtocol } : {}),
    ...(modelKind !== undefined ? { modelKind } : {}),
    ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
    ...(c.maxOutputTokens !== undefined ? { maxOutputTokens: c.maxOutputTokens } : {}),
    ...(c.capabilities !== undefined ? { capabilities: c.capabilities } : {}),
    ...(c.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: c.cacheReadCostPer1M } : {}),
    ...(c.cacheWriteCostPer1M !== undefined ? { cacheWriteCostPer1M: c.cacheWriteCostPer1M } : {}),
    ...(c.responseHeaderTimeoutMs !== undefined
      ? { responseHeaderTimeoutMs: c.responseHeaderTimeoutMs }
      : {}),
    ...(c.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: c.streamIdleTimeoutMs } : {}),
    ...(c.streamChunkIdleTimeoutMs !== undefined
      ? { streamChunkIdleTimeoutMs: c.streamChunkIdleTimeoutMs }
      : {}),
  };
}

export function synthesizeStudioFromCatalog(catalog: TierCatalog): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const keyToId = new Map<string, string>();
  const tierFirstId: Partial<Record<ModelTier, string>> = {};

  const register = (c: ModelRouteCandidate, fallbackLabel: string, tier: ModelTier): string => {
    const base = profileFromCandidate(c, fallbackLabel, tier === 'embedding');
    // Preserve tier-specific reasoning/cost/capability overrides: only collapse candidates
    // whose full derived profile is byte-identical (e.g. quick-setup's same model in 3 tiers).
    const sig = JSON.stringify(base);
    const existing = keyToId.get(sig);
    if (existing) return existing;
    const id = `prof_${profiles.length + 1}`;
    keyToId.set(sig, id);
    profiles.push({ id, ...base });
    return id;
  };

  const tiers: readonly { readonly tier: ModelTier; readonly label: string }[] = [
    { tier: 'balanced', label: '日常对话模型' },
    { tier: 'deep', label: '深度创作模型' },
    { tier: 'fast_cheap', label: '轻快整理模型' },
    { tier: 'embedding', label: '嵌入模型' },
  ];
  for (const { tier, label } of tiers) {
    for (const c of catalog[tier] ?? []) {
      const id = register(c, label, tier);
      if (!tierFirstId[tier]) tierFirstId[tier] = id;
    }
  }

  const balancedId = tierFirstId.balanced ?? null;
  const deepId = tierFirstId.deep ?? null;
  const fastId = tierFirstId.fast_cheap ?? null;
  const embeddingId = tierFirstId.embedding ?? null;
  const defaultProfileId = balancedId ?? deepId ?? fastId ?? embeddingId ?? profiles[0]?.id ?? null;

  return {
    profiles,
    defaultProfileId,
    assignments: {
      dialogue: balancedId ?? defaultProfileId,
      creation: deepId ?? defaultProfileId,
      steward: fastId ?? defaultProfileId,
      watch: fastId ?? balancedId ?? defaultProfileId,
      quick: fastId ?? defaultProfileId,
    },
    mediaGeneration: null,
  };
}

export function compileStudioToCatalog(studio: ModelStudioConfig): TierCatalog {
  if (studio.profiles.length === 0) return {};
  const embeddingProfiles = studio.profiles.filter((p) => p.modelKind === 'embedding');
  // Only conversational models may enter chat tier candidate lists; media/image/embedding
  // models are projected through their own fields (mediaGeneration / embedding tier).
  const chatProfiles = studio.profiles.filter(
    (p) => p.modelKind === undefined || p.modelKind === 'chat',
  );
  if (chatProfiles.length === 0) {
    return embeddingProfiles.length > 0
      ? { embedding: embeddingProfiles.map(profileToCandidate) }
      : {};
  }
  const byId = new Map(chatProfiles.map((p) => [p.id, p]));
  const fallback =
    (studio.defaultProfileId ? byId.get(studio.defaultProfileId) : undefined) ?? chatProfiles[0]!;

  const pickList = (
    primaryId: string | null | undefined,
    secondaryId?: string | null,
  ): ModelRouteCandidate[] => {
    const ordered: ModelProfile[] = [];
    const seen = new Set<string>();
    const add = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      const found = byId.get(id);
      if (found) {
        seen.add(found.id);
        ordered.push(found);
      }
    };
    add(primaryId);
    add(secondaryId);
    add(studio.defaultProfileId);
    add(fallback.id);
    for (const p of chatProfiles) {
      add(p.id);
    }
    return ordered.map(profileToCandidate);
  };

  const compiled: TierCatalog = {
    balanced: pickList(studio.assignments.dialogue, studio.defaultProfileId),
    deep: pickList(studio.assignments.creation, studio.assignments.dialogue),
    fast_cheap: pickList(
      studio.assignments.quick ?? studio.assignments.steward,
      studio.assignments.watch,
    ),
    ...(embeddingProfiles.length > 0
      ? { embedding: embeddingProfiles.map(profileToCandidate) }
      : {}),
  };
  return compiled;
}

function defaultProtocolForProvider(p: ModelProfile['provider']): ApiProtocol {
  switch (p) {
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

function providerDisplayName(
  provider: string,
  baseUrl: string | undefined,
  fallback: string,
): string {
  if (!baseUrl) return provider;
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return fallback;
  }
}

export function synthesizeProvidersV2FromStudio(studio: ModelStudioConfig): ProvidersConfigV2 {
  const providers: ProviderEntryV2[] = [];
  const providerBySig = new Map<string, ProviderEntryV2>();
  const refByProfileId = new Map<string, string>();
  const usedProviderIds = new Set<string>();

  const nextProviderId = (): string => {
    let n = providers.length + 1;
    while (usedProviderIds.has(`prv_${n}`)) n += 1;
    const id = `prv_${n}`;
    usedProviderIds.add(id);
    return id;
  };

  const ensureProvider = (spec: {
    readonly name: string;
    readonly providerKind: ProviderEntryV2['providerKind'];
    readonly apiProtocol: ApiProtocol;
    readonly baseUrl?: string | undefined;
    readonly credentialHandle: string;
    readonly templateId?: string | undefined;
    readonly allowPrivateHost?: boolean | undefined;
  }): ProviderEntryV2 => {
    const sig = [
      spec.providerKind,
      spec.apiProtocol,
      spec.baseUrl ?? '',
      spec.credentialHandle,
      spec.templateId ?? '',
      spec.allowPrivateHost === undefined ? '' : String(spec.allowPrivateHost),
    ].join('|');
    let grp = providerBySig.get(sig);
    if (!grp) {
      grp = {
        id: nextProviderId(),
        name: spec.name,
        ...(spec.templateId ? { templateId: spec.templateId } : {}),
        providerKind: spec.providerKind,
        apiProtocol: spec.apiProtocol,
        ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
        credentialHandle: spec.credentialHandle,
        ...(spec.allowPrivateHost !== undefined ? { allowPrivateHost: spec.allowPrivateHost } : {}),
        enabled: true,
        models: [],
      };
      providerBySig.set(sig, grp);
      providers.push(grp);
    }
    return grp;
  };

  for (const prof of studio.profiles) {
    const proto = prof.apiProtocol ?? defaultProtocolForProvider(prof.provider);
    const prv = ensureProvider({
      name:
        prof.templateId ??
        (prof.baseUrl
          ? providerDisplayName(prof.provider, prof.baseUrl, prof.name)
          : prof.provider),
      providerKind: prof.provider,
      apiProtocol: proto,
      ...(prof.baseUrl ? { baseUrl: prof.baseUrl } : {}),
      credentialHandle: prof.credentialHandle,
      ...(prof.templateId ? { templateId: prof.templateId } : {}),
      ...(prof.allowPrivateHost !== undefined ? { allowPrivateHost: prof.allowPrivateHost } : {}),
    });

    if (prv.models.some((m) => m.id === prof.id)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Duplicate model profile id "${prof.id}" in provider "${prv.id}"`,
      );
    }
    const modelEntry: ModelEntryV2 = {
      id: prof.id,
      modelId: prof.modelId,
      label: prof.name,
      kind: prof.modelKind ?? 'chat',
      ...(prof.contextWindow !== undefined ? { contextWindow: prof.contextWindow } : {}),
      ...(prof.maxOutputTokens !== undefined ? { maxOutputTokens: prof.maxOutputTokens } : {}),
      ...(prof.capabilities !== undefined ? { capabilities: prof.capabilities } : {}),
      ...(prof.reasoningEffort !== undefined ? { reasoningEffort: prof.reasoningEffort } : {}),
      ...(prof.reasoningLevels !== undefined ? { reasoningLevels: prof.reasoningLevels } : {}),
      ...(prof.reasoningParamMap !== undefined
        ? { reasoningParamMap: prof.reasoningParamMap }
        : {}),
      inputCostPer1M: prof.inputCostPer1M ?? 0,
      outputCostPer1M: prof.outputCostPer1M ?? 0,
      ...(prof.cacheReadCostPer1M !== undefined
        ? { cacheReadCostPer1M: prof.cacheReadCostPer1M }
        : {}),
      ...(prof.cacheWriteCostPer1M !== undefined
        ? { cacheWriteCostPer1M: prof.cacheWriteCostPer1M }
        : {}),
      ...(prof.responseHeaderTimeoutMs !== undefined
        ? { responseHeaderTimeoutMs: prof.responseHeaderTimeoutMs }
        : {}),
      ...(prof.streamIdleTimeoutMs !== undefined
        ? { streamIdleTimeoutMs: prof.streamIdleTimeoutMs }
        : {}),
      ...(prof.streamChunkIdleTimeoutMs !== undefined
        ? { streamChunkIdleTimeoutMs: prof.streamChunkIdleTimeoutMs }
        : {}),
      enabled: true,
    };
    prv.models.push(modelEntry);
    refByProfileId.set(prof.id, `${prv.id}:${modelEntry.id}`);
  }

  const mapRef = (pid: string | null | undefined): string | null =>
    pid ? (refByProfileId.get(pid) ?? null) : null;

  // Preserve media generation losslessly in canonical V2: keep the exact legacy-compatible
  // fields and, when enabled without a linked profile (or with one that does not exist),
  // materialize an image model so assignments.media references a real model entry.
  const media = studio.mediaGeneration;
  let mediaRef: string | null = null;
  if (media && media.enabled) {
    if (media.profileId) {
      const linked = refByProfileId.get(media.profileId);
      if (linked) mediaRef = linked;
    }
    if (!mediaRef) {
      const proto: ApiProtocol = media.provider === 'openai' ? 'openai_responses' : 'openai_chat';
      const prv = ensureProvider({
        name:
          media.provider === 'openai'
            ? 'openai'
            : providerDisplayName(media.provider, media.baseUrl, 'media'),
        providerKind: media.provider,
        apiProtocol: proto,
        ...(media.baseUrl ? { baseUrl: media.baseUrl } : {}),
        credentialHandle: media.credentialHandle,
        ...(media.allowPrivateHost !== undefined
          ? { allowPrivateHost: media.allowPrivateHost }
          : {}),
      });
      let mediaModelId = `media_${media.profileId ?? 'image'}`;
      while (prv.models.some((m) => m.id === mediaModelId)) mediaModelId = `${mediaModelId}_x`;
      const modelEntry: ModelEntryV2 = {
        id: mediaModelId,
        modelId: media.modelId,
        label: 'Media Generation',
        kind: 'image',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        enabled: true,
      };
      prv.models.push(modelEntry);
      mediaRef = `${prv.id}:${mediaModelId}`;
    }
  }

  const mainProfileId = studio.assignments.dialogue ?? studio.defaultProfileId;
  const distinctRef = (pid: string | null | undefined): string | null =>
    pid && pid !== mainProfileId ? mapRef(pid) : null;

  return {
    version: 2,
    providers,
    assignments: {
      primaryModelRef: mapRef(studio.defaultProfileId ?? studio.assignments.dialogue),
      lightweightModelRef: distinctRef(studio.assignments.quick ?? studio.assignments.steward),
      dialogue: mapRef(studio.assignments.dialogue),
      worker: distinctRef(studio.assignments.creation),
      router: distinctRef(studio.assignments.quick),
      watch: distinctRef(studio.assignments.watch),
      attention: distinctRef(studio.assignments.steward),
      quick: distinctRef(studio.assignments.quick),
      media: mediaRef,
    },
    ...(studio.scenarioReasoning ? { scenarioReasoning: studio.scenarioReasoning } : {}),
    ...(studio.mediaGeneration !== undefined ? { mediaGeneration: studio.mediaGeneration } : {}),
  };
}

export function compileProvidersV2ToStudio(v2: ProvidersConfigV2): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const profileIdByRef = new Map<string, string>();

  for (const prv of v2.providers) {
    if (!prv.enabled) continue;
    for (const mdl of prv.models) {
      if (!mdl.enabled) continue;
      const profId = mdl.id;
      const refById = `${prv.id}:${mdl.id}`;
      const refByModelId = `${prv.id}:${mdl.modelId}`;
      profileIdByRef.set(refById, profId);
      if (!profileIdByRef.has(refByModelId)) {
        profileIdByRef.set(refByModelId, profId);
      }
      if (!profileIdByRef.has(mdl.id)) {
        profileIdByRef.set(mdl.id, profId);
      }
      profiles.push({
        id: profId,
        name: mdl.label ?? mdl.modelId,
        provider: prv.providerKind,
        modelId: mdl.modelId,
        credentialHandle: prv.credentialHandle,
        apiProtocol: prv.apiProtocol,
        modelKind: mdl.kind,
        inputCostPer1M: mdl.inputCostPer1M ?? 0,
        outputCostPer1M: mdl.outputCostPer1M ?? 0,
        ...(prv.templateId !== undefined ? { templateId: prv.templateId } : {}),
        ...(prv.baseUrl !== undefined ? { baseUrl: prv.baseUrl } : {}),
        ...(prv.allowPrivateHost !== undefined ? { allowPrivateHost: prv.allowPrivateHost } : {}),
        ...(mdl.contextWindow !== undefined ? { contextWindow: mdl.contextWindow } : {}),
        ...(mdl.maxOutputTokens !== undefined ? { maxOutputTokens: mdl.maxOutputTokens } : {}),
        ...(mdl.capabilities !== undefined ? { capabilities: mdl.capabilities } : {}),
        ...(mdl.reasoningEffort !== undefined ? { reasoningEffort: mdl.reasoningEffort } : {}),
        ...(mdl.reasoningLevels !== undefined ? { reasoningLevels: mdl.reasoningLevels } : {}),
        ...(mdl.reasoningParamMap !== undefined
          ? { reasoningParamMap: mdl.reasoningParamMap }
          : {}),
        ...(mdl.cacheReadCostPer1M !== undefined
          ? { cacheReadCostPer1M: mdl.cacheReadCostPer1M }
          : {}),
        ...(mdl.cacheWriteCostPer1M !== undefined
          ? { cacheWriteCostPer1M: mdl.cacheWriteCostPer1M }
          : {}),
        ...((mdl.responseHeaderTimeoutMs ?? prv.responseHeaderTimeoutMs) !== undefined
          ? { responseHeaderTimeoutMs: mdl.responseHeaderTimeoutMs ?? prv.responseHeaderTimeoutMs }
          : {}),
        ...((mdl.streamIdleTimeoutMs ?? prv.streamIdleTimeoutMs) !== undefined
          ? { streamIdleTimeoutMs: mdl.streamIdleTimeoutMs ?? prv.streamIdleTimeoutMs }
          : {}),
        ...((mdl.streamChunkIdleTimeoutMs ?? prv.streamChunkIdleTimeoutMs) !== undefined
          ? {
              streamChunkIdleTimeoutMs:
                mdl.streamChunkIdleTimeoutMs ?? prv.streamChunkIdleTimeoutMs,
            }
          : {}),
      });
    }
  }

  const resolveRef = (ref: string | null | undefined): string | null =>
    ref ? (profileIdByRef.get(ref) ?? null) : null;

  const firstChatId =
    profiles.find((p) => p.modelKind === undefined || p.modelKind === 'chat')?.id ??
    profiles[0]?.id ??
    null;
  const primaryId = resolveRef(v2.assignments.primaryModelRef) ?? firstChatId;
  const mainId = resolveRef(v2.assignments.dialogue) ?? primaryId;
  const lightId = resolveRef(v2.assignments.lightweightModelRef) ?? mainId;

  let mediaGeneration: MediaGenerationConfig | null;
  if (v2.mediaGeneration !== undefined) {
    mediaGeneration = v2.mediaGeneration;
  } else {
    const mediaProfileId = resolveRef(v2.assignments.media);
    const mediaProf = mediaProfileId ? profiles.find((p) => p.id === mediaProfileId) : undefined;
    mediaGeneration = mediaProf
      ? {
          enabled: true,
          profileId: mediaProf.id,
          provider: mediaProf.provider === 'openai' ? 'openai' : 'openai_compatible',
          modelId: mediaProf.modelId,
          credentialHandle: mediaProf.credentialHandle,
          ...(mediaProf.baseUrl ? { baseUrl: mediaProf.baseUrl } : {}),
          ...(mediaProf.allowPrivateHost !== undefined
            ? { allowPrivateHost: mediaProf.allowPrivateHost }
            : {}),
        }
      : null;
  }

  return {
    profiles,
    defaultProfileId: primaryId,
    assignments: {
      dialogue: mainId,
      creation: resolveRef(v2.assignments.worker) ?? mainId,
      steward: resolveRef(v2.assignments.attention) ?? lightId,
      watch: resolveRef(v2.assignments.watch) ?? lightId,
      quick: resolveRef(v2.assignments.router ?? v2.assignments.quick) ?? lightId,
    },
    ...(v2.scenarioReasoning ? { scenarioReasoning: v2.scenarioReasoning } : {}),
    mediaGeneration,
  };
}

function buildEnabledModelRefLookup(v2: ProvidersConfigV2): {
  readonly canonicalByRef: ReadonlyMap<string, string>;
  readonly profileIdByRef: ReadonlyMap<string, string>;
  readonly firstChatRef: string | null;
} {
  const canonicalByRef = new Map<string, string>();
  const profileIdByRef = new Map<string, string>();
  let firstChatRef: string | null = null;
  let firstAnyRef: string | null = null;

  for (const prv of v2.providers) {
    if (!prv.enabled) continue;
    for (const mdl of prv.models) {
      if (!mdl.enabled) continue;
      const canonical = `${prv.id}:${mdl.id}`;
      const legacy = `${prv.id}:${mdl.modelId}`;
      canonicalByRef.set(canonical, canonical);
      profileIdByRef.set(canonical, mdl.id);
      if (!canonicalByRef.has(legacy)) canonicalByRef.set(legacy, canonical);
      if (!profileIdByRef.has(legacy)) profileIdByRef.set(legacy, mdl.id);
      if (!canonicalByRef.has(mdl.id)) canonicalByRef.set(mdl.id, canonical);
      if (!profileIdByRef.has(mdl.id)) profileIdByRef.set(mdl.id, mdl.id);
      if (firstAnyRef === null) firstAnyRef = canonical;
      if (firstChatRef === null && (mdl.kind === undefined || mdl.kind === 'chat')) {
        firstChatRef = canonical;
      }
    }
  }
  return { canonicalByRef, profileIdByRef, firstChatRef: firstChatRef ?? firstAnyRef };
}

/**
 * Resolves a stored canonical (`providerId:modelEntryId`), legacy (`providerId:modelId`),
 * or bare profile ID reference into an active enabled `ModelProfile.id`, or `null`.
 */
export function resolveProfileIdFromModelRef(
  v2: ProvidersConfigV2,
  ref: string | null | undefined,
): string | null {
  if (!ref) return null;
  return buildEnabledModelRefLookup(v2).profileIdByRef.get(ref) ?? null;
}

/**
 * Projects canonical `ProvidersConfigV2` into ADR-0124's 2-tier routing model
 * (`TwoTierModelRouting`) losslessly:
 * - Tier 1 (Main): `assignments.dialogue ?? assignments.primaryModelRef` + `scenarioReasoning.dialogue`
 * - Tier 2 (Subagents): optional unified `assignments.worker` + `scenarioReasoning.creation`,
 *   plus optional `subagentTemplateOverrides` (`research`/`worker`/`browser`/`email`).
 */
export function extractTwoTierModelRouting(v2: ProvidersConfigV2): TwoTierModelRouting {
  const { canonicalByRef, firstChatRef } = buildEnabledModelRefLookup(v2);
  const resolveCanonical = (ref: string | null | undefined): string | null =>
    ref ? (canonicalByRef.get(ref) ?? null) : null;

  const mainModelRef =
    resolveCanonical(v2.assignments.dialogue) ??
    resolveCanonical(v2.assignments.primaryModelRef) ??
    firstChatRef;
  const subagentDefaultModelRef = resolveCanonical(v2.assignments.worker);
  const mainReasoningEffort = v2.scenarioReasoning?.dialogue;
  const subagentDefaultReasoningEffort = v2.scenarioReasoning?.creation;

  let templateOverrides: SubagentTemplateOverridesMap | undefined;
  if (v2.subagentTemplateOverrides) {
    const mapped: Partial<
      Record<
        BuiltinSubagentTemplate,
        {
          readonly modelRef?: string | null | undefined;
          readonly reasoningEffort?: TwoTierModelRouting['mainReasoningEffort'];
        }
      >
    > = {};
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const raw = v2.subagentTemplateOverrides[tpl];
      if (!raw) continue;
      const resolvedModel = raw.modelRef !== undefined ? resolveCanonical(raw.modelRef) : undefined;
      if (resolvedModel !== undefined || raw.reasoningEffort !== undefined) {
        mapped[tpl] = {
          ...(resolvedModel !== undefined ? { modelRef: resolvedModel } : {}),
          ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort } : {}),
        };
      }
    }
    if (Object.keys(mapped).length > 0) {
      templateOverrides = mapped;
    }
  }

  return TwoTierModelRoutingSchema.parse({
    mainModelRef,
    ...(mainReasoningEffort !== undefined ? { mainReasoningEffort } : {}),
    ...(subagentDefaultModelRef !== null ? { subagentDefaultModelRef } : {}),
    ...(subagentDefaultReasoningEffort !== undefined ? { subagentDefaultReasoningEffort } : {}),
    ...(templateOverrides !== undefined ? { templateOverrides } : {}),
  });
}

function normalizeLegacyStudioProfileIds(studio: ModelStudioConfig): ModelStudioConfig {
  const reservedIds = new Set(studio.profiles.map((p) => p.id));
  const usedIds = new Set<string>();
  const profiles: ModelProfile[] = [];
  let changed = false;
  for (const profile of studio.profiles) {
    let id = profile.id;
    if (usedIds.has(id)) {
      changed = true;
      let suffix = 2;
      let candidate = `${profile.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
      while (usedIds.has(candidate) || reservedIds.has(candidate)) {
        suffix += 1;
        candidate = `${profile.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
      }
      id = candidate;
    }
    usedIds.add(id);
    profiles.push(id === profile.id ? profile : { ...profile, id });
  }
  if (!changed) return studio;
  // Duplicate legacy ids were ambiguous; deterministic assignments keep the first occurrence,
  // while original unique ids are never stolen by generated duplicate-renamed ids.
  return { ...studio, profiles };
}

function mergeLegacyStudioWithCatalog(
  legacyStudio: ModelStudioConfig,
  legacyCatalog: TierCatalog,
): ModelStudioConfig {
  const baseStudio = normalizeLegacyStudioProfileIds(legacyStudio);
  const catalogStudio = synthesizeStudioFromCatalog(legacyCatalog);
  if (baseStudio.profiles.length === 0) {
    return {
      ...catalogStudio,
      ...(baseStudio.scenarioReasoning !== undefined
        ? { scenarioReasoning: baseStudio.scenarioReasoning }
        : catalogStudio.scenarioReasoning !== undefined
          ? { scenarioReasoning: catalogStudio.scenarioReasoning }
          : {}),
      ...(baseStudio.mediaGeneration !== undefined
        ? { mediaGeneration: baseStudio.mediaGeneration }
        : {}),
    };
  }
  const profileSignature = (p: ModelProfile) => JSON.stringify({ ...p, id: undefined });
  const seen = new Map<string, string>();
  for (const profile of baseStudio.profiles) {
    const sig = profileSignature(profile);
    if (!seen.has(sig)) seen.set(sig, profile.id);
  }
  const usedIds = new Set(baseStudio.profiles.map((p) => p.id));
  const merged: ModelProfile[] = [...baseStudio.profiles];
  const catalogIdToMergedId = new Map<string, string>();
  let nextId = merged.length;
  for (const candidate of catalogStudio.profiles) {
    const sig = profileSignature(candidate);
    const existing = seen.get(sig);
    if (existing) {
      catalogIdToMergedId.set(candidate.id, existing);
      continue;
    }
    nextId += 1;
    let id = `prof_m_${nextId}`;
    while (usedIds.has(id)) {
      nextId += 1;
      id = `prof_m_${nextId}`;
    }
    usedIds.add(id);
    seen.set(sig, id);
    merged.push({ ...candidate, id });
    catalogIdToMergedId.set(candidate.id, id);
  }

  const assignments = { ...baseStudio.assignments };
  for (const key of ['dialogue', 'creation', 'steward', 'watch', 'quick'] as const) {
    const legacyValue = baseStudio.assignments[key];
    if (legacyValue === undefined || legacyValue === null) {
      const catalogValue = catalogStudio.assignments[key];
      const mapped = catalogValue ? catalogIdToMergedId.get(catalogValue) : undefined;
      if (mapped !== undefined) assignments[key] = mapped;
    }
  }
  const defaultProfileId =
    baseStudio.defaultProfileId ??
    (catalogStudio.defaultProfileId
      ? (catalogIdToMergedId.get(catalogStudio.defaultProfileId) ?? null)
      : null);

  return {
    ...baseStudio,
    profiles: merged,
    defaultProfileId,
    assignments,
    ...(baseStudio.scenarioReasoning === undefined && catalogStudio.scenarioReasoning !== undefined
      ? { scenarioReasoning: catalogStudio.scenarioReasoning }
      : {}),
  };
}

/**
 * Deterministic one-time repair for pre-ADR-0057 `llm_providers_v2` payloads that were
 * structurally valid but allowed duplicate provider/model ids. Renaming preserves the
 * first occurrence and remaps provider-scoped assignment refs, instead of quarantining
 * and silently dropping the user's runtime configuration.
 */
function repairProvidersV2DuplicateIds(v2: ProvidersConfigV2): {
  readonly value: ProvidersConfigV2;
  readonly repaired: boolean;
  readonly providerRenames: number;
  readonly modelRenames: number;
} {
  const allProviderIds = new Set(v2.providers.map((p) => p.id));
  const allModelIds = new Set<string>();
  for (const provider of v2.providers) {
    for (const model of provider.models) allModelIds.add(model.id);
  }

  const usedProviderIds = new Set<string>();
  const usedModelIds = new Set<string>();
  const claimedOldRefs = new Set<string>();
  const modelRefRemap = new Map<string, string>();
  let providerRenames = 0;
  let modelRenames = 0;

  const providers: ProviderEntryV2[] = v2.providers.map((provider) => {
    const oldProviderId = provider.id;
    let providerId = provider.id;
    if (usedProviderIds.has(providerId)) {
      providerRenames += 1;
      let suffix = 2;
      let candidate = `${provider.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
      while (allProviderIds.has(candidate) || usedProviderIds.has(candidate)) {
        suffix += 1;
        candidate = `${provider.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
      }
      providerId = candidate;
      allProviderIds.add(providerId);
    }
    usedProviderIds.add(providerId);

    const models: ModelEntryV2[] = provider.models.map((model) => {
      const oldModelId = model.id;
      let modelId = model.id;
      if (usedModelIds.has(modelId)) {
        modelRenames += 1;
        let suffix = 2;
        let candidate = `${model.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
        while (allModelIds.has(candidate) || usedModelIds.has(candidate)) {
          suffix += 1;
          candidate = `${model.id.slice(0, 64 - `_${suffix}`.length)}_${suffix}`;
        }
        modelId = candidate;
        allModelIds.add(modelId);
      }
      usedModelIds.add(modelId);
      // Remap a legacy provider-scoped ref only when it unambiguously identified this
      // occurrence: a duplicate provider id with distinct model ids still resolves to the
      // renamed provider, while a duplicated `provider:model` pair stays on the first one.
      const oldRef = `${oldProviderId}:${oldModelId}`;
      const newRef = `${providerId}:${modelId}`;
      if (!claimedOldRefs.has(oldRef)) {
        claimedOldRefs.add(oldRef);
        if (oldRef !== newRef) modelRefRemap.set(oldRef, newRef);
      }
      return modelId === oldModelId ? model : { ...model, id: modelId };
    });
    return { ...provider, id: providerId, models };
  });

  if (providerRenames === 0 && modelRenames === 0) {
    return { value: v2, repaired: false, providerRenames, modelRenames };
  }

  const remapRef = (ref: string | null | undefined): string | null | undefined => {
    if (ref === undefined || ref === null) return ref;
    return modelRefRemap.get(ref) ?? ref;
  };
  const assignments = {
    ...v2.assignments,
    primaryModelRef: remapRef(v2.assignments.primaryModelRef) ?? null,
    ...(v2.assignments.lightweightModelRef !== undefined
      ? { lightweightModelRef: remapRef(v2.assignments.lightweightModelRef) }
      : {}),
    ...(v2.assignments.dialogue !== undefined
      ? { dialogue: remapRef(v2.assignments.dialogue) }
      : {}),
    ...(v2.assignments.worker !== undefined ? { worker: remapRef(v2.assignments.worker) } : {}),
    ...(v2.assignments.router !== undefined ? { router: remapRef(v2.assignments.router) } : {}),
    ...(v2.assignments.watch !== undefined ? { watch: remapRef(v2.assignments.watch) } : {}),
    ...(v2.assignments.attention !== undefined
      ? { attention: remapRef(v2.assignments.attention) }
      : {}),
    ...(v2.assignments.quick !== undefined ? { quick: remapRef(v2.assignments.quick) } : {}),
    ...(v2.assignments.media !== undefined ? { media: remapRef(v2.assignments.media) } : {}),
  };
  let remappedTemplateOverrides: SubagentTemplateOverridesMap | undefined;
  if (v2.subagentTemplateOverrides) {
    const nextOverrides: Record<string, unknown> = {};
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const entry = v2.subagentTemplateOverrides[tpl];
      if (!entry) continue;
      nextOverrides[tpl] = {
        ...entry,
        ...(entry.modelRef !== undefined ? { modelRef: remapRef(entry.modelRef) } : {}),
      };
    }
    if (Object.keys(nextOverrides).length > 0) {
      remappedTemplateOverrides = nextOverrides as SubagentTemplateOverridesMap;
    }
  }
  const value = {
    ...v2,
    providers,
    assignments,
    ...(remappedTemplateOverrides !== undefined
      ? { subagentTemplateOverrides: remappedTemplateOverrides }
      : {}),
  };
  const validated = ProvidersConfigV2Schema.safeParse(value);
  return {
    value: validated.success ? validated.data : v2,
    repaired: validated.success,
    providerRenames,
    modelRenames,
  };
}

export function loadPersistedTierCatalog(db: DatabaseSync): TierCatalog | null {
  const row = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(CATALOG_META_KEY) as
    { value: string } | undefined;
  if (!row) return null;
  try {
    return normalizeCatalog(safeJsonParse(row.value, TierCatalogSchema));
  } catch {
    return null;
  }
}

export function loadModelStudioConfig(
  db: DatabaseSync,
  fallbackCatalog: TierCatalog,
): ModelStudioConfig {
  const row = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(MODEL_PROFILES_META_KEY) as { value: string } | undefined;
  if (row) {
    try {
      return normalizeLegacyStudioProfileIds(
        ModelStudioConfigSchema.parse(safeJsonParse(row.value, ModelStudioConfigSchema)),
      );
    } catch {
      // Fallback cleanly to synthesizing from catalog
    }
  }
  const persistedCatalog = loadPersistedTierCatalog(db) ?? fallbackCatalog;
  return synthesizeStudioFromCatalog(persistedCatalog);
}

async function assertRoutesOutboundSafe(
  routes: readonly { baseUrl?: string | undefined; allowPrivateHost?: boolean | undefined }[],
  allowPrivateEgressHosts: readonly string[],
): Promise<void> {
  for (const route of routes) {
    if (!route.baseUrl) continue;
    await assertCandidateEndpointSafe(route, allowPrivateEgressHosts);
  }
}

export interface PersistedModelConfig {
  readonly providersV2: ProvidersConfigV2;
  readonly studio: ModelStudioConfig;
  readonly catalog: TierCatalog;
}

export type LegacyModelConfigMigration =
  'none' | 'migrated' | 'pruned' | 'repaired' | 'quarantined';

function insertConfigSnapshot(
  db: DatabaseSync,
  targetPath: string,
  content: string,
  reason: string,
  nowIso: string,
): string {
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  db.prepare(
    `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
     VALUES (?, ?, ?, ?, 'user', ?, ?)`,
  ).run(`cfg_${randomUUID()}`, targetPath, sha256, content, reason, nowIso);
  return sha256;
}

function legacyArchiveContent(
  legacyStudioRaw: string | undefined,
  legacyCatalogRaw: string | undefined,
): string {
  return JSON.stringify({
    ...(legacyStudioRaw !== undefined ? { llm_profiles_v1: legacyStudioRaw } : {}),
    ...(legacyCatalogRaw !== undefined ? { llm_catalog_v1: legacyCatalogRaw } : {}),
  });
}

function readMetaValue(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value;
}

function archiveLegacyMetaIfPresent(
  db: DatabaseSync,
  legacyStudioRaw: string | undefined,
  legacyCatalogRaw: string | undefined,
  nowIso: string,
): string | null {
  if (legacyStudioRaw === undefined && legacyCatalogRaw === undefined) return null;
  return insertConfigSnapshot(
    db,
    'legacy_model_config',
    legacyArchiveContent(legacyStudioRaw, legacyCatalogRaw),
    'legacy_model_config_archive',
    nowIso,
  );
}

function quarantineCorruptV2(
  db: DatabaseSync,
  v2Raw: string,
  hadLegacyKeys: boolean,
  nowIso: string,
): void {
  const archive = JSON.stringify({ llm_providers_v2: v2Raw });
  const archiveSha = createHash('sha256').update(archive, 'utf8').digest('hex');
  withImmediateTx(db, () => {
    const existing = db
      .prepare(
        `SELECT id FROM config_snapshots
         WHERE target_path = ? AND sha256 = ? AND reason = 'corrupt_model_config_quarantined'
         LIMIT 1`,
      )
      .get(`${PROVIDERS_V2_META_KEY}.corrupt`, archiveSha) as { id: string } | undefined;
    if (existing) return;
    insertConfigSnapshot(
      db,
      `${PROVIDERS_V2_META_KEY}.corrupt`,
      archive,
      'corrupt_model_config_quarantined',
      nowIso,
    );
    // ADR-0069: keep the corrupt v2 row in place so fail-closed runtime readers continue to
    // report ERR_MODEL_CONFIG_CORRUPT instead of silently falling back to legacy/defaults.
    // A valid PUT /api/models/config overwrites it and clears the degraded state.
    appendAuditLog(db, {
      actor: 'system',
      plane: 'capabilities',
      action: 'llm.providers_v2.corrupt_quarantined',
      targetRef: PROVIDERS_V2_META_KEY,
      metadata: { raw_sha256: archiveSha, had_legacy_keys: hadLegacyKeys },
      timestamp: nowIso,
    });
  });
}

/**
 * ADR-0057: one-time backend migration to the canonical `llm_providers_v2` key.
 * - If a valid v2 payload exists, any leftover legacy shadow keys are archived and deleted.
 * - If v2 is absent/corrupt and legacy `llm_catalog_v1` / `llm_profiles_v1` data is
 *   valid, it is converted losslessly to v2 (embedding kind, per-tier overrides, media
 *   generation and field overrides preserved), the raw legacy payload is archived in
 *   `config_snapshots`, then v2 is persisted and the legacy keys are deleted.
 * - Corrupt v2 without a valid legacy migration is archived (snapshot + audit, idempotently)
 *   and kept in place so fail-closed readers surface ERR_MODEL_CONFIG_CORRUPT instead of
 *   falling back; invalid legacy payloads are left untouched.
 */
export function migrateLegacyModelConfig(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): LegacyModelConfigMigration {
  const v2Raw = readMetaValue(db, PROVIDERS_V2_META_KEY);
  const legacyStudioRaw = readMetaValue(db, MODEL_PROFILES_META_KEY);
  const legacyCatalogRaw = readMetaValue(db, CATALOG_META_KEY);
  const hasLegacyKeys = legacyStudioRaw !== undefined || legacyCatalogRaw !== undefined;

  let v2Valid = false;
  let repairedV2: ReturnType<typeof repairProvidersV2DuplicateIds> | null = null;
  if (v2Raw !== undefined) {
    try {
      ProvidersConfigV2Schema.parse(safeJsonParse(v2Raw, ProvidersConfigV2Schema));
      v2Valid = true;
    } catch {
      v2Valid = false;
      try {
        const baseParsed = ProvidersConfigV2BaseSchema.parse(
          safeJsonParse(v2Raw, ProvidersConfigV2BaseSchema),
        );
        const repair = repairProvidersV2DuplicateIds(baseParsed);
        if (repair.repaired) repairedV2 = repair;
      } catch {
        repairedV2 = null;
      }
    }
  }

  if (repairedV2) {
    const serializedV2 = JSON.stringify(repairedV2.value);
    const sha256 = createHash('sha256').update(serializedV2, 'utf8').digest('hex');
    withImmediateTx(db, () => {
      const rawArchiveSha = insertConfigSnapshot(
        db,
        `${PROVIDERS_V2_META_KEY}.repair_raw`,
        JSON.stringify({ llm_providers_v2: v2Raw }),
        'providers_v2_duplicate_ids_repaired_raw',
        nowIso,
      );
      const legacySnapshotSha = archiveLegacyMetaIfPresent(
        db,
        legacyStudioRaw,
        legacyCatalogRaw,
        nowIso,
      );
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(PROVIDERS_V2_META_KEY, serializedV2, nowIso);
      db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
        MODEL_PROFILES_META_KEY,
        CATALOG_META_KEY,
      );
      insertConfigSnapshot(
        db,
        PROVIDERS_V2_META_KEY,
        serializedV2,
        'providers_v2_duplicate_ids_repaired',
        nowIso,
      );
      appendAuditLog(db, {
        actor: 'system',
        plane: 'capabilities',
        action: 'llm.providers_v2.repaired',
        targetRef: PROVIDERS_V2_META_KEY,
        metadata: {
          provider_renames: repairedV2.providerRenames,
          model_renames: repairedV2.modelRenames,
          sha256,
          raw_snapshot_sha256: rawArchiveSha,
          legacy_snapshot_sha256: legacySnapshotSha,
        },
        timestamp: nowIso,
      });
    });
    return 'repaired';
  }

  if (v2Valid) {
    if (!hasLegacyKeys) return 'none';
    withImmediateTx(db, () => {
      const legacySnapshotSha = archiveLegacyMetaIfPresent(
        db,
        legacyStudioRaw,
        legacyCatalogRaw,
        nowIso,
      );
      db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
        MODEL_PROFILES_META_KEY,
        CATALOG_META_KEY,
      );
      appendAuditLog(db, {
        actor: 'system',
        plane: 'capabilities',
        action: 'llm.providers_v2.legacy_keys_pruned',
        targetRef: PROVIDERS_V2_META_KEY,
        metadata: { had_v2: true, legacy_snapshot_sha256: legacySnapshotSha },
        timestamp: nowIso,
      });
    });
    return 'pruned';
  }

  let legacyStudio: ModelStudioConfig | null = null;
  if (legacyStudioRaw !== undefined) {
    try {
      legacyStudio = normalizeLegacyStudioProfileIds(
        ModelStudioConfigSchema.parse(safeJsonParse(legacyStudioRaw, ModelStudioConfigSchema)),
      );
    } catch {
      legacyStudio = null;
    }
  }
  let legacyCatalog: TierCatalog | null = null;
  if (legacyCatalogRaw !== undefined) {
    try {
      legacyCatalog = normalizeCatalog(safeJsonParse(legacyCatalogRaw, TierCatalogSchema));
    } catch {
      legacyCatalog = null;
    }
  }
  let studio: ModelStudioConfig | null = null;
  if (legacyStudio && legacyCatalog) {
    // Keep every studio profile/assignment/media field, append catalog-only or
    // tier-override candidates, and inherit catalog tier assignments when the studio's
    // slots are empty so neither legacy key loses information.
    studio = mergeLegacyStudioWithCatalog(legacyStudio, legacyCatalog);
  } else if (legacyStudio) {
    studio = legacyStudio;
  } else if (legacyCatalog) {
    studio = synthesizeStudioFromCatalog(legacyCatalog);
  }
  let providersV2: ProvidersConfigV2 | null = null;
  if (studio) {
    try {
      const candidate = synthesizeProvidersV2FromStudio(studio);
      const parsedV2 = ProvidersConfigV2Schema.safeParse(candidate);
      if (parsedV2.success) providersV2 = parsedV2.data;
    } catch {
      // Unrepresentable legacy studio/catalog: keep legacy keys untouched (fail closed).
      providersV2 = null;
    }
  }

  if (providersV2) {
    const serializedV2 = JSON.stringify(providersV2);
    const sha256 = createHash('sha256').update(serializedV2, 'utf8').digest('hex');
    withImmediateTx(db, () => {
      const legacySnapshotSha = archiveLegacyMetaIfPresent(
        db,
        legacyStudioRaw,
        legacyCatalogRaw,
        nowIso,
      );
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(PROVIDERS_V2_META_KEY, serializedV2, nowIso);
      db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
        MODEL_PROFILES_META_KEY,
        CATALOG_META_KEY,
      );
      insertConfigSnapshot(
        db,
        PROVIDERS_V2_META_KEY,
        serializedV2,
        'legacy_model_config_migration',
        nowIso,
      );
      appendAuditLog(db, {
        actor: 'system',
        plane: 'capabilities',
        action: 'llm.providers_v2.migrated',
        targetRef: PROVIDERS_V2_META_KEY,
        metadata: {
          source: legacyStudio ? 'legacy_studio' : 'legacy_catalog',
          replaced_invalid_v2: v2Raw !== undefined,
          provider_count: providersV2.providers.length,
          sha256,
          legacy_snapshot_sha256: legacySnapshotSha,
        },
        timestamp: nowIso,
      });
    });
    return 'migrated';
  }

  if (v2Raw !== undefined) {
    quarantineCorruptV2(db, v2Raw, hasLegacyKeys, nowIso);
    return 'quarantined';
  }
  return 'none';
}

function modelConfigCorruptError(message: string, details: Record<string, unknown>): AiloraError {
  return new AiloraError('ERR_MODEL_CONFIG_CORRUPT', message, { details });
}

/**
 * ADR-0054/0057/0069: `system_meta.llm_providers_v2` is the single runtime source of truth.
 * Studio and tier catalog are pure projections of v2 (no runtime state carried over).
 * Startup migration is the ONLY path that converts legacy `llm_profiles_v1` /
 * `llm_catalog_v1` data. The runtime read path accepts only valid v2 or a truly fresh
 * installation (neither v2 nor legacy keys) and fails closed with ERR_MODEL_CONFIG_CORRUPT
 * on corrupt v2 or unconverted legacy data (no legacy fallback).
 */
export function loadModelConfigFromSingleSource(
  db: DatabaseSync,
  fallbackCatalog: TierCatalog,
): PersistedModelConfig {
  const v2Raw = readMetaValue(db, PROVIDERS_V2_META_KEY);
  if (v2Raw !== undefined) {
    let providersV2: ProvidersConfigV2;
    try {
      providersV2 = ProvidersConfigV2Schema.parse(safeJsonParse(v2Raw, ProvidersConfigV2Schema));
    } catch {
      throw modelConfigCorruptError(
        'Stored model configuration llm_providers_v2 is corrupt; runtime reads refuse legacy fallback. Restore the quarantined configuration snapshot or a backup, or save a new model configuration.',
        {
          key: PROVIDERS_V2_META_KEY,
          recovery: 'restore_config_snapshot_or_save_model_config',
        },
      );
    }
    const studio = compileProvidersV2ToStudio(providersV2);
    const catalog = compileStudioToCatalog(studio);
    return { providersV2, studio, catalog };
  }

  const legacyStudioRaw = readMetaValue(db, MODEL_PROFILES_META_KEY);
  const legacyCatalogRaw = readMetaValue(db, CATALOG_META_KEY);
  if (legacyStudioRaw !== undefined || legacyCatalogRaw !== undefined) {
    throw modelConfigCorruptError(
      'Legacy model configuration keys remain without a valid llm_providers_v2; startup migration could not convert them and runtime reads refuse legacy fallback. Repair or remove the legacy keys via backup restore or save a new model configuration.',
      {
        keys: [MODEL_PROFILES_META_KEY, CATALOG_META_KEY].filter(
          (key) => readMetaValue(db, key) !== undefined,
        ),
        recovery: 'repair_legacy_model_config_or_save_new_config',
      },
    );
  }

  // Fresh installation with no model configuration keys at all: project the injected default
  // catalog into studio/v2 without persisting legacy-compatible keys.
  const studio = synthesizeStudioFromCatalog(fallbackCatalog);
  let providersV2: ProvidersConfigV2;
  try {
    providersV2 = synthesizeProvidersV2FromStudio(studio);
  } catch {
    throw modelConfigCorruptError(
      'Default model catalog cannot be projected into a valid model configuration; check the server default catalog.',
      { recovery: 'fix_default_model_catalog' },
    );
  }
  return { providersV2, studio, catalog: fallbackCatalog };
}

function validateProvidersV2Reasoning(v2: ProvidersConfigV2): void {
  // Validate against the exact compiled projection the gateway will use: disabled providers /
  // models are excluded and every assignment ref follows compileProvidersV2ToStudio's
  // precedence (including router -> quick and lightweight fallbacks).
  const studio = compileProvidersV2ToStudio(v2);
  const profileById = new Map(studio.profiles.map((profile) => [profile.id, profile]));
  const pathById = new Map<string, (string | number)[]>();
  for (const [pi, provider] of v2.providers.entries()) {
    for (const [mi, model] of provider.models.entries()) {
      if (!pathById.has(model.id)) pathById.set(model.id, ['providers', pi, 'models', mi]);
    }
  }
  const levelsForProfile = (profile: ModelProfile): readonly ExplicitReasoningLevel[] =>
    resolveModelMeta({
      provider: profile.provider,
      templateId: profile.templateId,
      baseUrl: profile.baseUrl,
      apiProtocol: profile.apiProtocol,
      modelId: profile.modelId,
      modelKind: profile.modelKind,
      contextWindow: profile.contextWindow,
      maxOutputTokens: profile.maxOutputTokens,
      capabilities: profile.capabilities,
      reasoningLevels: profile.reasoningLevels,
      catalog: BUNDLED_CATALOG,
    }).reasoningLevels;

  const issues: Array<{ readonly path: (string | number)[]; readonly message: string }> = [];
  for (const profile of studio.profiles) {
    if (profile.reasoningEffort === undefined || profile.reasoningEffort === 'default') continue;
    const levels = levelsForProfile(profile);
    if (canonicalizeReasoningLevel(profile.reasoningEffort, levels) === undefined) {
      issues.push({
        path: [...(pathById.get(profile.id) ?? ['providers']), 'reasoningEffort'],
        message:
          'Model "' +
          profile.modelId +
          '" does not declare reasoning level "' +
          profile.reasoningEffort +
          '"',
      });
    }
  }

  const fallbackProfile = studio.profiles[0];
  for (const scenario of ['dialogue', 'creation', 'quick', 'watch', 'steward'] as const) {
    // Mirror runtime lightweight policy: quick -> watch -> steward share the first explicit
    // selection (including quick='default' winning over stale legacy watch/steward values).
    const requested = scenarioRequestedReasoning(scenario, v2.scenarioReasoning);
    if (!requested.explicit || requested.level === undefined) continue;
    const assignedId = studio.assignments[scenario] ?? studio.defaultProfileId;
    const profile = (assignedId ? profileById.get(assignedId) : undefined) ?? fallbackProfile;
    if (!profile) continue;
    const levels = levelsForProfile(profile);
    if (canonicalizeReasoningLevel(requested.level, levels) === undefined) {
      issues.push({
        path: ['scenarioReasoning', scenario],
        message:
          'Assigned model "' +
          profile.modelId +
          '" for scenario "' +
          scenario +
          '" does not declare reasoning level "' +
          requested.level +
          '"',
      });
    }
  }

  if (v2.subagentTemplateOverrides) {
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const override = v2.subagentTemplateOverrides[tpl];
      if (!override?.reasoningEffort || override.reasoningEffort === 'default') continue;
      const targetId =
        resolveProfileIdFromModelRef(v2, override.modelRef) ??
        studio.assignments.creation ??
        studio.assignments.dialogue ??
        studio.defaultProfileId;
      const profile = (targetId ? profileById.get(targetId) : undefined) ?? fallbackProfile;
      if (!profile) continue;
      const levels = levelsForProfile(profile);
      if (canonicalizeReasoningLevel(override.reasoningEffort, levels) === undefined) {
        issues.push({
          path: ['subagentTemplateOverrides', tpl, 'reasoningEffort'],
          message:
            'Assigned model "' +
            profile.modelId +
            '" for subagent template "' +
            tpl +
            '" does not declare reasoning level "' +
            override.reasoningEffort +
            '"',
        });
      }
    }
  }
  if (issues.length > 0) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid reasoning configuration', {
      details: { issues },
    });
  }
}

export async function validateProvidersV2Payload(
  rawV2: unknown,
  allowPrivateEgressHosts: readonly string[] = [],
): Promise<ProvidersConfigV2> {
  const parsed = ProvidersConfigV2Schema.safeParse(rawV2);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid providers v2 configuration', {
      details: { issues: parsed.error.issues },
    });
  }
  const providersV2 = parsed.data;
  validateProvidersV2Reasoning(providersV2);
  const routes: Array<{ baseUrl?: string | undefined; allowPrivateHost?: boolean | undefined }> = [
    ...providersV2.providers,
  ];
  if (providersV2.mediaGeneration?.baseUrl) {
    routes.push({
      baseUrl: providersV2.mediaGeneration.baseUrl,
      allowPrivateHost: providersV2.mediaGeneration.allowPrivateHost,
    });
  }
  await assertRoutesOutboundSafe(routes, allowPrivateEgressHosts);
  return providersV2;
}

export async function validateAndPersistProvidersV2(
  db: DatabaseSync,
  rawV2: ProvidersConfigV2,
  allowPrivateEgressHosts: readonly string[] = [],
  nowIso = new Date().toISOString(),
): Promise<PersistedModelConfig> {
  const providersV2 = await validateProvidersV2Payload(rawV2, allowPrivateEgressHosts);
  const studio = compileProvidersV2ToStudio(providersV2);
  const catalog = compileStudioToCatalog(studio);
  const serializedV2 = JSON.stringify(providersV2);
  const sha256 = createHash('sha256').update(serializedV2, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    const legacyStudioRaw = readMetaValue(db, MODEL_PROFILES_META_KEY);
    const legacyCatalogRaw = readMetaValue(db, CATALOG_META_KEY);
    const legacySnapshotSha = archiveLegacyMetaIfPresent(
      db,
      legacyStudioRaw,
      legacyCatalogRaw,
      nowIso,
    );
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(PROVIDERS_V2_META_KEY, serializedV2, nowIso);
    // Single-source convergence: remove derived/legacy shadow copies after archiving raw data.
    db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
      MODEL_PROFILES_META_KEY,
      CATALOG_META_KEY,
    );

    insertConfigSnapshot(
      db,
      PROVIDERS_V2_META_KEY,
      serializedV2,
      'runtime_providers_v2_update',
      nowIso,
    );

    appendAuditLog(db, {
      actor: 'user',
      plane: 'capabilities',
      action: 'llm.providers_v2.updated',
      targetRef: PROVIDERS_V2_META_KEY,
      metadata: {
        provider_count: providersV2.providers.length,
        sha256,
        ...(legacySnapshotSha ? { legacy_snapshot_sha256: legacySnapshotSha } : {}),
      },
      timestamp: nowIso,
    });
  });

  return { providersV2, studio, catalog };
}
