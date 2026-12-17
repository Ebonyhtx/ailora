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
  migrateLegacyModelConfig,
  synthesizeProvidersV2FromStudio,
  type ModelStudioConfig,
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
});
