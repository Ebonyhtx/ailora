import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AiloraError, CredentialHandleSchema, safeJsonParse } from '@ailora/protocol';
import { SYSTEM_META_KEYS } from '../config/system-meta.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { validateOutboundUrl } from '../vault/index.js';
import type {
  ApiProtocol,
  ModelCapabilities,
  ModelKind,
  ModelRouteCandidate,
  ModelTier,
  ReasoningEffort,
  TierCatalog,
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
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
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
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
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
    reasoningLevels: z.array(ReasoningEffortSchema).max(12).optional(),
    reasoningParamMap: z.string().max(4000).optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
    cacheWriteCostPer1M: z.number().nonnegative().optional(),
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

export const ProvidersConfigV2Schema = z
  .object({
    version: z.literal(2).default(2),
    providers: z.array(ProviderEntryV2Schema).max(32),
    assignments: LayerAssignmentsV2Schema,
    scenarioReasoning: ScenarioReasoningSchema.optional(),
  })
  .strict();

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
    ...(r.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: r.cacheReadCostPer1M } : {}),
    ...(r.cacheWriteCostPer1M !== undefined ? { cacheWriteCostPer1M: r.cacheWriteCostPer1M } : {}),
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

export function synthesizeStudioFromCatalog(catalog: TierCatalog): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const keyToId = new Map<string, string>();

  const register = (c: ModelRouteCandidate, fallbackLabel: string): string => {
    const sig = `${c.provider}|${c.modelId}|${c.baseUrl ?? ''}|${c.credentialHandle}`;
    const existing = keyToId.get(sig);
    if (existing) return existing;
    const id = `prof_${profiles.length + 1}`;
    keyToId.set(sig, id);
    profiles.push({
      id,
      name: c.modelId || fallbackLabel,
      provider: c.provider,
      modelId: c.modelId,
      credentialHandle: c.credentialHandle,
      inputCostPer1M: c.inputCostPer1M ?? 0,
      outputCostPer1M: c.outputCostPer1M ?? 0,
      reasoningEffort: c.reasoningEffort ?? 'default',
      ...(c.templateId !== undefined ? { templateId: c.templateId } : {}),
      ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
      ...(c.allowPrivateHost !== undefined ? { allowPrivateHost: c.allowPrivateHost } : {}),
      ...(c.apiProtocol !== undefined ? { apiProtocol: c.apiProtocol } : {}),
      ...(c.modelKind !== undefined ? { modelKind: c.modelKind } : {}),
      ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
      ...(c.maxOutputTokens !== undefined ? { maxOutputTokens: c.maxOutputTokens } : {}),
      ...(c.capabilities !== undefined ? { capabilities: c.capabilities } : {}),
      ...(c.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: c.cacheReadCostPer1M } : {}),
      ...(c.cacheWriteCostPer1M !== undefined
        ? { cacheWriteCostPer1M: c.cacheWriteCostPer1M }
        : {}),
    });
    return id;
  };

  let balancedId: string | null = null;
  let deepId: string | null = null;
  let fastId: string | null = null;

  for (const c of catalog.balanced ?? []) {
    const id = register(c, '日常对话模型');
    if (!balancedId) balancedId = id;
  }
  for (const c of catalog.deep ?? []) {
    const id = register(c, '深度创作模型');
    if (!deepId) deepId = id;
  }
  for (const c of catalog.fast_cheap ?? []) {
    const id = register(c, '轻快整理模型');
    if (!fastId) fastId = id;
  }

  const defaultProfileId = balancedId ?? deepId ?? fastId ?? profiles[0]?.id ?? null;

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

