import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AiloraError, CredentialHandleSchema, safeJsonParse } from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { validateOutboundUrl } from '../vault/index.js';
import type { ModelRouteCandidate, ModelTier, TierCatalog } from './catalog.js';

export const CATALOG_META_KEY = 'llm_catalog_v1';

export const ModelRouteCandidateSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    modelId: z.string().min(1).max(160),
    credentialHandle: CredentialHandleSchema,
    baseUrl: z.string().url().optional(),
    allowPrivateHost: z.boolean().optional(),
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

function normalizeCatalog(raw: z.input<typeof TierCatalogSchema>): TierCatalog {
  const result: Partial<Record<ModelTier, readonly ModelRouteCandidate[] | undefined>> = {};
  for (const tier of ['fast_cheap', 'balanced', 'deep', 'embedding'] as const) {
    const routes = raw[tier];
    if (routes !== undefined) {
      result[tier] = routes.map((r) => ({
        provider: r.provider,
        modelId: r.modelId,
        credentialHandle: r.credentialHandle,
        inputCostPer1M: r.inputCostPer1M ?? 0,
        outputCostPer1M: r.outputCostPer1M ?? 0,
        ...(r.baseUrl !== undefined ? { baseUrl: r.baseUrl } : {}),
        ...(r.allowPrivateHost !== undefined ? { allowPrivateHost: r.allowPrivateHost } : {}),
        ...(r.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: r.cacheReadCostPer1M } : {}),
      }));
    }
  }
  return result;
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
    const routes = catalog[tier] ?? [];
    for (const route of routes) {
      if (!route.baseUrl) continue;
      const host = new URL(route.baseUrl).hostname.toLowerCase();
      const allowedHosts = route.allowPrivateHost
        ? [...allowPrivateEgressHosts, host]
        : allowPrivateEgressHosts;
      await validateOutboundUrl(route.baseUrl, { allowPrivateHosts: allowedHosts });
    }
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
