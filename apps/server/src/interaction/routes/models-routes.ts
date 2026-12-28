import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  CredentialHandleSchema,
  DECISION_PORT_META_KEY,
  DecisionPortConfigSchema,
  normalizeOrigin,
  safeJsonParse,
} from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import {
  ApiProtocolSchema,
  ExplicitReasoningLevelSchema,
  ModelStudioConfigSchema,
  ProvidersConfigV2Schema,
  ReasoningEffortSchema,
  computeDecisionPortConfigValue,
  inferModelCapabilities,
  loadDecisionPortConfig,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
  type ProvidersConfigV2,
} from '../../llm/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const QuickModelSetupSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    api_key: z.string().max(2048).optional(),
    model_id: z.string().min(1).max(160),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    api_protocol: ApiProtocolSchema.optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .strict();

const ModelConfigSaveSchema = z
  .object({
    providers_v2: ProvidersConfigV2Schema.optional(),
    /** Deprecated compatibility input: converted to canonical providers_v2 before persistence. */
    studio: ModelStudioConfigSchema.optional(),
    inline_secrets: z.record(z.string(), z.string().max(2048)).optional(),
  })
  .strict()
  .refine((val) => (val.providers_v2 !== undefined) !== (val.studio !== undefined), {
    message: 'Provide exactly one of providers_v2 or legacy studio',
  });

const TestModelRequestSchema = z
  .object({
    profile_id: z.string().min(1).max(64).optional(),
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']).optional(),
    api_protocol: ApiProtocolSchema.optional(),
    model_id: z.string().min(1).max(160).optional(),
    credential_handle: CredentialHandleSchema.optional(),
    api_key: z.string().max(2048).optional(),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
    reasoning_levels: z.array(ExplicitReasoningLevelSchema).max(12).optional(),
    reasoning_param_map: z.string().max(4000).optional(),
  })
  .strict();

const PersonalVaultCreateSchema = z
  .object({
    name: z.string().min(1).max(80),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048),
    notes: z.string().max(500).optional(),
  })
  .strict();

const PersonalVaultUpdateSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048).optional(),
    notes: z.string().max(500).nullable().optional(),
  })
  .strict();

interface PersonalVaultRow {
  id: string;
  name: string;
  site_url: string;
  origin: string | null;
  username: string;
  credential_handle: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function maskVaultUsername(username: string): string {
  const clean = username.trim();
  if (!clean) return '';
  const at = clean.indexOf('@');
  if (at > 0) {
    const local = clean.slice(0, at);
    return `${local.slice(0, 1)}***@${clean.slice(at + 1)}`;
  }
  if (clean.length <= 2) return '•••';
  return `${clean.slice(0, 1)}***${clean.slice(-1)}`;
}

function normalizeVaultSiteUrl(siteUrl: string): { siteUrl: string; origin: string | null } {
  const trimmed = siteUrl.trim();
  if (!trimmed) return { siteUrl: '', origin: null };
  const origin = normalizeOrigin(trimmed, { assumeHttps: true });
  if (!origin) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Website must be a valid http(s) URL or hostname so it can be bound to an exact origin',
    );
  }
  return { siteUrl: trimmed, origin };
}

function resolveVaultRowOrigin(row: {
  readonly site_url: string;
  readonly origin: string | null;
}): string | null {
  // A non-null stored origin is authoritative and must normalize cleanly; invalid legacy
  // values are treated as unmatched rather than falling back to another string.
  return row.origin
    ? normalizeOrigin(row.origin)
    : normalizeOrigin(row.site_url, { assumeHttps: true });
}