export function compileStudioToCatalog(
  studio: ModelStudioConfig,
  existingCatalog: TierCatalog,
): TierCatalog {
  if (studio.profiles.length === 0) {
    return existingCatalog.embedding ? { embedding: existingCatalog.embedding } : {};
  }
  const byId = new Map(studio.profiles.map((p) => [p.id, p]));
  const fallback =
    (studio.defaultProfileId ? byId.get(studio.defaultProfileId) : undefined) ??
    studio.profiles[0]!;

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
    for (const p of studio.profiles) {
      add(p.id);
    }
    return ordered.map(profileToCandidate);
  };

  const embeddingProfiles = studio.profiles.filter((p) => p.modelKind === 'embedding');

  const compiled: TierCatalog = {
    balanced: pickList(studio.assignments.dialogue, studio.defaultProfileId),
    deep: pickList(studio.assignments.creation, studio.assignments.dialogue),
    fast_cheap: pickList(
      studio.assignments.quick ?? studio.assignments.steward,
      studio.assignments.watch,
    ),
    ...(embeddingProfiles.length > 0
      ? { embedding: embeddingProfiles.map(profileToCandidate) }
      : existingCatalog.embedding
        ? { embedding: existingCatalog.embedding }
        : {}),
  };
  return compiled;
}

export function synthesizeProvidersV2FromStudio(studio: ModelStudioConfig): ProvidersConfigV2 {
  const groups = new Map<string, ProviderEntryV2>();
  const refByProfileId = new Map<string, string>();

  const defaultProtoFor = (p: ModelProfile['provider']): ApiProtocol => {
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
  };

  for (const prof of studio.profiles) {
    const proto = prof.apiProtocol ?? defaultProtoFor(prof.provider);
    const sig = `${prof.provider}|${proto}|${prof.baseUrl ?? ''}|${prof.credentialHandle}`;
    let grp = groups.get(sig);
    if (!grp) {
      const provId = `prv_${groups.size + 1}`;
      grp = {
        id: provId,
        name:
          prof.templateId ??
          (prof.baseUrl
            ? (() => {
                try {
                  return new URL(prof.baseUrl).hostname;
                } catch {
                  return prof.name;
                }
              })()
            : prof.provider),
        ...(prof.templateId ? { templateId: prof.templateId } : {}),
        providerKind: prof.provider,
        apiProtocol: proto,
        ...(prof.baseUrl ? { baseUrl: prof.baseUrl } : {}),
        credentialHandle: prof.credentialHandle,
        ...(prof.allowPrivateHost !== undefined ? { allowPrivateHost: prof.allowPrivateHost } : {}),
        enabled: true,
        models: [],
      };
      groups.set(sig, grp);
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
      inputCostPer1M: prof.inputCostPer1M ?? 0,
      outputCostPer1M: prof.outputCostPer1M ?? 0,
      ...(prof.cacheReadCostPer1M !== undefined
        ? { cacheReadCostPer1M: prof.cacheReadCostPer1M }
        : {}),
      ...(prof.cacheWriteCostPer1M !== undefined
        ? { cacheWriteCostPer1M: prof.cacheWriteCostPer1M }
        : {}),
      enabled: true,
    };
    grp.models.push(modelEntry);
    refByProfileId.set(prof.id, `${grp.id}:${modelEntry.id}`);
  }

  const mapRef = (pid: string | null | undefined): string | null =>
    pid ? (refByProfileId.get(pid) ?? null) : null;

  return {
    version: 2,
    providers: [...groups.values()],
    assignments: {
      primaryModelRef: mapRef(studio.defaultProfileId ?? studio.assignments.dialogue),
      lightweightModelRef: mapRef(studio.assignments.quick ?? studio.assignments.steward),
      dialogue: mapRef(studio.assignments.dialogue),
      worker: mapRef(studio.assignments.creation),
      router: mapRef(studio.assignments.quick),
      watch: mapRef(studio.assignments.watch),
      attention: mapRef(studio.assignments.steward),
      quick: mapRef(studio.assignments.quick),
      media:
        studio.mediaGeneration?.enabled && studio.mediaGeneration.profileId
          ? mapRef(studio.mediaGeneration.profileId)
          : null,
    },
    ...(studio.scenarioReasoning ? { scenarioReasoning: studio.scenarioReasoning } : {}),
  };
}

