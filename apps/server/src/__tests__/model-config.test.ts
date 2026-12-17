import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  CATALOG_META_KEY,
  MODEL_PROFILES_META_KEY,
  ModelGateway,
  PROVIDERS_V2_META_KEY,
  ProvidersConfigV2Schema,
  migrateLegacyModelConfig,
  synthesizeProvidersV2FromStudio,
  type ModelStudioConfig,
  type ProvidersConfigV2,
  type TierCatalog,
} from '../llm/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const fallbackCatalog: TierCatalog = {
  balanced: [
    {
      provider: 'openai',
      modelId: 'fallback-chat',
      credentialHandle: 'cred://openai',
      inputCostPer1M: 0.5,
      outputCostPer1M: 1.0,
    },
  ],
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-model-config-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('model-config-test-master-key');
  return {
    db,
    vault,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function insertMeta(db: ReturnType<typeof openAiloraDatabase>, key: string, value: unknown) {
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, typeof value === 'string' ? value : JSON.stringify(value), '2026-12-18T00:00:00.000Z');
}

function llmMetaKeys(db: ReturnType<typeof openAiloraDatabase>): string[] {
  return (
    db.prepare("SELECT key FROM system_meta WHERE key LIKE 'llm_%' ORDER BY key").all() as Array<{
      key: string;
    }>
  ).map((row) => row.key);
}

