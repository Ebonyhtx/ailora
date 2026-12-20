import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfileCard } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { readZipArchive } from '../config/zip.js';
import {
  authenticateRunnerToken,
  clearRunnerDevicesAndPairingCodes,
  createRunnerPairingCode,
  listRunnerDevices,
  openAiloraDatabase,
  redeemRunnerPairingCode,
  revokeRunnerDevice,
  runMigrations,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  RunnerRegistry,
  type RunnerConnectionHandle,
  type RunnerConnectionSink,
} from '../orchestrator/runner-registry.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const NOW = '2026-12-21T02:00:00.000Z';

const PROFILE: AgentProfileCard = {
  id: 'fake-coder',
  display_name: 'Fake Coder',
  runtime_kind: 'acp',
  capabilities: ['documents'],
  tool_families: ['files'],
  workspace_requirements: ['workspace'],
  online: true,
  local_only: true,
  allowed_workspaces: ['D:\\work'],
  health: 'online',
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function memoryDb(): DatabaseSync {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => db.close());
  return db;
}

function seedRun(db: DatabaseSync, id: string, adapter = 'a2a'): void {
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
       created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, 'Runner task', 'react', 'completed', ?, ?, ?)`,
  ).run(id, `idem_${id}`, `tr_${id}`, adapter, NOW, NOW);
}

function seedPairedDevice(db: DatabaseSync, name = 'Test Runner') {
  const code = createRunnerPairingCode(db, { ttlSeconds: 300 });
  const redeemed = redeemRunnerPairingCode(db, {
    pairingCode: code.pairing_code,
    displayName: name,
    profiles: [PROFILE],
    allowedWorkspaces: ['D:\\work'],
    capabilities: {},
  });
  return { code, ...redeemed };
}

describe('ADR-0071 runner device store', () => {
  it('hashes tokens, enforces one-time atomic pairing redemption and revocation', () => {
    const db = memoryDb();
    const created = createRunnerPairingCode(db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
    expect(created.pairing_code.length).toBeGreaterThanOrEqual(40);
    // Only the domain-separated hash is persisted, never the raw pairing code.
    const storedCode = db.prepare('SELECT * FROM runner_pairing_codes').get() as Record<
      string,
      unknown
    >;
    expect(String(storedCode['code_hash'])).toHaveLength(64);
    expect(JSON.stringify(storedCode)).not.toContain(created.pairing_code);

    const redeemed = redeemRunnerPairingCode(db, {
      pairingCode: created.pairing_code,
      displayName: '  我的电脑  ',
      profiles: [PROFILE],
      allowedWorkspaces: ['D:\\work'],
      capabilities: { os: 'win32' },
      nowMs: Date.parse(NOW) + 1000,
    });
    expect(redeemed.deviceToken.startsWith('arn_')).toBe(true);
    expect(redeemed.deviceToken.length).toBeGreaterThanOrEqual(40);
    const deviceRow = db.prepare('SELECT * FROM runner_devices').get() as Record<string, unknown>;
    expect(deviceRow['token_hash']).not.toBe(redeemed.deviceToken);
    expect(JSON.stringify(deviceRow)).not.toContain(redeemed.deviceToken);
    expect(deviceRow['display_name']).toBe('我的电脑');

    // Replay fails closed once used.
    expect(() =>
      redeemRunnerPairingCode(db, {
        pairingCode: created.pairing_code,
        displayName: 'Attacker',
        profiles: [PROFILE],
        allowedWorkspaces: ['D:\\work'],
        capabilities: {},
        nowMs: Date.parse(NOW) + 2000,
      }),
    ).toThrow(/invalid or expired/i);
    expect(listRunnerDevices(db)).toHaveLength(1);

    // Token authenticates until revoked; wrong or raw hash tokens fail.
    const device = authenticateRunnerToken(db, redeemed.deviceToken);
    expect(device?.id).toBe(redeemed.deviceId);
    expect(authenticateRunnerToken(db, 'arn_wrong')).toBeNull();
    expect(authenticateRunnerToken(db, 'not_a_token')).toBeNull();
    expect(authenticateRunnerToken(db, (deviceRow['token_hash'] as string) ?? '')).toBeNull();

    expect(revokeRunnerDevice(db, redeemed.deviceId, NOW)).toBe(true);
    expect(revokeRunnerDevice(db, redeemed.deviceId, NOW)).toBe(false);
    expect(authenticateRunnerToken(db, redeemed.deviceToken)).toBeNull();
  });

  it('rejects expired pairing codes and clears runner state explicitly on restore/reset', () => {
    const db = memoryDb();
    const expired = createRunnerPairingCode(db, { ttlSeconds: 30, nowMs: Date.parse(NOW) });
    expect(() =>
      redeemRunnerPairingCode(db, {
        pairingCode: expired.pairing_code,
        displayName: 'Late',
        profiles: [PROFILE],
        allowedWorkspaces: ['D:\\work'],
        capabilities: {},
        nowMs: Date.parse(NOW) + 31_000,
      }),
    ).toThrow(/invalid or expired/i);
    // Failed redemption does not mark the code used or create a device.
    expect(listRunnerDevices(db)).toHaveLength(0);
    expect(
      (db.prepare('SELECT used_at FROM runner_pairing_codes').get() as { used_at: string | null })
        .used_at,
    ).toBeNull();

    const paired = seedPairedDevice(db, '待清除设备');
    seedRun(db, 'run_linked');
    db.prepare("UPDATE runs SET runner_device_id = ? WHERE id = 'run_linked'").run(paired.deviceId);
    seedRun(db, 'run_plain');
    const cleared = clearRunnerDevicesAndPairingCodes(db, { nowIso: NOW });
    expect(cleared).toEqual({ clearedRunLinks: 1, clearedDevices: 1, clearedCodes: 2 });
    expect(
      (
        db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_linked'").get() as {
          runner_device_id: string | null;
        }
      ).runner_device_id,
    ).toBeNull();
    expect(listRunnerDevices(db)).toHaveLength(0);
    expect(authlessDeviceCount(db)).toBe(0);
  });

  it('redeems a pairing code exactly once under real concurrent process attempts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-race-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'ailora.db');
    const db = openAiloraDatabase({ dbPath });
    runMigrations(db);
    const created = createRunnerPairingCode(db, { ttlSeconds: 300 });
    const distEntry = join(process.cwd(), 'dist', 'db', 'index.js');
    if (!existsSync(distEntry)) {
      // No built dist (e.g. unit-only local run): fall back to same-thread atomic attempts.
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, (_, index) =>
          Promise.resolve().then(() =>
            redeemRunnerPairingCode(db, {
              pairingCode: created.pairing_code,
              displayName: `Racer ${index}`,
              profiles: [PROFILE],
              allowedWorkspaces: ['D:\\work'],
              capabilities: {},
            }),
          ),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      db.close();
      return;
    }
    db.close();
    const entryUrl = pathToFileURL(distEntry).href;
    const script = `
      const mod = await import(${JSON.stringify(entryUrl)});
      const db = mod.openAiloraDatabase({ dbPath: process.env.RACE_DB_PATH });
      try {
        mod.redeemRunnerPairingCode(db, {
          pairingCode: process.env.RACE_CODE,
          displayName: process.env.RACE_NAME,
          profiles: JSON.parse(process.env.RACE_PROFILES),
          allowedWorkspaces: ['D:\\\\work'],
          capabilities: {},
        });
        process.stdout.write('ok');
      } catch (err) {
        process.stdout.write('err');
        process.exitCode = 1;
      } finally {
        db.close();
      }
    `;
    const statuses = await Promise.all(
      Array.from(
        { length: 4 },
        (_, index) =>
          new Promise<string>((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
              env: {
                ...process.env,
                RACE_DB_PATH: dbPath,
                RACE_CODE: created.pairing_code,
                RACE_NAME: `Concurrent ${index}`,
                RACE_PROFILES: JSON.stringify([PROFILE]),
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let out = '';
            let err = '';
            child.stdout.on('data', (chunk) => {
              out += String(chunk);
            });
            child.stderr.on('data', (chunk) => {
              err += String(chunk);
            });
            child.on('error', reject);
            child.on('close', () => resolve(out.trim() || `exit:${err.slice(0, 120)}`));
          }),
      ),
    );
    expect(statuses.filter((status) => status === 'ok')).toHaveLength(1);
    const inspect = openAiloraDatabase({ dbPath });
    try {
      expect(listRunnerDevices(inspect)).toHaveLength(1);
      expect(
        (
          inspect
            .prepare('SELECT used_at FROM runner_pairing_codes WHERE code_hash IS NOT NULL')
            .get() as { used_at: string | null }
        ).used_at,
      ).toBeTruthy();
    } finally {
      inspect.close();
    }
  });
});

function authlessDeviceCount(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS cnt FROM runner_devices').get() as { cnt: number }).cnt;
}

describe('ADR-0071 backup/restore excludes runner credentials and forces re-pair', () => {
  it('strips runner tables/link from both JSON and SQLite snapshots; restore clears live devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-bak-'));
    const dbPath = join(dir, 'data', 'ailora.db');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const db = openAiloraDatabase({ dbPath });
    runMigrations(db);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const paired = seedPairedDevice(db, '备份后需重配');
    seedRun(db, 'run_bak_linked');
    db.prepare("UPDATE runs SET runner_device_id = ? WHERE id = 'run_bak_linked'").run(
      paired.deviceId,
    );
    const tokenHashBefore = (
      db.prepare('SELECT token_hash FROM runner_devices WHERE id = ?').get(paired.deviceId) as {
        token_hash: string;
      }
    ).token_hash;
    const codeHashBefore = (
      db.prepare('SELECT code_hash FROM runner_pairing_codes LIMIT 1').get() as {
        code_hash: string;
      }
    ).code_hash;

    const exported = exportBackupZip(db, dir, ['conversations', 'settings']);
    // JSON snapshot carries no runner tables or token material.
    const snapshotEntry = readZipArchive(exported.buffer).find(
      (entry) => entry.path === 'snapshot.json',
    );
    expect(snapshotEntry).toBeTruthy();
    const snapshotText = snapshotEntry!.data.toString('utf8');
    expect(snapshotText).not.toContain(paired.deviceToken);
    expect(snapshotText).not.toContain('runner_devices');
    expect(snapshotText).not.toContain('runner_pairing_codes');
    expect(snapshotText).not.toContain('token_hash');
    expect(snapshotText).not.toContain('code_hash');

    // Optional binary SQLite snapshot is included (disk DB) and sanitized.
    const sqliteSnap = readZipArchive(exported.buffer).find(
      (entry) => entry.path === 'snapshot/ailora-backup.sqlite',
    );
    expect(sqliteSnap).toBeTruthy();
    // Deleted runner hash rows must not linger in SQLite free pages after sanitization.
    expect(sqliteSnap!.data.includes(Buffer.from(tokenHashBefore, 'utf8'))).toBe(false);
    expect(sqliteSnap!.data.includes(Buffer.from(codeHashBefore, 'utf8'))).toBe(false);
    const snapPath = join(dir, 'inspect-snapshot.sqlite');
    writeFileSync(snapPath, sqliteSnap!.data);
    const snapDb = new DatabaseSync(snapPath);
    try {
      expect(snapDb.prepare('SELECT COUNT(*) AS cnt FROM runner_devices').get()).toEqual({
        cnt: 0,
      });
      expect(snapDb.prepare('SELECT COUNT(*) AS cnt FROM runner_pairing_codes').get()).toEqual({
        cnt: 0,
      });
      expect(
        snapDb.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_bak_linked'").get(),
      ).toEqual({ runner_device_id: null });
      expect(snapDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      snapDb.close();
    }

    // Restore into a target DB with a different live device + linked run.
    const targetDb = memoryDb();
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-p5-bak-tgt-'));
    cleanups.push(() => rmSync(targetDir, { recursive: true, force: true }));
    const targetPaired = seedPairedDevice(targetDb, '恢复前设备');
    seedRun(targetDb, 'run_target_linked');
    targetDb
      .prepare("UPDATE runs SET runner_device_id = ? WHERE id = 'run_target_linked'")
      .run(targetPaired.deviceId);

    const result = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: exported.buffer, scopes: ['conversations'] },
      false,
    );
    expect(result.ok).toBe(true);
    expect(result.counts['runner_devices_cleared']).toBe(1);
    expect(result.counts['runner_pairing_codes_cleared']).toBe(1);
    expect(listRunnerDevices(targetDb)).toHaveLength(0);
    expect(authenticateRunnerToken(targetDb, targetPaired.deviceToken)).toBeNull();
    expect(
      targetDb.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_target_linked'").get(),
    ).toEqual({ runner_device_id: null });
  });
});

function createPhase5RouteServer(runnerEnabled = true, realRegistry = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-http-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const registry = realRegistry
    ? new RunnerRegistry({ db, dataDir: dir, reconnectGraceMs: 5000 })
    : null;
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('phase5-route-test-master-key');
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'mock-chat',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'm1' },
              { type: 'text-delta', id: 'm1', delta: '{"action_claims":[],"reply_text":"ok"}' },
              { type: 'text-end', id: 'm1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              },
            ],
          }),
        }),
      }),
  });
  const approvalGate = new ApprovalGate(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const attentionGate = new AttentionGate(db);
  projector.syncIdentityDocs();
  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
  const registryStub = {
    onlineDeviceIds: vi.fn(() => [] as string[]),
    revokeDevice: vi.fn(() => true),
    revokeAllOnlineDevices: vi.fn(() => 0),
  };
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
    dataDir: dir,
    runnerEnabled,
    runnerRegistry: (registry ?? registryStub) as unknown as RunnerRegistry,
  });
  const creds = auth.issueDeviceCredentials({ name: 'Phase5 Test', platform: 'cli' });
  const headers = {
    authorization: `Bearer ${creds.deviceToken}`,
    'content-type': 'application/json',
  };
  const cleanup = () => {
    if (registry) void registry.shutdown(1);
    vault.lock();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, db, app, headers, registryStub, registry, cleanup };
}

describe('ADR-0071 runner routes + Day-0 reset', () => {
  it('issues pairing codes, redeems atomically, lists devices, revokes and clears on Day-0', async () => {
    const ctx = createPhase5RouteServer(true);
    cleanups.push(ctx.cleanup);

    const codeRes = await ctx.app.request('/api/runner/pairing-codes', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ ttl_seconds: 300 }),
    });
    expect(codeRes.status).toBe(201);
    const created = (await codeRes.json()) as { pairing_code: string; expires_at: string };
    expect(created.pairing_code.length).toBeGreaterThan(20);

    const redeemBody = {
      pairing_code: created.pairing_code,
      display_name: '我的工作电脑',
      profiles: [
        {
          ...PROFILE,
          runner_device_id: 'spoofed_device',
          runner_device_name: 'Spoofed Runner',
        },
      ],
      allowed_workspaces: ['D:\\work'],
      capabilities: {},
    };
    const redeemRes = await ctx.app.request('/api/runner/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(redeemRes.status).toBe(201);
    expect(redeemRes.headers.get('cache-control')).toContain('no-store');
    const redeemed = (await redeemRes.json()) as {
      device_id: string;
      device_token: string;
      paired_at: string;
      server_protocol_version: string;
    };
    expect(redeemed.device_token.startsWith('arn_')).toBe(true);
    expect(redeemed.server_protocol_version).toBe('1.0');

    // Replay is rejected without auth/session.
    const replayRes = await ctx.app.request('/api/runner/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(replayRes.status).toBe(401);
    // Non-ACP profile rejected.
    const badCode = (
      (await (
        await ctx.app.request('/api/runner/pairing-codes', {
          method: 'POST',
          headers: ctx.headers,
          body: JSON.stringify({}),
        })
      ).json()) as { pairing_code: string }
    ).pairing_code;
    const badProfileRes = await ctx.app.request('/api/runner/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...redeemBody,
        pairing_code: badCode,
        profiles: [{ ...PROFILE, runtime_kind: 'builtin' }],
      }),
    });
    expect(badProfileRes.status).toBe(400);

    // Device list requires auth; reports disabled-online status.
    const unauthList = await ctx.app.request('/api/runner/devices');
    expect(unauthList.status).toBe(401);
    const listRes = await ctx.app.request('/api/runner/devices', { headers: ctx.headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      runner_enabled: boolean;
      items: Array<{ id: string; online: boolean; profiles: unknown[] }>;
    };
    expect(listBody.runner_enabled).toBe(true);
    expect(listBody.items[0]?.id).toBe(redeemed.device_id);
    expect(listBody.items[0]?.online).toBe(false);
    expect(listBody.items[0]?.profiles).toHaveLength(1);
    const listedProfile = listBody.items[0]?.profiles[0] as Record<string, unknown>;
    expect(listedProfile['runner_device_id']).toBeUndefined();
    expect(listedProfile['runner_device_name']).toBeUndefined();
    expect(JSON.stringify(listedProfile)).not.toContain('spoofed_device');

    // Revoke removes token immediately and calls registry.revokeDevice.
    const delRes = await ctx.app.request(`/api/runner/devices/${redeemed.device_id}`, {
      method: 'DELETE',
      headers: ctx.headers,
    });
    expect(delRes.status).toBe(200);
    expect(ctx.registryStub.revokeDevice).toHaveBeenCalledWith(redeemed.device_id);
    expect(authenticateRunnerToken(ctx.db, redeemed.device_token)).toBeNull();

    // Day-0 reset clears devices/codes, explicitly unlinks runs and revokes live sockets.
    const paired2 = seedPairedDevice(ctx.db, 'Day-0 设备');
    seedRun(ctx.db, 'run_day0');
    ctx.db
      .prepare("UPDATE runs SET runner_device_id = ? WHERE id = 'run_day0'")
      .run(paired2.deviceId);
    const previewRes = await ctx.app.request('/api/system/reset/preview', {
      headers: ctx.headers,
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      items: Array<{ kind: string; count: number }>;
    };
    expect(preview.items.find((item) => item.kind === 'runner')).toMatchObject({ count: 1 });
    const resetRes = await ctx.app.request('/api/system/reset', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
    });
    expect(resetRes.status).toBe(200);
    expect(ctx.registryStub.revokeAllOnlineDevices).toHaveBeenCalled();
    expect(listRunnerDevices(ctx.db)).toHaveLength(0);
    expect(authenticateRunnerToken(ctx.db, paired2.deviceToken)).toBeNull();
  });

  it('revokes a live runner socket on restore and Day-0 reset with the real registry', async () => {
    const ctx = createPhase5RouteServer(true, true);
    cleanups.push(ctx.cleanup);
    const registry = ctx.registry!;

    const issueAndPair = async (name: string) => {
      const codeRes = await ctx.app.request('/api/runner/pairing-codes', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ ttl_seconds: 300 }),
      });
      expect(codeRes.status).toBe(201);
      const created = (await codeRes.json()) as { pairing_code: string };
      const redeemRes = await ctx.app.request('/api/runner/pairing/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pairing_code: created.pairing_code,
          display_name: name,
          profiles: [PROFILE],
          allowed_workspaces: ['D:\\work'],
          capabilities: {},
        }),
      });
      expect(redeemRes.status).toBe(201);
      return (await redeemRes.json()) as { device_id: string; device_token: string };
    };
    const attachLive = (deviceId: string) => {
      const frames: Array<Record<string, unknown>> = [];
      let closed: { code?: number; reason?: string } | null = null;
      const sink: RunnerConnectionSink = {
        send: (data) => {
          frames.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: (code, reason) => {
          closed = {
            ...(code !== undefined ? { code } : {}),
            ...(reason !== undefined ? { reason } : {}),
          };
        },
      };
      const handle: RunnerConnectionHandle = registry.attachConnection(deviceId, sink);
      handle.handleMessage(
        JSON.stringify({
          type: 'register',
          protocol_version: '1.0',
          runner_version: '0.1.0',
          profiles: [PROFILE],
          allowed_workspaces_hint: ['D:\\work'],
          capabilities: {},
        }),
      );
      return {
        frames,
        closed: () => closed,
        detach: () => handle.detach(),
      };
    };

    // Restore path revokes a live connected runner socket and forces re-pair.
    const first = await issueAndPair('恢复到新设备');
    const live1 = attachLive(first.device_id);
    expect(registry.isOnline(first.device_id)).toBe(true);
    seedRun(ctx.db, 'run_restore_live');
    ctx.db
      .prepare("UPDATE runs SET runner_device_id = ? WHERE id = 'run_restore_live'")
      .run(first.device_id);
    const exportRes = await ctx.app.request('/api/backup/export', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ format: 'json', scopes: ['conversations', 'settings'] }),
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as { zip_b64: string };
    const restoreRes = await ctx.app.request('/api/backup/restore', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ format: 'zip', zip_b64: exported.zip_b64 }),
    });
    expect(restoreRes.status).toBe(200);
    expect(live1.frames.some((frame) => frame['type'] === 'revoked')).toBe(true);
    expect(live1.closed()).toEqual({ code: 4003, reason: 'revoked' });
    expect(registry.isOnline(first.device_id)).toBe(false);
    expect(listRunnerDevices(ctx.db)).toHaveLength(0);
    expect(
      (
        ctx.db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_restore_live'").get() as {
          runner_device_id: string | null;
        }
      ).runner_device_id,
    ).toBeNull();

    // Day-0 reset also revokes a live runner socket with the real registry.
    const second = await issueAndPair('Day-0 实时设备');
    const live2 = attachLive(second.device_id);
    expect(registry.isOnline(second.device_id)).toBe(true);
    const resetRes = await ctx.app.request('/api/system/reset', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
    });
    expect(resetRes.status).toBe(200);
    expect(live2.frames.some((frame) => frame['type'] === 'revoked')).toBe(true);
    expect(live2.closed()).toEqual({ code: 4003, reason: 'revoked' });
    expect(registry.isOnline(second.device_id)).toBe(false);
    expect(listRunnerDevices(ctx.db)).toHaveLength(0);
  });

  it('fails closed when runner support is disabled', async () => {
    const ctx = createPhase5RouteServer(false);
    cleanups.push(ctx.cleanup);
    const codeRes = await ctx.app.request('/api/runner/pairing-codes', {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({}),
    });
    expect(codeRes.status).toBe(503);
    const redeemRes = await ctx.app.request('/api/runner/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairing_code: 'x'.repeat(43),
        display_name: 'Nope',
        profiles: [PROFILE],
        allowed_workspaces: [],
        capabilities: {},
      }),
    });
    expect(redeemRes.status).toBe(503);
    const listRes = await ctx.app.request('/api/runner/devices', { headers: ctx.headers });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ runner_enabled: false, items: [] });
  });

  it('rate limits pairing redemption without trusting spoofed X-Forwarded-For', async () => {
    const ctx = createPhase5RouteServer(true);
    cleanups.push(ctx.cleanup);
    const body = JSON.stringify({
      pairing_code: 'x'.repeat(43),
      display_name: 'Brute Force',
      profiles: [PROFILE],
      allowed_workspaces: ['D:\\work'],
      capabilities: {},
    });
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const res = await ctx.app.request('/api/runner/pairing/redeem', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `203.0.113.${attempt}`,
        },
        body,
      });
      expect(res.status).toBe(401);
    }
    const limited = await ctx.app.request('/api/runner/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.99' },
      body,
    });
    expect(limited.status).toBe(429);
  });
});