export function compileProvidersV2ToStudio(
  v2: ProvidersConfigV2,
  priorMedia?: MediaGenerationConfig | null | undefined,
): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const profileIdByRef = new Map<string, string>();
  let firstImageProfileId: string | null = null;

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
      if (!firstImageProfileId && (mdl.kind === 'image' || mdl.capabilities?.imageGen)) {
        firstImageProfileId = profId;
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
        ...(mdl.cacheReadCostPer1M !== undefined
          ? { cacheReadCostPer1M: mdl.cacheReadCostPer1M }
          : {}),
        ...(mdl.cacheWriteCostPer1M !== undefined
          ? { cacheWriteCostPer1M: mdl.cacheWriteCostPer1M }
          : {}),
      });
    }
  }

  const resolveRef = (ref: string | null | undefined): string | null =>
    ref ? (profileIdByRef.get(ref) ?? null) : null;

  const primaryId = resolveRef(v2.assignments.primaryModelRef) ?? profiles[0]?.id ?? null;
  const lightId = resolveRef(v2.assignments.lightweightModelRef) ?? primaryId;
  const mediaProfileId = resolveRef(v2.assignments.media) ?? firstImageProfileId;
  const mediaProf = mediaProfileId ? profiles.find((p) => p.id === mediaProfileId) : undefined;

  return {
    profiles,
    defaultProfileId: primaryId,
    assignments: {
      dialogue: resolveRef(v2.assignments.dialogue) ?? primaryId,
      creation: resolveRef(v2.assignments.worker) ?? primaryId,
      steward: resolveRef(v2.assignments.attention) ?? lightId,
      watch: resolveRef(v2.assignments.watch) ?? lightId,
      quick: resolveRef(v2.assignments.router ?? v2.assignments.quick) ?? lightId,
    },
    ...(v2.scenarioReasoning ? { scenarioReasoning: v2.scenarioReasoning } : {}),
    mediaGeneration: mediaProf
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
      : (priorMedia ?? null),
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
      return ModelStudioConfigSchema.parse(safeJsonParse(row.value, ModelStudioConfigSchema));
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
    const host = new URL(route.baseUrl).hostname.toLowerCase();
    const allowedHosts = route.allowPrivateHost
      ? [...allowPrivateEgressHosts, host]
      : allowPrivateEgressHosts;
    await validateOutboundUrl(route.baseUrl, { allowPrivateHosts: allowedHosts });
  }
}

export interface PersistedModelConfig {
  readonly providersV2: ProvidersConfigV2;
  readonly studio: ModelStudioConfig;
  readonly catalog: TierCatalog;
}

export type LegacyModelConfigMigration = 'none' | 'migrated' | 'pruned';

/**
 * ADR-0057: one-time backend migration to the canonical `llm_providers_v2` key.
 * - If a valid v2 payload exists, any leftover legacy shadow keys are deleted.
 * - If v2 is absent/corrupt and legacy `llm_catalog_v1` / `llm_profiles_v1` data is
 *   valid, it is converted to v2, snapshotted, persisted, and the legacy keys are deleted.
 * - Invalid legacy payloads are left untouched and the read fallback keeps existing
 *   fallback semantics.
 */