function personalVaultRowToItem(row: PersonalVaultRow): Record<string, unknown> {
  const origin = resolveVaultRowOrigin(row);
  // Invalid legacy site strings (userinfo/wildcard/non-http) must not echo raw values that
  // could contain embedded credentials; only a clean origin-backed row exposes its input text.
  const safeSiteUrl = origin ? row.site_url : '';
  return {
    id: row.id,
    name: row.name,
    site_url: safeSiteUrl,
    origin,
    username: row.username,
    masked_username: maskVaultUsername(row.username),
    credential_handle: row.credential_handle,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const PERSONAL_VAULT_SELECT =
  'SELECT id, name, site_url, origin, username, credential_handle, notes, created_at, updated_at FROM personal_vault_items';

function assertModelConfigReadableFor(deps: InteractionRouteDeps): void {
  const configError = deps.gateway.getModelConfigError();
  if (!configError) return;
  throw new AiloraError(configError.code, configError.message, {
    details: { recovery: 'restore_config_snapshot_or_save_model_config' },
  });
}

export function readModelConfigPayload(deps: InteractionRouteDeps) {
  assertModelConfigReadableFor(deps);
  const vaultStatus = deps.gateway.getVaultStatus();
  return {
    vault_unlocked: vaultStatus.vault_unlocked,
    configured_handles: vaultStatus.configured_handles,
    providers_v2: deps.gateway.getProvidersV2Config(),
  };
}

export function registerModelsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const ensureVaultUnlocked = () => {
    if (deps.gateway.getVaultStatus().vault_unlocked) return;
    if (!deps.ensureVaultMasterKey) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Vault is locked; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH and restart',
      );
    }
    deps.gateway.unlockOrInitializeVault(deps.ensureVaultMasterKey());
  };

  const assertModelConfigReadable = () => assertModelConfigReadableFor(deps);
  const modelConfigPayload = () => readModelConfigPayload(deps);

  app.get('/api/models/config', (c) => {
    return c.json(modelConfigPayload());
  });

  app.put('/api/models/config', async (c) => {
    const body = await parseJsonRequest(c, ModelConfigSaveSchema);
    ensureVaultUnlocked();
    const priorProviders = deps.gateway.getProvidersV2Config().providers;
    let nextV2: ProvidersConfigV2;
    if (body.providers_v2 !== undefined) {
      nextV2 = body.providers_v2;
    } else if (body.studio !== undefined) {
      // Deprecated compatibility alias: lossless conversion (media/profiles/tiers preserved)
      // followed by the same schema + outbound validation as canonical providers_v2.
      nextV2 = synthesizeProvidersV2FromStudio(body.studio);
    } else {
      throw new AiloraError('ERR_VALIDATION', 'Model configuration payload is required');
    }
    // Structural namespace check BEFORE persisting to SQLite so rejected handles never commit.
    for (const prv of nextV2.providers) {
      deps.gateway.assertModelCredentialHandle(prv.credentialHandle, { allowUnboundNew: true });
    }
    if (nextV2.mediaGeneration?.credentialHandle) {
      deps.gateway.assertModelCredentialHandle(nextV2.mediaGeneration.credentialHandle, {
        allowUnboundNew: true,
      });
    }
    if (body.inline_secrets) {
      for (const handle of Object.keys(body.inline_secrets)) {
        deps.gateway.assertModelCredentialHandle(handle, { allowUnboundNew: true });
      }
    }
    const saved = await deps.gateway.updateProvidersV2Config(nextV2);
    const activeHandles = new Set<string>([
      ...saved.providersV2.providers.map((p) => p.credentialHandle),
      ...(saved.providersV2.mediaGeneration?.credentialHandle
        ? [saved.providersV2.mediaGeneration.credentialHandle]
        : []),
    ]);
    if (body.inline_secrets) {
      for (const [handle, secret] of Object.entries(body.inline_secrets)) {
        // Persist inline secrets only for handles that survived validation in the saved config.
        if (!activeHandles.has(handle)) continue;
        const clean = secret.trim();
        if (clean) {
          deps.gateway.setCredential(handle, clean, { namespace: 'model' });
        }
      }
    }
    const removedHandles: string[] = [];
    for (const prevPrv of priorProviders) {
      if (
        !activeHandles.has(prevPrv.credentialHandle) &&
        deps.gateway.getVaultStatus().configured_handles.includes(prevPrv.credentialHandle)
      ) {
        try {
          if (deps.gateway.deleteCredential(prevPrv.credentialHandle, { namespace: 'model' })) {
            removedHandles.push(prevPrv.credentialHandle);
          }
        } catch {
          // Never delete credentials belonging to non-model vault namespaces.
        }
      }
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'models.config.updated',
        targetRef: `providers:${saved.providersV2.providers.length}`,
        metadata: {
          primaryModelRef: saved.providersV2.assignments.primaryModelRef,
          providerCount: saved.providersV2.providers.length,
          ...(removedHandles.length > 0 ? { removedHandles } : {}),
        },
        timestamp: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...modelConfigPayload() });
  });

  app.get('/api/vault/credentials', (c) => {
    assertModelConfigReadable();
    const status = deps.gateway.getVaultStatus();
    const studio = deps.gateway.getStudioConfig();
    const studioHandles = new Set(studio.profiles.map((p) => p.credentialHandle));
    if (studio.mediaGeneration?.credentialHandle) {
      studioHandles.add(studio.mediaGeneration.credentialHandle);
    }
    const KNOWN_MODEL_ALIASES = new Set(['openai', 'anthropic', 'google', 'custom', 'media_gen']);
    return c.json({
      vault_unlocked: status.vault_unlocked,
      items: status.configured_handles
        .filter((handle) => !handle.startsWith('cred://browser_state_'))
        .map((handle) => {
          const alias = handle.replace(/^cred:\/\//, '');
          const isModel =
            handle.startsWith('cred://prof_') ||
            KNOWN_MODEL_ALIASES.has(alias) ||
            studioHandles.has(handle);
          return {
            handle,
            alias,
            kind: isModel ? ('model' as const) : ('custom' as const),
          };
        }),
    });
  });

  app.post('/api/models/vault/unlock', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ master_key: z.string().min(16).max(512) }).strict(),
    );
    const result = deps.gateway.unlockOrInitializeVault(body.master_key);
    void deps.sameHostRunner?.reloadIfRunning().catch(() => undefined);
    return c.json(result);
  });

  app.put('/api/models/credentials', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          handle: CredentialHandleSchema,
          secret: z.string().min(1).max(2048),
        })
        .strict(),
    );
    ensureVaultUnlocked();
    const handles = deps.gateway.setCredential(body.handle, body.secret, { namespace: 'model' });
    return c.json({ ok: true, configured_handles: handles });
  });

  app.delete('/api/models/credentials/:alias', (c) => {
    const handle = CredentialHandleSchema.parse(`cred://${c.req.param('alias')}`);
    const deleted = deps.gateway.deleteCredential(handle, { namespace: 'model' });
    if (!deleted) {
      throw new AiloraError('ERR_NOT_FOUND', `Credential handle "${handle}" not found`);
    }
    return c.json({ ok: true, ...deps.gateway.getVaultStatus() });
  });

  app.post('/api/models/quick-setup', async (c) => {
    const body = await parseJsonRequest(c, QuickModelSetupSchema);
    const credHandle =
      body.provider === 'openai'
        ? 'cred://openai'
        : body.provider === 'anthropic'
          ? 'cred://anthropic'
          : body.provider === 'google'
            ? 'cred://google'
            : 'cred://custom';

    ensureVaultUnlocked();

    const baseUrl = body.base_url?.trim() ? body.base_url.trim() : undefined;
    const inferred = inferModelCapabilities({
      provider: body.provider,
      modelId: body.model_id.trim(),
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
    });
    const resolvedProtocol = body.api_protocol ?? inferred.protocol;
    const candidate = {
      provider: body.provider,
      modelId: body.model_id.trim(),
      credentialHandle: credHandle,
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.allow_private_host ? { allowPrivateHost: true } : {}),
      ...(resolvedProtocol !== undefined ? { apiProtocol: resolvedProtocol } : {}),
      ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
      contextWindow: inferred.contextWindow,
      maxOutputTokens: inferred.maxOutputTokens,
      capabilities: inferred.capabilities,
      // Leave custom overrides empty so runtime/UI use the live catalog (effective dates and
      // peak-hour windows) instead of freezing a snapshot as a custom override.
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const nextCatalog = {
      ...deps.gateway.getCatalog(),
      balanced: [candidate],
      fast_cheap: [candidate],
      deep: [candidate],
    };
    // Validate & persist provider config BEFORE mutating the vault credential so a rejected
    // SSRF or invalid base_url never overwrites an existing key.
    await deps.gateway.updateProvidersV2Config(
      synthesizeProvidersV2FromStudio(synthesizeStudioFromCatalog(nextCatalog)),
    );

    if (body.api_key && body.api_key.trim().length > 0) {
      deps.gateway.setCredential(credHandle, body.api_key.trim(), { namespace: 'model' });
    } else if (body.base_url && body.allow_private_host) {
      if (!deps.gateway.getVaultStatus().configured_handles.includes(credHandle)) {
        deps.gateway.setCredential(credHandle, 'local-ollama', { namespace: 'model' });
      }
    }
    return c.json({ ok: true, ...modelConfigPayload() });
  });

  app.post('/api/models/test', async (c) => {
    const raw = await c.req.text();
    const parsedBody = raw.trim()
      ? safeJsonParse(raw, TestModelRequestSchema)
      : TestModelRequestSchema.parse({});
    const result = await deps.gateway.testConnection({
      profileId: parsedBody.profile_id,
      provider: parsedBody.provider,
      apiProtocol: parsedBody.api_protocol,
      modelId: parsedBody.model_id,
      credentialHandle: parsedBody.credential_handle,
      apiKey: parsedBody.api_key,
      baseUrl: parsedBody.base_url,
      allowPrivateHost: parsedBody.allow_private_host,
      reasoningEffort: parsedBody.reasoning_effort,
      reasoningLevels: parsedBody.reasoning_levels,
      reasoningParamMap: parsedBody.reasoning_param_map,
    });
    return c.json(result);
  });

  app.get('/api/settings/catalog', (c) => {
    return c.json(deps.gateway.getBundledCatalogInfo());
  });

  app.get('/api/personal-vault', (c) => {
    const rows = deps.db
      .prepare(`${PERSONAL_VAULT_SELECT} ORDER BY updated_at DESC`)
      .all() as unknown as PersonalVaultRow[];
    return c.json({
      vault_unlocked: deps.gateway.getVaultStatus().vault_unlocked,
      items: rows.map(personalVaultRowToItem),
    });
  });

  app.post('/api/personal-vault', async (c) => {
    const body = await parseJsonRequest(c, PersonalVaultCreateSchema);
    ensureVaultUnlocked();
    const { siteUrl, origin } = normalizeVaultSiteUrl(body.site_url ?? '');
    const id = `pvi_${randomUUID().slice(0, 12)}`;
    const handle = `cred://pvault_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();

    deps.gateway.setCredential(handle, body.secret, { namespace: 'personal' });
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO personal_vault_items (
           id, name, site_url, origin, username, credential_handle, notes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          siteUrl,
          origin,
          (body.username ?? '').trim(),
          handle,
          body.notes ? body.notes.trim() : null,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.created',
        targetRef: id,
        metadata: { name: body.name.trim(), site_url: siteUrl, origin },
        timestamp: nowIso,
      });
    });

    const created = deps.db
      .prepare(`${PERSONAL_VAULT_SELECT} WHERE id = ?`)
      .get(id) as unknown as PersonalVaultRow;
    return c.json({ item: personalVaultRowToItem(created) }, 201);
  });

  app.patch('/api/personal-vault/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, PersonalVaultUpdateSchema);
    const existing = deps.db.prepare(`${PERSONAL_VAULT_SELECT} WHERE id = ?`).get(id) as unknown as
      PersonalVaultRow | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    const normalizedSite =
      body.site_url !== undefined
        ? normalizeVaultSiteUrl(body.site_url)
        : {
            siteUrl: existing.site_url,
            origin: resolveVaultRowOrigin(existing),
          };
    ensureVaultUnlocked();
    if (body.secret !== undefined) {
      deps.gateway.setCredential(existing.credential_handle, body.secret, {
        namespace: 'personal',
      });
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `UPDATE personal_vault_items
         SET name = ?, site_url = ?, origin = ?, username = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
        )
        .run(
          body.name !== undefined ? body.name.trim() : existing.name,
          normalizedSite.siteUrl,
          normalizedSite.origin,
          body.username !== undefined ? body.username.trim() : existing.username,
          body.notes !== undefined
            ? body.notes === null
              ? null
              : body.notes.trim()
            : existing.notes,
          nowIso,
          id,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.updated',
        targetRef: id,
        metadata: {
          rotated_secret: body.secret !== undefined,
          origin: normalizedSite.origin,
        },
        timestamp: nowIso,
      });
    });

    const updated = deps.db
      .prepare(`${PERSONAL_VAULT_SELECT} WHERE id = ?`)
      .get(id) as unknown as PersonalVaultRow;
    return c.json({ item: personalVaultRowToItem(updated) });
  });

  app.delete('/api/personal-vault/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.db
      .prepare('SELECT id, credential_handle FROM personal_vault_items WHERE id = ?')
      .get(id) as { id: string; credential_handle: string } | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    ensureVaultUnlocked();
    deps.gateway.deleteCredential(existing.credential_handle);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db.prepare('DELETE FROM personal_vault_items WHERE id = ?').run(id);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.deleted',
        targetRef: id,
        timestamp: nowIso,
      });
    });
    return c.json({ ok: true, id });
  });

  app.get('/api/settings/decision-port', (c) => {
    const vaultStatus = deps.gateway.getVaultStatus();
    return c.json({
      config: loadDecisionPortConfig(deps.db),
      vault_unlocked: vaultStatus.vault_unlocked,
    });
  });

  app.put('/api/settings/decision-port', async (c) => {
    const body = await parseJsonRequest(c, DecisionPortConfigSchema);
    const config = DecisionPortConfigSchema.parse(body);
    if (config.api_key_ref) {
      if (!deps.gateway.getVaultStatus().vault_unlocked && deps.ensureVaultMasterKey) {
        deps.gateway.unlockOrInitializeVault(deps.ensureVaultMasterKey());
      }
      deps.gateway.assertModelCredentialHandle(config.api_key_ref, { allowUnboundNew: true });
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(DECISION_PORT_META_KEY, computeDecisionPortConfigValue(config), nowIso);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'settings.decision_port.updated',
        targetRef: DECISION_PORT_META_KEY,
        metadata: {
          mode: config.mode,
          has_api_key_ref: Boolean(config.api_key_ref),
          timeout_ms: config.timeout_ms,
        },
        timestamp: nowIso,
      });
    });
    const vaultStatus = deps.gateway.getVaultStatus();
    return c.json({ config, vault_unlocked: vaultStatus.vault_unlocked });
  });
}
