import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AiloraError, CredentialHandleSchema, safeJsonParse } from '@ailora/protocol';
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

export const CATALOG_META_KEY = 'llm_catalog_v1';
export const MODEL_PROFILES_META_KEY = 'llm_profiles_v1';

export const ReasoningEffortSchema = z.enum(['default', 'off', 'low', 'medium', 'high']);
export const ApiProtocolSchema = z.enum([
  'openai_responses',
  'openai_chat',
  'anthropic_messages',
  'google_genai',
]);
export const ModelKindSchema = z.enum(['chat', 'embedding', 'image']);
export const ModelCapabilitiesSchema = z
  .object({
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    audio: z.boolean().optional(),
    video: z.boolean().optional(),
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    promptCaching: z.boolean().optional(),
  })
  .strict();

export const ModelRouteCandidateSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
    apiProtocol: ApiProtocolSchema.optional(),
    modelKind: ModelKindSchema.optional(),
    contextWindow: z.number().int().min(1024).max(4_000_000).optional(),
    maxOutputTokens: z.number().int().min(128).max(256_000).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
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
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
    apiProtocol: ApiProtocolSchema.optional(),
    modelKind: ModelKindSchema.optional(),
    contextWindow: z.number().int().min(1024).max(4_000_000).optional(),
    maxOutputTokens: z.number().int().min(128).max(256_000).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    inputCostPer1M: z.number().nonnegative().default(0),
    outputCostPer1M: z.number().nonnegative().default(0),
    cacheReadCostPer1M: z.number().nonnegative().optional(),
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
    ...(caps.promptCaching !== undefined ? { promptCaching: caps.promptCaching } : {}),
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
      ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
      ...(c.allowPrivateHost !== undefined ? { allowPrivateHost: c.allowPrivateHost } : {}),
      ...(c.apiProtocol !== undefined ? { apiProtocol: c.apiProtocol } : {}),
      ...(c.modelKind !== undefined ? { modelKind: c.modelKind } : {}),
      ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
      ...(c.maxOutputTokens !== undefined ? { maxOutputTokens: c.maxOutputTokens } : {}),
      ...(c.capabilities !== undefined ? { capabilities: c.capabilities } : {}),
      ...(c.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: c.cacheReadCostPer1M } : {}),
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

  const compiled: TierCatalog = {
    balanced: pickList(studio.assignments.dialogue, studio.defaultProfileId),
    deep: pickList(studio.assignments.creation, studio.assignments.dialogue),
    fast_cheap: pickList(
      studio.assignments.quick ?? studio.assignments.steward,
      studio.assignments.watch,
    ),
    ...(existingCatalog.embedding ? { embedding: existingCatalog.embedding } : {}),
  };
  return compiled;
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

export async function validateAndPersistTierCatalog(
  db: DatabaseSync,
  rawCatalog: TierCatalog,
  allowPrivateEgressHosts: readonly string[] = [],
  nowIso = new Date().toISOString(),
): Promise<TierCatalog> {
  const parsed = TierCatalogSchema.safeParse(rawCatalog);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid model tier catalog configuration', {
      details: { issues: parsed.error.issues },
    });
  }

  const catalog = normalizeCatalog(parsed.data);
  const tiers: readonly ModelTier[] = ['fast_cheap', 'balanced', 'deep', 'embedding'];
  for (const tier of tiers) {
    await assertRoutesOutboundSafe(catalog[tier] ?? [], allowPrivateEgressHosts);
  }

  const serialized = JSON.stringify(catalog);
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(CATALOG_META_KEY, serialized, nowIso);

    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'runtime_model_catalog_update', ?)`,
    ).run(`cfg_${randomUUID()}`, CATALOG_META_KEY, sha256, serialized, nowIso);

    appendAuditLog(db, {
      actor: 'user',
      plane: 'capabilities',
      action: 'llm.catalog.updated',
      targetRef: CATALOG_META_KEY,
      metadata: { sha256 },
      timestamp: nowIso,
    });
  });

  return catalog;
}

export async function validateAndPersistModelStudio(
  db: DatabaseSync,
  rawStudio: ModelStudioConfig,
  existingCatalog: TierCatalog,
  allowPrivateEgressHosts: readonly string[] = [],
  nowIso = new Date().toISOString(),
): Promise<{ readonly studio: ModelStudioConfig; readonly catalog: TierCatalog }> {
  const parsed = ModelStudioConfigSchema.safeParse(rawStudio);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid model studio configuration', {
      details: { issues: parsed.error.issues },
    });
  }

  const studio = parsed.data;
  await assertRoutesOutboundSafe(studio.profiles, allowPrivateEgressHosts);
  if (studio.mediaGeneration?.baseUrl) {
    await assertRoutesOutboundSafe([studio.mediaGeneration], allowPrivateEgressHosts);
  }

  const compiledCatalog = compileStudioToCatalog(studio, existingCatalog);
  const serializedStudio = JSON.stringify(studio);
  const serializedCatalog = JSON.stringify(compiledCatalog);
  const sha256 = createHash('sha256').update(serializedStudio, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(MODEL_PROFILES_META_KEY, serializedStudio, nowIso);

    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(CATALOG_META_KEY, serializedCatalog, nowIso);

    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'runtime_model_studio_update', ?)`,
    ).run(`cfg_${randomUUID()}`, MODEL_PROFILES_META_KEY, sha256, serializedStudio, nowIso);

    appendAuditLog(db, {
      actor: 'user',
      plane: 'capabilities',
      action: 'llm.studio.updated',
      targetRef: MODEL_PROFILES_META_KEY,
      metadata: { profile_count: studio.profiles.length, sha256 },
      timestamp: nowIso,
    });
  });

  return { studio, catalog: compiledCatalog };
}
