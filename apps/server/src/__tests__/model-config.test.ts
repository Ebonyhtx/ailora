import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  CATALOG_META_KEY,
  MODEL_PROFILES_META_KEY,
  ModelGateway,
  PROVIDERS_V2_META_KEY,
  ProvidersConfigV2Schema,
  loadModelConfigFromSingleSource,
  migrateLegacyModelConfig,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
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
        expect(() => loadModelConfigFromSingleSource(h2.db, fallbackCatalog)).toThrowError(
          AiloraError,
        );
        const gateway = new ModelGateway({ db: h2.db, vault: h2.vault, catalog: fallbackCatalog });
        expect(gateway.getModelConfigError()?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
        expect(gateway.isTierReady('balanced')).toBe(false);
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

  it('repairs legacy valid v2 duplicate provider/model ids instead of quarantining the config', () => {
    const h = setup();
    try {
      const legacyV2 = {
        version: 2,
        providers: [
          {
            id: 'prv_same',
            name: 'First',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [
              {
                id: 'm1',
                modelId: 'gpt-a',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
          {
            id: 'prv_same',
            name: 'Duplicate provider id',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai2',
            enabled: true,
            models: [
              {
                id: 'm1',
                modelId: 'gpt-b',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'prv_same:m1',
          dialogue: 'prv_same:m1',
        },
      };
      expect(ProvidersConfigV2Schema.safeParse(legacyV2).success).toBe(false);
      insertMeta(h.db, PROVIDERS_V2_META_KEY, legacyV2);
      expect(migrateLegacyModelConfig(h.db)).toBe('repaired');
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
      const stored = JSON.parse(
        (
          h.db
            .prepare('SELECT value FROM system_meta WHERE key = ?')
            .get(PROVIDERS_V2_META_KEY) as { value: string }
        ).value,
      ) as ProvidersConfigV2;
      expect(ProvidersConfigV2Schema.safeParse(stored).success).toBe(true);
      const providerIds = stored.providers.map((p) => p.id);
      expect(new Set(providerIds).size).toBe(2);
      expect(providerIds[0]).toBe('prv_same');
      const modelIds = stored.providers.flatMap((p) => p.models.map((m) => m.id));
      expect(new Set(modelIds).size).toBe(2);
      expect(stored.providers[0]?.models[0]?.modelId).toBe('gpt-a');
      expect(stored.providers[1]?.models[0]?.modelId).toBe('gpt-b');
      expect(stored.assignments.primaryModelRef).toBe('prv_same:m1');
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      expect(gateway.getProvidersV2Config().providers).toHaveLength(2);
      expect(gateway.getPrimaryRouteMeta('dialogue').route?.modelId).toBe('gpt-a');
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM config_snapshots WHERE reason = 'providers_v2_duplicate_ids_repaired_raw'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      h.cleanup();
    }

    const h2 = setup();
    try {
      insertMeta(h2.db, PROVIDERS_V2_META_KEY, {
        version: 2,
        providers: [
          {
            id: 'p',
            name: 'First',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [
              {
                id: 'm1',
                modelId: 'gpt-a',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
          {
            id: 'p',
            name: 'Second',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai2',
            enabled: true,
            models: [
              {
                id: 'm2',
                modelId: 'gpt-b',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'p:m1',
          dialogue: 'p:m1',
          worker: 'p:m2',
        },
      });
      expect(migrateLegacyModelConfig(h2.db)).toBe('repaired');
      const repairedGateway = new ModelGateway({
        db: h2.db,
        vault: h2.vault,
        catalog: fallbackCatalog,
      });
      const repairedV2 = repairedGateway.getProvidersV2Config();
      expect(repairedV2.assignments.primaryModelRef).toBe('p:m1');
      expect(repairedV2.assignments.dialogue).toBe('p:m1');
      expect(repairedV2.assignments.worker).toBe('p_2:m2');
      expect(repairedGateway.getPrimaryRouteMeta('creation').route?.modelId).toBe('gpt-b');
    } finally {
      h2.cleanup();
    }
  });

  it('survives duplicate legacy studio profile ids and merges empty studio assignments with catalog tiers', () => {
    const h = setup();
    try {
      const duplicateProfiles: ModelStudioConfig = {
        profiles: [
          {
            id: 'prof_dup',
            name: 'First',
            provider: 'openai',
            modelId: 'gpt-first',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          {
            id: 'prof_dup',
            name: 'Second',
            provider: 'openai',
            modelId: 'gpt-second',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        defaultProfileId: 'prof_dup',
        assignments: { dialogue: 'prof_dup' },
      };
      insertMeta(h.db, MODEL_PROFILES_META_KEY, duplicateProfiles);
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      const modelIds = gateway
        .getProvidersV2Config()
        .providers.flatMap((p) => p.models.map((m) => m.modelId));
      expect(modelIds).toEqual(['gpt-first', 'gpt-second']);
      expect(gateway.getPrimaryRouteMeta('dialogue').route?.modelId).toBe('gpt-first');
    } finally {
      h.cleanup();
    }

    const hReserved = setup();
    try {
      insertMeta(hReserved.db, MODEL_PROFILES_META_KEY, {
        profiles: [
          {
            id: 'p',
            name: 'First',
            provider: 'openai',
            modelId: 'gpt-one',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          {
            id: 'p',
            name: 'Duplicate',
            provider: 'openai',
            modelId: 'gpt-dup',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
          {
            id: 'p_2',
            name: 'Reserved original',
            provider: 'openai',
            modelId: 'gpt-reserved',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        defaultProfileId: 'p_2',
        assignments: { dialogue: 'p_2' },
      } satisfies ModelStudioConfig);
      const reservedGateway = new ModelGateway({
        db: hReserved.db,
        vault: hReserved.vault,
        catalog: fallbackCatalog,
      });
      const reservedProfiles = reservedGateway
        .getProvidersV2Config()
        .providers.flatMap((p) => p.models);
      expect(reservedProfiles.find((m) => m.id === 'p_2')?.modelId).toBe('gpt-reserved');
      expect(reservedProfiles.find((m) => m.modelId === 'gpt-dup')?.id).not.toBe('p_2');
      expect(reservedGateway.getPrimaryRouteMeta('dialogue').route?.modelId).toBe('gpt-reserved');
    } finally {
      hReserved.cleanup();
    }

    const h2 = setup();
    try {
      insertMeta(h2.db, MODEL_PROFILES_META_KEY, {
        profiles: [],
        defaultProfileId: null,
        assignments: {},
      } satisfies ModelStudioConfig);
      insertMeta(h2.db, CATALOG_META_KEY, {
        balanced: [
          {
            provider: 'openai',
            modelId: 'chatA',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
        deep: [
          {
            provider: 'openai',
            modelId: 'deepB',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
      });
      const gateway = new ModelGateway({
        db: h2.db,
        vault: h2.vault,
        catalog: fallbackCatalog,
      });
      expect(gateway.getCatalog().balanced?.[0]?.modelId).toBe('chatA');
      expect(gateway.getCatalog().deep?.[0]?.modelId).toBe('deepB');
      expect(gateway.getPrimaryRouteMeta('creation').route?.modelId).toBe('deepB');
    } finally {
      h2.cleanup();
    }
  });

  it('keeps image/video/embedding models out of chat tier candidate lists', async () => {
    const h = setup();
    try {
      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      await gateway.updateProvidersV2Config({
        version: 2,
        providers: [
          {
            id: 'prv_mixed',
            name: 'Mixed',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [
              {
                id: 'mdl_chat',
                modelId: 'gpt-x',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_img',
                modelId: 'img-1',
                kind: 'image',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_video',
                modelId: 'vid-1',
                kind: 'video',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
              {
                id: 'mdl_embed',
                modelId: 'embed-1',
                kind: 'embedding',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'prv_mixed:mdl_chat',
          dialogue: 'prv_mixed:mdl_chat',
          media: 'prv_mixed:mdl_img',
        },
      });
      const catalog = gateway.getCatalog();
      expect(catalog.balanced?.map((r) => r.modelId)).toEqual(['gpt-x']);
      expect(catalog.deep?.map((r) => r.modelId)).toEqual(['gpt-x']);
      expect(catalog.fast_cheap?.map((r) => r.modelId)).toEqual(['gpt-x']);
      expect(catalog.embedding?.map((r) => r.modelId)).toEqual(['embed-1']);
    } finally {
      h.cleanup();
    }
  });

  it('rejects duplicate provider and model ids in canonical v2 writes', () => {
    const h = setup();
    try {
      const duplicate = ProvidersConfigV2Schema.safeParse({
        version: 2,
        providers: [
          {
            id: 'prv_a',
            name: 'A',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            models: [
              {
                id: 'mdl_dup',
                modelId: 'a',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
              },
            ],
          },
          {
            id: 'prv_a',
            name: 'B',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            models: [
              {
                id: 'mdl_dup',
                modelId: 'b',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
              },
            ],
          },
        ],
        assignments: { primaryModelRef: null },
      });
      expect(duplicate.success).toBe(false);
      if (!duplicate.success) {
        const messages = duplicate.error.issues.map((issue) => issue.message).join(' | ');
        expect(messages).toContain('Duplicate provider id');
        expect(messages).toContain('Duplicate model id');
      }
    } finally {
      h.cleanup();
    }
  });

  it('quarantines corrupt v2 without valid legacy, keeps explicit corrupt state, and leaves invalid legacy untouched', async () => {
    const h = setup();
    try {
      insertMeta(h.db, PROVIDERS_V2_META_KEY, '{not-json');
      expect(migrateLegacyModelConfig(h.db)).toBe('quarantined');
      // ADR-0069: the corrupt v2 key stays in place so fail-closed readers cannot mistake
      // this database for a fresh installation or fall back to legacy keys.
      expect(llmMetaKeys(h.db)).toEqual([PROVIDERS_V2_META_KEY]);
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
      expect(migrateLegacyModelConfig(h.db)).toBe('quarantined');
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

      const loadError = (() => {
        try {
          loadModelConfigFromSingleSource(h.db, fallbackCatalog);
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(loadError).toBeInstanceOf(AiloraError);
      expect(loadError?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
      expect(loadError?.message).toMatch(/restore/i);
      expect(JSON.stringify(loadError?.details ?? {})).not.toContain('{not-json');

      const gateway = new ModelGateway({ db: h.db, vault: h.vault, catalog: fallbackCatalog });
      expect(gateway.getModelConfigError()?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
      expect(gateway.isTierReady('balanced')).toBe(false);
      await expect(gateway.generateText({} as never)).rejects.toMatchObject({
        code: 'ERR_MODEL_CONFIG_CORRUPT',
      });

      // Saving a new valid model configuration overwrites the corrupt row and clears degraded state.
      const recoveredV2 = synthesizeProvidersV2FromStudio(
        synthesizeStudioFromCatalog(fallbackCatalog),
      );
      await gateway.updateProvidersV2Config(recoveredV2);
      expect(gateway.getModelConfigError()).toBeNull();
      expect(gateway.getProvidersV2Config().providers.length).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }

    const h2 = setup();
    try {
      insertMeta(h2.db, PROVIDERS_V2_META_KEY, '{"broken":"sk-corrupt-secret-never-echo"}');
      insertMeta(h2.db, CATALOG_META_KEY, '{bad-legacy');
      expect(migrateLegacyModelConfig(h2.db)).toBe('quarantined');
      expect(llmMetaKeys(h2.db)).toEqual([CATALOG_META_KEY, PROVIDERS_V2_META_KEY]);
      const error = (() => {
        try {
          loadModelConfigFromSingleSource(h2.db, fallbackCatalog);
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(error?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
      expect(JSON.stringify({ message: error?.message, details: error?.details })).not.toContain(
        'sk-corrupt-secret-never-echo',
      );
      expect(JSON.stringify({ message: error?.message, details: error?.details })).not.toContain(
        'broken',
      );
      const gateway = new ModelGateway({
        db: h2.db,
        vault: h2.vault,
        catalog: fallbackCatalog,
      });
      expect(gateway.getModelConfigError()?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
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