describe('Model configuration single-source migration and reload', () => {
  it('leaves a fresh database untouched and keeps the injected fallback catalog', () => {
    const h = setup();
    try {
      expect(migrateLegacyModelConfig(h.db)).toBe('none');
      expect(llmMetaKeys(h.db)).toEqual([]);
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      expect(gateway.getCatalog().balanced?.[0]?.modelId).toBe('fallback-chat');
      expect(llmMetaKeys(h.db)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('migrates legacy tier catalog into canonical llm_providers_v2 on gateway startup', () => {
    const h = setup();
    try {
      insertMeta(h.db, CATALOG_META_KEY, {
        balanced: [
          {
            provider: 'openai',
            modelId: 'legacy-chat',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.5,
            outputCostPer1M: 1.0,
          },
        ],
      });
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      expect(gateway.getProvidersV2Config().providers[0]?.models[0]?.modelId).toBe('legacy-chat');
      expect(gateway.getCatalog().balanced?.[0]?.modelId).toBe('legacy-chat');
      const snapshots = (
        h.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM config_snapshots WHERE reason = 'legacy_model_config_migration'",
          )
          .get() as { cnt: number }
      ).cnt;
      expect(snapshots).toBe(1);
      const audit = h.db
        .prepare("SELECT action FROM audit_logs WHERE action = 'llm.providers_v2.migrated'")
        .all() as Array<{ action: string }>;
      expect(audit).toHaveLength(1);
      expect(migrateLegacyModelConfig(h.db)).toBe('none');
    } finally {
      h.cleanup();
    }
  });

  it('migrates legacy studio profiles into canonical llm_providers_v2', () => {
    const h = setup();
    try {
      const legacyStudio: ModelStudioConfig = {
        profiles: [
          {
            id: 'prof_legacy',
            name: 'Legacy Studio Model',
            provider: 'openai_compatible',
            apiProtocol: 'openai_chat',
            modelId: 'legacy-studio-chat',
            credentialHandle: 'cred://legacy',
            baseUrl: 'https://legacy.example/v1',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
        defaultProfileId: 'prof_legacy',
        assignments: { dialogue: 'prof_legacy', creation: 'prof_legacy' },
        mediaGeneration: null,
      };
      insertMeta(h.db, MODEL_PROFILES_META_KEY, legacyStudio);
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      const provider = gateway.getProvidersV2Config().providers[0];
      expect(provider?.baseUrl).toBe('https://legacy.example/v1');
      expect(provider?.credentialHandle).toBe('cred://legacy');
      expect(provider?.models[0]?.modelId).toBe('legacy-studio-chat');
      expect(gateway.getPrimaryRouteMeta('dialogue').route?.modelId).toBe('legacy-studio-chat');
    } finally {
      h.cleanup();
    }
  });

  it('prunes stale legacy shadow keys when a valid canonical v2 payload already exists', () => {
    const h = setup();
    try {
      const canonical = synthesizeProvidersV2FromStudio({
        profiles: [
          {
            id: 'prof_v2',
            name: 'Canonical V2 Model',
            provider: 'openai',
            modelId: 'canonical-v2-chat',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        defaultProfileId: 'prof_v2',
        assignments: { dialogue: 'prof_v2' },
      });
      insertMeta(h.db, PROVIDERS_V2_META_KEY, canonical);
      insertMeta(h.db, CATALOG_META_KEY, fallbackCatalog);
      insertMeta(h.db, MODEL_PROFILES_META_KEY, {
        profiles: [],
        defaultProfileId: null,
        assignments: {},
      });
      expect(migrateLegacyModelConfig(h.db)).toBe('pruned');
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      const stored = JSON.parse(
        (
          h.db
            .prepare('SELECT value FROM system_meta WHERE key = ?')
            .get(PROVIDERS_V2_META_KEY) as {
            value: string;
          }
        ).value,
      ) as { providers: Array<{ models: Array<{ modelId: string }> }> };
      expect(stored.providers[0]?.models[0]?.modelId).toBe('canonical-v2-chat');
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'llm.providers_v2.legacy_keys_pruned'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('repairs corrupt canonical v2 from valid legacy keys and leaves invalid legacy data untouched', () => {
    const h = setup();
    try {
      insertMeta(h.db, PROVIDERS_V2_META_KEY, '{not-json');
      insertMeta(h.db, CATALOG_META_KEY, {
        balanced: [
          {
            provider: 'openai',
            modelId: 'recovered-legacy-chat',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
      });
      expect(migrateLegacyModelConfig(h.db)).toBe('migrated');
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      const stored = JSON.parse(
        (
          h.db
            .prepare('SELECT value FROM system_meta WHERE key = ?')
            .get(PROVIDERS_V2_META_KEY) as {
            value: string;
          }
        ).value,
      ) as { providers: Array<{ models: Array<{ modelId: string }> }> };
      expect(stored.providers[0]?.models[0]?.modelId).toBe('recovered-legacy-chat');
      const audit = h.db
        .prepare("SELECT metadata_json FROM audit_logs WHERE action = 'llm.providers_v2.migrated'")
        .get() as { metadata_json: string } | undefined;
      expect(audit?.metadata_json).toContain('"replaced_invalid_v2":true');

      const h2 = setup();
      try {
        insertMeta(h2.db, CATALOG_META_KEY, '{also-not-json');
        expect(migrateLegacyModelConfig(h2.db)).toBe('none');
        expect(llmMetaKeys(h2.db)).toEqual([CATALOG_META_KEY]);
        const gateway = new ModelGateway({ db: h2.db, vault: h2.vault, catalog: fallbackCatalog });
        expect(gateway.getCatalog().balanced?.[0]?.modelId).toBe('fallback-chat');
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });

  it('migrates legacy catalog losslessly with embedding routes, per-tier overrides and raw archive', () => {
    const h = setup();
    try {
      const legacyCatalog: TierCatalog = {
        balanced: [
          {
            provider: 'openai',
            modelId: 'shared-model',
            credentialHandle: 'cred://openai',
            reasoningEffort: 'low',
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
        deep: [
          {
            provider: 'openai',
            modelId: 'shared-model',
            credentialHandle: 'cred://openai',
            reasoningEffort: 'high',
            inputCostPer1M: 3,
            outputCostPer1M: 4,
          },
        ],
        fast_cheap: [
          {
            provider: 'openai',
            modelId: 'mini-model',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.5,
            outputCostPer1M: 1,
          },
        ],
        embedding: [
          {
            provider: 'openai',
            modelId: 'embed-model',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.1,
            outputCostPer1M: 0,
          },
        ],
      };
      insertMeta(h.db, CATALOG_META_KEY, legacyCatalog);
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: fallbackCatalog,
      });
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      const v2 = gateway.getProvidersV2Config();
      const allModels = v2.providers.flatMap((p) => p.models);
      const sharedModels = allModels.filter((m) => m.modelId === 'shared-model');
      expect(sharedModels).toHaveLength(2);
      expect(sharedModels.map((m) => m.reasoningEffort).sort()).toEqual(['high', 'low']);
      expect(sharedModels.map((m) => m.inputCostPer1M).sort()).toEqual([1, 3]);
      expect(allModels.some((m) => m.modelId === 'embed-model' && m.kind === 'embedding')).toBe(
        true,
      );
      expect(gateway.getCatalog().balanced?.[0]).toMatchObject({
        modelId: 'shared-model',
        reasoningEffort: 'low',
        inputCostPer1M: 1,
      });
      expect(gateway.getCatalog().deep?.[0]).toMatchObject({
        modelId: 'shared-model',
        reasoningEffort: 'high',
        inputCostPer1M: 3,
      });
      expect(gateway.getCatalog().fast_cheap?.[0]?.modelId).toBe('mini-model');
      expect(gateway.getCatalog().embedding?.[0]?.modelId).toBe('embed-model');
      const archive = h.db
        .prepare(
          "SELECT content_json FROM config_snapshots WHERE reason = 'legacy_model_config_archive'",
        )
        .get() as { content_json: string } | undefined;
      expect(archive).toBeDefined();
      const archived = JSON.parse(archive!.content_json) as { llm_catalog_v1?: string };
      expect(
        (JSON.parse(archived.llm_catalog_v1!) as { deep: Array<{ reasoningEffort: string }> })
          .deep[0]?.reasoningEffort,
      ).toBe('high');
    } finally {
      h.cleanup();
    }
  });

  it('migrates legacy studio mediaGeneration losslessly (standalone, profile override and disabled)', () => {
    const h = setup();
    try {
      const standaloneMedia = {
        enabled: true,
        provider: 'openai_compatible' as const,
        modelId: 'img-standalone',
        credentialHandle: 'cred://img',
        baseUrl: 'https://img.example/v1',
        allowPrivateHost: true,
      };
      const studio: ModelStudioConfig = {
        profiles: [
          {
            id: 'prof_chat',
            name: 'Chat',
            provider: 'openai',
            modelId: 'gpt-x',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        defaultProfileId: 'prof_chat',
        assignments: { dialogue: 'prof_chat' },
        mediaGeneration: standaloneMedia,
      };
      insertMeta(h.db, MODEL_PROFILES_META_KEY, studio);
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: fallbackCatalog,
      });
      const v2 = gateway.getProvidersV2Config();
      expect(v2.mediaGeneration).toEqual(standaloneMedia);
      expect(v2.assignments.media).toBeTruthy();
      const imageModel = v2.providers.flatMap((p) => p.models).find((m) => m.id === 'media_image');
      expect(imageModel).toMatchObject({ modelId: 'img-standalone', kind: 'image' });
      const mediaProvider = v2.providers.find((p) => p.models.some((m) => m.id === 'media_image'));
      expect(mediaProvider?.baseUrl).toBe('https://img.example/v1');
      expect(gateway.getStudioConfig().mediaGeneration).toEqual(standaloneMedia);
    } finally {
      h.cleanup();
    }

    const h2 = setup();
    try {
      const overrideMedia = {
        enabled: true,
        profileId: 'prof_img',
        provider: 'openai_compatible' as const,
        modelId: 'override-image',
        credentialHandle: 'cred://img',
        baseUrl: 'https://override.example/v1',
      };
      const studio: ModelStudioConfig = {
        profiles: [
          {
            id: 'prof_chat',
            name: 'Chat',
            provider: 'openai',
            modelId: 'gpt-x',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          {
            id: 'prof_img',
            name: 'Image',
            provider: 'openai_compatible',
            modelId: 'base-image',
            credentialHandle: 'cred://img',
            baseUrl: 'https://base.example/v1',
            modelKind: 'image',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        defaultProfileId: 'prof_chat',
        assignments: { dialogue: 'prof_chat' },
        mediaGeneration: overrideMedia,
      };
      insertMeta(h2.db, MODEL_PROFILES_META_KEY, studio);
      const gateway = new ModelGateway({
        db: h2.db,
        vault: h2.vault,
        catalog: fallbackCatalog,
      });
      const v2 = gateway.getProvidersV2Config();
      expect(v2.mediaGeneration).toEqual(overrideMedia);
      expect(v2.assignments.media).toContain(':prof_img');
      expect(gateway.getStudioConfig().mediaGeneration).toEqual(overrideMedia);
    } finally {
      h2.cleanup();
    }

    const h3 = setup();
    try {
      const disabledMedia = {
        enabled: false,
        provider: 'openai' as const,
        modelId: 'img-disabled',
        credentialHandle: 'cred://img',
      };
      insertMeta(h3.db, MODEL_PROFILES_META_KEY, {
        profiles: [],
        defaultProfileId: null,
        assignments: {},
        mediaGeneration: disabledMedia,
      } satisfies ModelStudioConfig);
      const gateway = new ModelGateway({
        db: h3.db,
        vault: h3.vault,
        catalog: fallbackCatalog,
      });
      expect(gateway.getProvidersV2Config().mediaGeneration).toEqual(disabledMedia);
      expect(gateway.getStudioConfig().mediaGeneration).toEqual(disabledMedia);
    } finally {
      h3.cleanup();
    }
  });

  it('quarantines corrupt v2 without valid legacy and leaves invalid legacy untouched', () => {
    const h = setup();
    try {
      insertMeta(h.db, PROVIDERS_V2_META_KEY, '{not-json');
      expect(migrateLegacyModelConfig(h.db)).toBe('quarantined');
      expect(llmMetaKeys(h.db)).toEqual([]);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM config_snapshots WHERE reason = 'corrupt_model_config_quarantined'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'llm.providers_v2.corrupt_quarantined'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
      expect(migrateLegacyModelConfig(h.db)).toBe('none');
    } finally {
      h.cleanup();
    }

    const h2 = setup();
    try {
      insertMeta(h2.db, PROVIDERS_V2_META_KEY, '{bad-v2');
      insertMeta(h2.db, CATALOG_META_KEY, '{bad-legacy');
      expect(migrateLegacyModelConfig(h2.db)).toBe('quarantined');
      expect(llmMetaKeys(h2.db)).toEqual([CATALOG_META_KEY]);
      const gateway = new ModelGateway({
        db: h2.db,
        vault: h2.vault,
        catalog: fallbackCatalog,
      });
      expect(gateway.getCatalog().balanced?.[0]?.modelId).toBe('fallback-chat');
    } finally {
      h2.cleanup();
    }
  });

  it('derives empty projections after clearing providers and reload', async () => {
    const h = setup();
    try {
      // Incomplete custom-provider drafts remain savable for the progressive editor; route
      // creation fails closed at runtime when openai_compatible has no baseUrl.
      const draftV2 = {
        version: 2,
        providers: [
          {
            id: 'prv_draft',
            name: 'Draft',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            credentialHandle: 'cred://draft',
            enabled: true,
            models: [],
          },
        ],
        assignments: { primaryModelRef: null },
      };
      expect(ProvidersConfigV2Schema.safeParse(draftV2).success).toBe(true);

      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: fallbackCatalog,
      });
      const withMedia = {
        version: 2 as const,
        providers: [
          {
            id: 'prv_p',
            name: 'P',
            providerKind: 'openai' as const,
            apiProtocol: 'openai_responses' as const,
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [
              {
                id: 'mdl_chat',
                modelId: 'chat',
                kind: 'chat' as const,
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_img',
                modelId: 'img',
                kind: 'image' as const,
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_embed',
                modelId: 'embed',
                kind: 'embedding' as const,
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'prv_p:mdl_chat',
          dialogue: 'prv_p:mdl_chat',
          media: 'prv_p:mdl_img',
        },
        mediaGeneration: {
          enabled: true,
          profileId: 'mdl_img',
          provider: 'openai' as const,
          modelId: 'img',
          credentialHandle: 'cred://openai',
        },
      } satisfies ProvidersConfigV2;
      await gateway.updateProvidersV2Config(withMedia);
      expect(gateway.getStudioConfig().mediaGeneration).not.toBeNull();
      expect(gateway.getCatalog().embedding?.[0]?.modelId).toBe('embed');

      const empty: ProvidersConfigV2 = {
        version: 2,
        providers: [],
        assignments: { primaryModelRef: null, media: null },
        mediaGeneration: null,
      };
      await gateway.updateProvidersV2Config(empty);
      expect(gateway.getStudioConfig().mediaGeneration).toBeNull();
      expect(gateway.getCatalog().balanced).toBeUndefined();
      expect(gateway.getCatalog().embedding).toBeUndefined();
      gateway.reloadModelConfig();
      expect(gateway.getProvidersV2Config().providers).toEqual([]);
      expect(gateway.getStudioConfig().mediaGeneration).toBeNull();
    } finally {
      h.cleanup();
    }
  });
});