export function migrateLegacyModelConfig(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): LegacyModelConfigMigration {
  const readValue = (key: string): string | undefined => {
    const row = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value;
  };
  const v2Raw = readValue(PROVIDERS_V2_META_KEY);
  const legacyStudioRaw = readValue(MODEL_PROFILES_META_KEY);
  const legacyCatalogRaw = readValue(CATALOG_META_KEY);
  if (legacyStudioRaw === undefined && legacyCatalogRaw === undefined) return 'none';

  if (v2Raw !== undefined) {
    try {
      ProvidersConfigV2Schema.parse(safeJsonParse(v2Raw, ProvidersConfigV2Schema));
      withImmediateTx(db, () => {
        db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
          MODEL_PROFILES_META_KEY,
          CATALOG_META_KEY,
        );
        appendAuditLog(db, {
          actor: 'system',
          plane: 'capabilities',
          action: 'llm.providers_v2.legacy_keys_pruned',
          targetRef: PROVIDERS_V2_META_KEY,
          metadata: { had_v2: true },
          timestamp: nowIso,
        });
      });
      return 'pruned';
    } catch {
      // Corrupt v2 falls through to recovery from legacy keys if possible.
    }
  }

  let legacyStudio: ModelStudioConfig | null = null;
  if (legacyStudioRaw !== undefined) {
    try {
      legacyStudio = ModelStudioConfigSchema.parse(
        safeJsonParse(legacyStudioRaw, ModelStudioConfigSchema),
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
  const studio =
    legacyStudio ?? (legacyCatalog ? synthesizeStudioFromCatalog(legacyCatalog) : null);
  if (!studio) return 'none';
  const parsedV2 = ProvidersConfigV2Schema.safeParse(synthesizeProvidersV2FromStudio(studio));
  if (!parsedV2.success) return 'none';
  const providersV2 = parsedV2.data;
  const serializedV2 = JSON.stringify(providersV2);
  const sha256 = createHash('sha256').update(serializedV2, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(PROVIDERS_V2_META_KEY, serializedV2, nowIso);
    db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
      MODEL_PROFILES_META_KEY,
      CATALOG_META_KEY,
    );
    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'legacy_model_config_migration', ?)`,
    ).run(`cfg_${randomUUID()}`, PROVIDERS_V2_META_KEY, sha256, serializedV2, nowIso);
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
      },
      timestamp: nowIso,
    });
  });
  return 'migrated';
}

/**
 * ADR-0054/0057: `system_meta.llm_providers_v2` is the single persisted source of truth.
 * Legacy `llm_profiles_v1` / `llm_catalog_v1` keys are read only as a one-way migration
 * fallback when v2 is absent; studio and tier catalog are derived read-only projections.
 */
export function loadModelConfigFromSingleSource(
  db: DatabaseSync,
  fallbackCatalog: TierCatalog,
): PersistedModelConfig {
  const v2Row = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(PROVIDERS_V2_META_KEY) as { value: string } | undefined;
  if (v2Row) {
    try {
      const providersV2 = ProvidersConfigV2Schema.parse(
        safeJsonParse(v2Row.value, ProvidersConfigV2Schema),
      );
      const studio = compileProvidersV2ToStudio(providersV2, undefined);
      const catalog = compileStudioToCatalog(studio, fallbackCatalog);
      return { providersV2, studio, catalog };
    } catch {
      // Corrupt v2 payload falls through to the legacy projection below.
    }
  }
  // Legacy/no persisted v2: the active tier catalog keeps its exact ordered route
  // lists (fallback semantics) while studio and v2 are derived projections.
  const activeCatalog = loadPersistedTierCatalog(db) ?? fallbackCatalog;
  const studio = loadModelStudioConfig(db, activeCatalog);
  const providersV2 = synthesizeProvidersV2FromStudio(studio);
  return { providersV2, studio, catalog: activeCatalog };
}

export async function validateAndPersistProvidersV2(
  db: DatabaseSync,
  rawV2: ProvidersConfigV2,
  existingCatalog: TierCatalog,
  priorMedia: MediaGenerationConfig | null | undefined,
  allowPrivateEgressHosts: readonly string[] = [],
  nowIso = new Date().toISOString(),
): Promise<{
  readonly providersV2: ProvidersConfigV2;
  readonly studio: ModelStudioConfig;
  readonly catalog: TierCatalog;
}> {
  const parsed = ProvidersConfigV2Schema.safeParse(rawV2);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid providers v2 configuration', {
      details: { issues: parsed.error.issues },
    });
  }

  const providersV2 = parsed.data;
  await assertRoutesOutboundSafe(providersV2.providers, allowPrivateEgressHosts);

  const studio = compileProvidersV2ToStudio(providersV2, priorMedia);
  const compiledCatalog = compileStudioToCatalog(studio, existingCatalog);
  const serializedV2 = JSON.stringify(providersV2);
  const sha256 = createHash('sha256').update(serializedV2, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(PROVIDERS_V2_META_KEY, serializedV2, nowIso);
    // Single-source convergence: remove derived/legacy shadow copies.
    db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
      MODEL_PROFILES_META_KEY,
      CATALOG_META_KEY,
    );

    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'runtime_providers_v2_update', ?)`,
    ).run(`cfg_${randomUUID()}`, PROVIDERS_V2_META_KEY, sha256, serializedV2, nowIso);

    appendAuditLog(db, {
      actor: 'user',
      plane: 'capabilities',
      action: 'llm.providers_v2.updated',
      targetRef: PROVIDERS_V2_META_KEY,
      metadata: { provider_count: providersV2.providers.length, sha256 },
      timestamp: nowIso,
    });
  });

  return { providersV2, studio, catalog: compiledCatalog };
}
