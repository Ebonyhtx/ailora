import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { ModelGateway } from '../llm/gateway.js';
import type { ModelRouteCandidate } from '../llm/catalog.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const NOW = '2026-12-23T00:00:00.000Z';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempVault() {
  const dir = makeTempDir('ailora-usage-scope-vault-');
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  return vault;
}

describe('ADR-0075 Phase 2 migration 0042_model_usage_usage_scope', () => {
  it('applies 0001→0042 additively preserving rows and v_run_cost', () => {
    const migrationsSource = join(process.cwd(), 'src/db/migrations');
    const temp = makeTempDir('ailora-0042-test-');
    const migrationsDir = join(temp, 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
    const allMigrations = readdirSync(migrationsSource)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    expect(allMigrations.some((name) => name.startsWith('0042_'))).toBe(true);
    for (const name of allMigrations) {
      if (
        name.startsWith('0042_') ||
        name.startsWith('0043_') ||
        name.startsWith('0044_') ||
        name.startsWith('0045_') ||
        name.startsWith('0046_') ||
        name.startsWith('0047_')
      )
        continue;
      copyFileSync(join(migrationsSource, name), join(migrationsDir, name));
    }

    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    runMigrations(db, migrationsDir);
    expect(
      (
        db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
          value: string;
        }
      ).value,
    ).toBe('0041');

    db.prepare(
      `INSERT INTO model_usage (
         id, run_id, plane, layer, provider, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, thinking_tokens, cache_status,
         cache_break_reason, reasoning_effort, latency_ms, cost_usd, created_at
       ) VALUES ('use_legacy', NULL, 'interaction', 'main', 'openai', 'gpt-5',
                 100, 20, 50, 0, 10, 'hit', NULL, 'high', 25, 0.001, ?)`,
    ).run(NOW);
    const before = db
      .prepare('SELECT rowid, id, plane, layer, provider, model FROM model_usage ORDER BY rowid')
      .all();
    expect(before).toHaveLength(1);

    copyFileSync(
      join(migrationsSource, '0042_model_usage_usage_scope.sql'),
      join(migrationsDir, '0042_model_usage_usage_scope.sql'),
    );
    runMigrations(db, migrationsDir);
    expect(runMigrations(db, migrationsDir)).toEqual([]);

    expect(
      (
        db.prepare("SELECT version FROM schema_migrations WHERE version = '0042'").get() as
          { version: string } | undefined
      )?.version,
    ).toBe('0042');
    expect(
      (
        db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
          value: string;
        }
      ).value,
    ).toBe('0042');

    const columns = db
      .prepare('SELECT name, "notnull" AS nn FROM pragma_table_info(\'model_usage\') ORDER BY cid')
      .all() as Array<{ name: string; nn: number }>;
    expect(columns.at(-1)).toEqual({ name: 'usage_scope', nn: 0 });
    const after = db
      .prepare('SELECT rowid, id, plane, layer, provider, model, usage_scope FROM model_usage')
      .all() as Array<Record<string, unknown>>;
    expect(after).toEqual([
      {
        rowid: 1,
        id: 'use_legacy',
        plane: 'interaction',
        layer: 'main',
        provider: 'openai',
        model: 'gpt-5',
        usage_scope: null,
      },
    ]);
    expect(db.prepare('SELECT * FROM v_run_cost').all()).toEqual([]);
  });

  it('keeps 0042 migrated schema usable through backup export and restore', async () => {
    const srcDir = makeTempDir('ailora-0042-backup-src-');
    const srcDb = openAiloraDatabase({ dbPath: ':memory:' });
    const targetDir = makeTempDir('ailora-0042-backup-tgt-');
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      srcDb.close();
      targetDb.close();
    });
    runMigrations(srcDb);
    runMigrations(targetDb);
    srcDb
      .prepare(
        `INSERT INTO model_usage (
         id, run_id, plane, layer, usage_scope, provider, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, thinking_tokens, cache_status,
         cache_break_reason, reasoning_effort, latency_ms, cost_usd, created_at
       ) VALUES ('use_src', NULL, 'interaction', 'main', 'main_turn', 'openai', 'gpt-5',
                 100, 20, 50, 0, 10, 'hit', NULL, 'high', 25, 0.001, ?)`,
      )
      .run(NOW);
    targetDb
      .prepare(
        `INSERT INTO model_usage (
         id, run_id, plane, layer, usage_scope, provider, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, thinking_tokens, cache_status,
         cache_break_reason, reasoning_effort, latency_ms, cost_usd, created_at
       ) VALUES ('use_tgt', NULL, 'interaction', 'main', 'sidecar', 'openai', 'gpt-5',
                 10, 2, 5, 0, 1, 'miss', NULL, 'low', 5, 0.0001, ?)`,
      )
      .run(NOW);

    const backup = exportBackupZip(srcDb, srcDir, ['conversations', 'settings']);
    const restored = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(
      targetDb.prepare('SELECT id, usage_scope FROM model_usage WHERE id = ?').get('use_tgt'),
    ).toEqual({ id: 'use_tgt', usage_scope: 'sidecar' });
    expect(
      (
        targetDb
          .prepare("SELECT name FROM pragma_table_info('model_usage') WHERE name = 'usage_scope'")
          .get() as { name: string }
      ).name,
    ).toBe('usage_scope');
    expect(targetDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

describe('ADR-0075 Phase 2 gateway usage_scope attribution', () => {
  it('writes explicit and derived usage scopes for main, sidecar, worker, verifier, and steward calls', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => db.close());
    runMigrations(db);
    const vault = createTempVault();
    const route: ModelRouteCandidate = {
      provider: 'openai_compatible',
      apiProtocol: 'openai_chat',
      modelId: 'scope-model',
      credentialHandle: 'cred://scope',
      baseUrl: 'https://scope.example.com/v1',
      reasoningEffort: 'low',
      reasoningLevels: ['off', 'low', 'high'],
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: { balanced: [route] },
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => ({
            content: [{ type: 'text', text: 'ok' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
            warnings: [],
          }),
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 2, text: 2, reasoning: 0 },
                  },
                });
                controller.close();
              },
            }),
          }),
        }),
    });

    const calls: Array<{
      plane: 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
      layer?: 'main' | 'worker' | 'verifier' | 'steward';
      usageScope?: 'main_turn' | 'sidecar' | 'worker' | 'verifier' | 'steward' | 'unknown';
    }> = [
      { plane: 'interaction', layer: 'main' },
      { plane: 'capabilities', layer: 'worker' },
      { plane: 'capabilities', layer: 'verifier' },
      { plane: 'steward', layer: 'steward' },
      { plane: 'interaction', layer: 'main', usageScope: 'sidecar' },
    ];
    for (const call of calls) {
      await gateway.generateText({
        tier: 'balanced',
        plane: call.plane,
        ...(call.layer ? { layer: call.layer } : {}),
        ...(call.usageScope ? { usageScope: call.usageScope } : {}),
        traceId: `tr_scope_${call.plane}`,
        prompt: 'scope',
      });
    }
    const streamHandle = await gateway.streamText({
      tier: 'balanced',
      plane: 'orchestrator',
      traceId: 'tr_scope_orchestrator',
      prompt: 'scope',
    });
    for await (const delta of streamHandle.textStream) {
      expect(typeof delta).toBe('string');
    }
    await streamHandle.finalize();

    const rows = db
      .prepare('SELECT usage_scope, plane, layer FROM model_usage ORDER BY rowid ASC')
      .all() as Array<{ usage_scope: string; plane: string; layer: string }>;
    expect(rows.map((row) => row.usage_scope)).toEqual([
      'main_turn',
      'worker',
      'verifier',
      'steward',
      'sidecar',
      'sidecar',
    ]);
  });
});
