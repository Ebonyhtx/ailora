import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { WebPushError } from 'web-push';
import { AiloraError, WsServerFrameSchema } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import {
  WEB_PUSH_VAPID_PRIVATE_HANDLE,
  WebPushService,
  buildRedactedPushPayload,
  validatePushEndpoint,
  type WebPushDriver,
} from '../capabilities/index.js';
import { SYSTEM_META_KEYS, writeSystemMeta } from '../config/system-meta.js';
import {
  PushSubscriptionStore,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import {
  AuthAndPairingService,
  RealtimeWsHub,
  createInteractionApp,
  exportBackupZip,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RoutineScheduler, RunStore } from '../orchestrator/index.js';
import { AttentionGate } from '../steward/index.js';
import { SealedVault, SecretRedactor, type DnsLookupFn } from '../vault/index.js';

const PUBLIC_DNS_LOOKUP: DnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];
const TEST_P256DH =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
const TEST_AUTH = 'tBHItJI5svbpez7KI4CCXg';
const TEST_VAPID_KEYS = {
  publicKey:
    'BOr3M4n2nJ6J7d4e6kX1cY9bL2mN5pQ8rS0tU3vW6xY9zA1bC4dE7fG0hI3jK6lM9nO2pQ5rS8tU1vW4xY7zA0bC',
  privateKey: 'vapid_private_super_secret_test_key_0123456789ABCDEF',
};

interface SentPushCall {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly payload: string;
  readonly timeout: number | undefined;
  readonly contentEncoding: string | undefined;
  readonly urgency: string | undefined;
  readonly hasAgent: boolean;
  readonly vapidSubject: string | undefined;
  readonly vapidPublicKey: string | undefined;
}

function createMockDriver(behavior?: (endpoint: string, payload: string) => Promise<void> | void): {
  readonly driver: WebPushDriver;
  readonly calls: SentPushCall[];
  readonly generatedCount: () => number;
} {
  const calls: SentPushCall[] = [];
  let generated = 0;
  const driver: WebPushDriver = {
    generateVAPIDKeys() {
      generated += 1;
      return {
        publicKey:
          generated === 1 ? TEST_VAPID_KEYS.publicKey : `${TEST_VAPID_KEYS.publicKey}_${generated}`,
        privateKey:
          generated === 1
            ? TEST_VAPID_KEYS.privateKey
            : `${TEST_VAPID_KEYS.privateKey}_${generated}`,
      };
    },
    async sendNotification(subscription, payload, options) {
      calls.push({
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        payload,
        timeout: options.timeout,
        contentEncoding: options.contentEncoding,
        urgency: options.urgency,
        hasAgent: Boolean(options.agent),
        vapidSubject: options.vapidDetails?.subject,
        vapidPublicKey: options.vapidDetails?.publicKey,
      });
      if (behavior) {
        await behavior(subscription.endpoint, payload);
      }
      return { statusCode: 201, body: '', headers: {} };
    },
  };
  return { driver, calls, generatedCount: () => generated };
}

function createHarness(
  options: {
    readonly fileBacked?: boolean | undefined;
    readonly dnsLookup?: DnsLookupFn | undefined;
    readonly driverBehavior?:
      ((endpoint: string, payload: string) => Promise<void> | void) | undefined;
    readonly publicOrigin?: string | undefined;
    readonly lockVault?: boolean | undefined;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-web-push-test-'));
  const dbPath = options.fileBacked ? join(dir, 'data', 'ailora.db') : ':memory:';
  const db = openAiloraDatabase({ dbPath });
  runMigrations(db);

  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.unlockOrCreate('test-master-key-for-web-push-0123456789');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: { fast_cheap: [], balanced: [], deep: [], embedding: [] },
  });
  const auth = new AuthAndPairingService(db);
  const deviceA = auth.issueDeviceCredentials({ name: 'Phone PWA', platform: 'pwa' });
  const deviceB = auth.issueDeviceCredentials({ name: 'Tablet PWA', platform: 'pwa' });
  const pushStore = new PushSubscriptionStore(db);
  const mockDriver = createMockDriver(options.driverBehavior);
  const webPush = new WebPushService({
    store: pushStore,
    vault,
    publicOrigin: options.publicOrigin ?? 'https://ailora.example.com',
    driver: mockDriver.driver,
    dnsLookup: options.dnsLookup ?? PUBLIC_DNS_LOOKUP,
  });

  if (options.lockVault) {
    vault.lock();
  }

  let callbackSawOpenTx = false;
  const attentionGate = new AttentionGate(db, {
    dataDir: dir,
    onCapsuleEnqueued: (event) => {
      if (db.isTransaction) {
        callbackSawOpenTx = true;
      }
      webPush.notifyCapsuleEnqueued(event);
    },
  });

  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub: { flushPendingEvents() {} } as never,
    router: { setRuntimeContext() {} } as never,
    runStore,
    approvalGate,
    steward: {} as never,
    projector: {
      syncIdentityDocs() {},
    } as never,
    attentionGate,
    gateway,
    dataDir: dir,
    webPush,
  });

  const headersA = {
    authorization: `Bearer ${deviceA.deviceToken}`,
    'content-type': 'application/json',
  };
  const headersB = {
    authorization: `Bearer ${deviceB.deviceToken}`,
    'content-type': 'application/json',
  };

  return {
    dir,
    db,
    redactor,
    vault,
    gateway,
    auth,
    deviceA,
    deviceB,
    headersA,
    headersB,
    pushStore,
    webPush,
    mockDriver,
    runStore,
    attentionGate,
    app,
    getCallbackSawOpenTx: () => callbackSawOpenTx,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0120 Web Push notifications & VAPID Vault isolation', () => {
  it('ships pure-LF migration 0008 and enforces push_subscriptions schema & device cascade', () => {
    const sqlPath = join(
      process.cwd(),
      'src',
      'db',
      'migrations',
      '0008_web_push_subscriptions.sql',
    );
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql.includes('\r')).toBe(false);
    expect(sql).toContain('CREATE TABLE push_subscriptions');
    expect(sql).toContain('STRICT');

    const h = createHarness();
    try {
      h.pushStore.upsertSubscription({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/sub-a',
        p256dh: TEST_P256DH,
        auth: TEST_AUTH,
        userAgent: 'Safari/18',
      });
      expect(h.pushStore.countForDevice(h.deviceA.deviceId)).toBe(1);

      // Re-upserting the same endpoint updates in place rather than duplicating.
      h.pushStore.upsertSubscription({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/sub-a',
        p256dh: TEST_P256DH,
        auth: TEST_AUTH,
        userAgent: 'Safari/19',
      });
      expect(h.pushStore.countForDevice(h.deviceA.deviceId)).toBe(1);

      // Revoked device rows are excluded from active queries even before explicit deletion.
      h.auth.revokeDevice(h.deviceA.deviceId);
      expect(h.pushStore.listActiveSubscriptions()).toEqual([]);

      // Hard deleting the device row cascades to push_subscriptions.
      h.db.prepare('DELETE FROM devices WHERE id = ?').run(h.deviceA.deviceId);
      const remaining = h.db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions').get() as {
        cnt: number;
      };
      expect(remaining.cnt).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('isolates VAPID private key strictly in Vault push namespace and never leaks to SQLite, logs, or model vault listings', async () => {
    const h = createHarness();
    try {
      const status = h.webPush.getStatus(h.deviceA.deviceId);
      expect(status.supported).toBe(true);
      expect(status.public_key).toBe(TEST_VAPID_KEYS.publicKey);
      expect(h.mockDriver.generatedCount()).toBe(1);

      // Subsequent status calls reuse persisted keypair without regenerating.
      const statusAgain = h.webPush.getStatus(h.deviceA.deviceId);
      expect(statusAgain.public_key).toBe(TEST_VAPID_KEYS.publicKey);
      expect(h.mockDriver.generatedCount()).toBe(1);

      // Private key is stored in Vault 'push' namespace only; never in SQLite.
      expect(h.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'push')).toBe(
        TEST_VAPID_KEYS.privateKey,
      );
      expect(h.vault.getNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE)).toBe('push');

      const metaRows = h.db.prepare('SELECT key, value FROM system_meta').all() as Array<{
        key: string;
        value: string;
      }>;
      expect(metaRows.find((r) => r.key === SYSTEM_META_KEYS.webPushVapidPublicKey)?.value).toBe(
        TEST_VAPID_KEYS.publicKey,
      );
      expect(JSON.stringify(metaRows)).not.toContain(TEST_VAPID_KEYS.privateKey);

      // Redactor protects logs from ever leaking the VAPID private key.
      expect(String(h.redactor.redactValue(`leak=${TEST_VAPID_KEYS.privateKey}`))).not.toContain(
        TEST_VAPID_KEYS.privateKey,
      );

      // Unscoped and cross-namespace Vault access fail closed.
      expect(() => h.vault.getSecret(WEB_PUSH_VAPID_PRIVATE_HANDLE)).toThrow(
        /isolated "push" namespace/i,
      );
      expect(() => h.vault.setSecret(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'overwrite')).toThrow(
        /isolated "push" namespace/i,
      );
      expect(() => h.vault.deleteSecret(WEB_PUSH_VAPID_PRIVATE_HANDLE)).toThrow(
        /isolated "push" namespace/i,
      );
      expect(() => h.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'model')).toThrow(
        /belongs to the "push" vault namespace/i,
      );
      expect(() =>
        h.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'connector'),
      ).toThrow(/belongs to the "push" vault namespace/i);
      expect(() => h.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'browser')).toThrow(
        /belongs to the "push" vault namespace/i,
      );

      // ModelGateway & /api/models/config never expose push handles.
      expect(h.gateway.getVaultStatus().configured_handles).not.toContain(
        WEB_PUSH_VAPID_PRIVATE_HANDLE,
      );
      const vaultResp = await h.app.request('/api/models/config', { headers: h.headersA });
      expect(vaultResp.status).toBe(200);
      const vaultJson = (await vaultResp.json()) as { configured_handles: string[] };
      expect(vaultJson.configured_handles).not.toContain(WEB_PUSH_VAPID_PRIVATE_HANDLE);
    } finally {
      h.cleanup();
    }
  });

  it('returns supported: false cleanly when Vault is locked', async () => {
    const h = createHarness({ lockVault: true });
    try {
      const resp = await h.app.request('/api/push/status', { headers: h.headersA });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({
        supported: false,
        public_key: null,
        subscribed: false,
        subscription_count: 0,
      });

      const subResp = await h.app.request('/api/push/subscribe', {
        method: 'POST',
        headers: h.headersA,
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/locked-test',
          keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
        }),
      });
      expect(subResp.status).toBe(503);
    } finally {
      h.cleanup();
    }
  });

  it('strictly blocks SSRF endpoints (non-HTTPS, IP literals, localhost, private suffixes, embedded credentials, and private DNS)', async () => {
    const blockedUrls = [
      'http://fcm.googleapis.com/fcm/send/insecure',
      'https://127.0.0.1/push',
      'https://10.0.0.5/push',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/push',
      'https://localhost/push',
      'https://push.local/sub',
      'https://push.internal/sub',
      'https://push.home.arpa/sub',
      'https://user:pass@fcm.googleapis.com/fcm/send/creds',
    ];
    for (const url of blockedUrls) {
      await expect(
        validatePushEndpoint(url, { dnsLookup: PUBLIC_DNS_LOOKUP }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    }

    // Public hostname resolving to private/metadata IPs is blocked.
    for (const privateIp of ['127.0.0.1', '10.1.2.3', '169.254.169.254', 'fc00::1'] as const) {
      const family: 4 | 6 = privateIp.includes(':') ? 6 : 4;
      await expect(
        validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/test', {
          dnsLookup: async () => [{ address: privateIp, family }],
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    }

    // Public HTTPS push service resolving to a public IP passes.
    const ok = await validatePushEndpoint('https://fcm.googleapis.com/fcm/send/valid-123', {
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });
    expect(ok.pinnedAddress).toBe('142.250.190.46');
    expect(ok.hostname).toBe('fcm.googleapis.com');
  });

  it('re-validates DNS before delivery (blocks DNS rebinding), prunes 404/410 subscriptions, and records transient errors', async () => {
    let rebindTarget: 'public' | 'private' = 'public';
    const dnsLookup: DnsLookupFn = async () =>
      rebindTarget === 'public'
        ? [{ address: '142.250.190.46', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];

    const h = createHarness({
      dnsLookup,
      driverBehavior: (endpoint) => {
        if (endpoint.endsWith('/gone-410')) {
          throw new WebPushError('Gone', 410, {}, 'expired', endpoint);
        }
        if (endpoint.endsWith('/missing-404')) {
          throw new WebPushError('Not Found', 404, {}, 'not found', endpoint);
        }
        if (endpoint.endsWith('/flaky-500')) {
          throw new WebPushError('Server Error', 500, {}, 'retry later', endpoint);
        }
      },
    });
    try {
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/ok-1',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/gone-410',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/missing-404',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/flaky-500',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });

      const summary = await h.webPush.sendNotification('run_alert');
      expect(summary).toEqual({ sent: 1, failed: 1, removed: 2 });

      // 410 and 404 rows are pruned; ok-1 and flaky-500 remain (flaky-500 carries last_error_at).
      const remaining = h.pushStore.listActiveSubscriptions();
      expect(remaining.map((r) => r.endpoint).sort()).toEqual([
        'https://fcm.googleapis.com/fcm/send/flaky-500',
        'https://fcm.googleapis.com/fcm/send/ok-1',
      ]);
      const flakyRow = remaining.find((r) => r.endpoint.endsWith('/flaky-500'));
      const okRow = remaining.find((r) => r.endpoint.endsWith('/ok-1'));
      expect(flakyRow?.last_error_at).toBeTruthy();
      expect(okRow?.last_error_at).toBeNull();

      // Delivery passed DNS-pinned agent, 10s timeout, and RFC 8291 aes128gcm encoding.
      const okCall = h.mockDriver.calls.find((c) => c.endpoint.endsWith('/ok-1'));
      expect(okCall?.hasAgent).toBe(true);
      expect(okCall?.timeout).toBe(10_000);
      expect(okCall?.contentEncoding).toBe('aes128gcm');
      expect(okCall?.vapidSubject).toBe('https://ailora.example.com');

      // DNS rebinding to loopback blocks send before touching network driver.
      const callsBeforeRebind = h.mockDriver.calls.length;
      rebindTarget = 'private';
      const rebound = await h.webPush.sendNotification('approval');
      expect(rebound).toEqual({ sent: 0, failed: 2, removed: 0 });
      expect(h.mockDriver.calls.length).toBe(callsBeforeRebind);
    } finally {
      h.cleanup();
    }
  });

  it('serves authenticated non-compressed /api/push/{status,subscribe,test} routes with Cache-Control: no-store, no-transform', async () => {
    const h = createHarness();
    try {
      // Unauthenticated requests fail closed with 401.
      expect((await h.app.request('/api/push/status')).status).toBe(401);
      expect((await h.app.request('/api/push/subscribe', { method: 'POST' })).status).toBe(401);
      expect((await h.app.request('/api/push/subscribe', { method: 'DELETE' })).status).toBe(401);
      expect((await h.app.request('/api/push/test', { method: 'POST' })).status).toBe(401);

      // Authenticated status disables compression and sets no-store + no-transform.
      const st1 = await h.app.request('/api/push/status', {
        headers: { ...h.headersA, 'accept-encoding': 'br, gzip' },
      });
      expect(st1.status).toBe(200);
      expect(st1.headers.get('content-encoding')).toBeNull();
      const cc = st1.headers.get('cache-control') ?? '';
      expect(cc).toContain('no-store');
      expect(cc).toContain('no-transform');
      expect(await st1.json()).toEqual({
        supported: true,
        public_key: TEST_VAPID_KEYS.publicKey,
        subscribed: false,
        subscription_count: 0,
      });

      // SSRF endpoint rejected via HTTP route.
      const badSub = await h.app.request('/api/push/subscribe', {
        method: 'POST',
        headers: h.headersA,
        body: JSON.stringify({
          endpoint: 'http://127.0.0.1:8080/internal',
          keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
        }),
      });
      expect(badSub.status).toBe(403);

      // Valid subscribe on device A and device B.
      const endpointA = 'https://fcm.googleapis.com/fcm/send/device-a';
      const endpointB = 'https://web.push.apple.com/device-b';
      const subA = await h.app.request('/api/push/subscribe', {
        method: 'POST',
        headers: h.headersA,
        body: JSON.stringify({
          endpoint: endpointA,
          keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
        }),
      });
      expect(subA.status).toBe(200);
      expect(await subA.json()).toEqual({
        ok: true,
        subscribed: true,
        subscription_count: 1,
      });
      await h.app.request('/api/push/subscribe', {
        method: 'POST',
        headers: h.headersB,
        body: JSON.stringify({
          endpoint: endpointB,
          keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
        }),
      });

      // Endpoint-scoped status reflects exact subscription match.
      const stExact = await h.app.request(
        `/api/push/status?endpoint=${encodeURIComponent(endpointA)}`,
        { headers: h.headersA },
      );
      expect(await stExact.json()).toMatchObject({ subscribed: true, subscription_count: 1 });
      const stOther = await h.app.request(
        `/api/push/status?endpoint=${encodeURIComponent(endpointB)}`,
        { headers: h.headersA },
      );
      expect(await stOther.json()).toMatchObject({ subscribed: false, subscription_count: 1 });

      // POST /api/push/test sends only to device A with strictly redacted test payload.
      const testResp = await h.app.request('/api/push/test', {
        method: 'POST',
        headers: h.headersA,
        body: JSON.stringify({}),
      });
      expect(testResp.status).toBe(200);
      expect(await testResp.json()).toEqual({
        ok: true,
        sent: 1,
        failed: 0,
        removed: 0,
      });
      expect(h.mockDriver.calls).toHaveLength(1);
      expect(h.mockDriver.calls[0]?.endpoint).toBe(endpointA);
      expect(JSON.parse(h.mockDriver.calls[0]!.payload)).toEqual(buildRedactedPushPayload('test'));

      // DELETE /api/push/subscribe removes device A subscription without touching device B.
      const unsub = await h.app.request('/api/push/subscribe', {
        method: 'DELETE',
        headers: h.headersA,
        body: JSON.stringify({ endpoint: endpointA }),
      });
      expect(unsub.status).toBe(200);
      expect(await unsub.json()).toEqual({
        ok: true,
        subscribed: false,
        subscription_count: 0,
      });
      expect(h.pushStore.countForDevice(h.deviceB.deviceId)).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('triggers redacted non-blocking push post-commit from AttentionGate obeying approval exemption & proactive switches', async () => {
    const h = createHarness();
    try {
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/gate-test',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });

      // Disable proactive reminders: approval still pushes, routine run_alert is suppressed.
      writeSystemMeta(
        h.db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ proactive_reminders_enabled: false }),
      );

      h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_secret_payment_999',
        title: 'Wire $50,000 to Alice (secret token sk-live-xyz)',
        urgency: 0.95,
        actionability: 1.0,
        requiresExplicitApproval: true,
        dedupeKey: 'apr:999',
      });
      h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_suppressed_1',
        title: 'Background research finished',
        urgency: 0.5,
        actionability: 0.4,
      });
      await h.webPush.flushPendingDeliveries();

      expect(h.getCallbackSawOpenTx()).toBe(false);
      expect(h.mockDriver.calls).toHaveLength(1);
      const approvalPayload = JSON.parse(h.mockDriver.calls[0]!.payload);
      expect(approvalPayload).toEqual(buildRedactedPushPayload('approval'));
      // Verify zero leakage of title, secret, or refId.
      expect(h.mockDriver.calls[0]!.payload).not.toContain('Alice');
      expect(h.mockDriver.calls[0]!.payload).not.toContain('sk-live-xyz');
      expect(h.mockDriver.calls[0]!.payload).not.toContain('apr_secret_payment_999');

      // Duplicate dedupeKey must not re-push.
      h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_secret_payment_999',
        title: 'Wire $50,000 to Alice',
        urgency: 0.95,
        actionability: 1.0,
        requiresExplicitApproval: true,
        dedupeKey: 'apr:999',
      });
      await h.webPush.flushPendingDeliveries();
      expect(h.mockDriver.calls).toHaveLength(1);

      // Re-enable proactive reminders: run_alert pushes once; coalesced second alert & digest do not push.
      writeSystemMeta(
        h.db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ proactive_reminders_enabled: true }),
      );
      const nowIso = '2026-12-31T10:00:00.000Z';
      const firstAlert = h.attentionGate.coalesceCompletionAlert({
        kind: 'run_alert',
        refId: 'run_done_1',
        title: 'Quarterly report generated for CEO@example.com',
        urgency: 0.6,
        actionability: 0.5,
        nowIso,
      });
      expect(firstAlert.coalesced).toBe(false);

      const secondAlert = h.attentionGate.coalesceCompletionAlert({
        kind: 'run_alert',
        refId: 'run_done_2',
        title: 'Second worker finished within 30s',
        urgency: 0.6,
        actionability: 0.5,
        nowIso: '2026-12-31T10:00:30.000Z',
      });
      expect(secondAlert.coalesced).toBe(true);

      h.attentionGate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'dig_1',
        title: 'Daily digest item',
        urgency: 0.2,
        actionability: 0.2,
        preferredSurface: 'digest',
      });

      await h.webPush.flushPendingDeliveries();
      expect(h.getCallbackSawOpenTx()).toBe(false);
      expect(h.mockDriver.calls).toHaveLength(2);
      expect(JSON.parse(h.mockDriver.calls[1]!.payload)).toEqual(
        buildRedactedPushPayload('run_alert'),
      );
      expect(h.mockDriver.calls[1]!.payload).not.toContain('CEO@example.com');
    } finally {
      h.cleanup();
    }
  });

  it('cleans up push subscriptions on device revocation, clears VAPID+subscriptions on Day-0 reset, and excludes both from backups', async () => {
    const h = createHarness({ fileBacked: true });
    try {
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/backup-a',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });
      await h.webPush.subscribe({
        deviceId: h.deviceB.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/backup-b',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });

      // 1. Backup export excludes push_subscriptions and web_push_vapid_public_key from BOTH JSON and binary SQLite snapshot.
      const exported = exportBackupZip(h.db, h.dir, [
        'conversations',
        'memories',
        'settings',
        'library_files',
      ]);
      const entries = unzipSync(exported.buffer);
      const snapshotText = Buffer.from(entries['snapshot.json']!).toString('utf8');
      expect(snapshotText).not.toContain('backup-a');
      expect(snapshotText).not.toContain('web_push_vapid_public_key');
      expect(snapshotText).not.toContain(TEST_VAPID_KEYS.publicKey);
      expect(snapshotText).not.toContain(TEST_VAPID_KEYS.privateKey);

      const sqliteEntry = entries['snapshot/ailora-backup.sqlite'];
      expect(sqliteEntry).toBeTruthy();
      const tmpRestorePath = join(h.dir, 'exported-check.sqlite');
      writeFileSync(tmpRestorePath, sqliteEntry!);
      const snapDb = new DatabaseSync(tmpRestorePath, { readOnly: true });
      try {
        const pushCount = snapDb
          .prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions')
          .get() as { cnt: number };
        expect(pushCount.cnt).toBe(0);
        const vapidMeta = snapDb
          .prepare('SELECT value FROM system_meta WHERE key = ?')
          .get(SYSTEM_META_KEYS.webPushVapidPublicKey);
        expect(vapidMeta).toBeUndefined();
      } finally {
        snapDb.close();
      }

      // 2. Revoking device B removes device B's push subscription while leaving device A intact.
      const revokeResp = await h.app.request(`/api/devices/${h.deviceB.deviceId}`, {
        method: 'DELETE',
        headers: h.headersA,
      });
      expect(revokeResp.status).toBe(200);
      expect(h.pushStore.countForDevice(h.deviceB.deviceId)).toBe(0);
      expect(h.pushStore.countForDevice(h.deviceA.deviceId)).toBe(1);

      // 3. Day-0 reset clears remaining push_subscriptions, VAPID public key, and Vault VAPID private key.
      const resetResp = await h.app.request('/api/system/reset', {
        method: 'POST',
        headers: h.headersA,
        body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
      });
      expect(resetResp.status).toBe(200);
      expect(h.pushStore.countForDevice(h.deviceA.deviceId)).toBe(0);
      expect(h.pushStore.getVapidPublicKey()).toBeNull();
      expect(() => h.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'push')).toThrow(
        /is not bound in vault/i,
      );
    } finally {
      h.cleanup();
    }
  });

  it('never fires ghost Web Push when an enclosing withImmediateTx rolls back, and fires strictly post-commit', async () => {
    const h = createHarness();
    try {
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/tx-rollback-test',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });

      // 1. Enclosing transaction throws after evaluateAndEnqueue -> SQLite rolls back and zero push is dispatched.
      expect(() =>
        withImmediateTx(h.db, () => {
          h.attentionGate.evaluateAndEnqueue({
            kind: 'approval',
            refId: 'apr_rolled_back_1',
            title: 'Should roll back',
            urgency: 0.9,
            actionability: 1.0,
            requiresExplicitApproval: true,
          });
          throw new Error('simulated outer tx abort');
        }),
      ).toThrow('simulated outer tx abort');

      // 2. Enclosing transaction throws after coalesceCompletionAlert -> SQLite rolls back and zero push is dispatched.
      expect(() =>
        withImmediateTx(h.db, () => {
          h.attentionGate.coalesceCompletionAlert({
            kind: 'run_alert',
            refId: 'run_rolled_back_2',
            title: 'Coalesce candidate that rolls back',
            urgency: 0.6,
            actionability: 0.5,
          });
          throw new Error('simulated coalesce tx abort');
        }),
      ).toThrow('simulated coalesce tx abort');

      await h.webPush.flushPendingDeliveries();
      expect(h.mockDriver.calls).toHaveLength(0);
      const countAfterRollback = h.db
        .prepare('SELECT COUNT(*) AS cnt FROM attention_queue')
        .get() as { cnt: number };
      expect(countAfterRollback.cnt).toBe(0);

      // 3. Committed outer transaction fires onCapsuleEnqueued strictly after COMMIT.
      withImmediateTx(h.db, () => {
        h.attentionGate.evaluateAndEnqueue({
          kind: 'approval',
          refId: 'apr_committed_1',
          title: 'Committed approval',
          urgency: 0.9,
          actionability: 1.0,
          requiresExplicitApproval: true,
        });
      });

      await h.webPush.flushPendingDeliveries();
      expect(h.getCallbackSawOpenTx()).toBe(false);
      expect(h.mockDriver.calls).toHaveLength(1);
      expect(JSON.parse(h.mockDriver.calls[0]!.payload)).toEqual(
        buildRedactedPushPayload('approval'),
      );
    } finally {
      h.cleanup();
    }
  });

  it('routes RoutineScheduler dispatch failures through logger + AttentionGate -> Web Push post-commit and wires production chat.error broadcast', async () => {
    const h = createHarness();
    try {
      await h.webPush.subscribe({
        deviceId: h.deviceA.deviceId,
        endpoint: 'https://fcm.googleapis.com/fcm/send/scheduler-fail-test',
        keys: { p256dh: TEST_P256DH, auth: TEST_AUTH },
      });

      const logged: Array<{
        level: 'warn' | 'error';
        fields: Record<string, unknown>;
        msg: string;
      }> = [];
      const scheduler = new RoutineScheduler(h.db, h.runStore, {
        logger: {
          warn: (fields, msg) => logged.push({ level: 'warn', fields, msg }),
          error: (fields, msg) => logged.push({ level: 'error', fields, msg }),
        },
        attentionGate: h.attentionGate,
      });

      const tDue = Date.now() - 10_000;
      const rtn = scheduler.registerRoutine({
        title: '私密会议提醒 SecretBoardMeeting',
        cronExpr: '@once',
        sopId: 'sop.reminder.deliver',
        nextRunAtIso: new Date(tDue).toISOString(),
        nowMs: tDue - 60_000,
        config: {
          kind: 'reminder',
          one_shot: true,
          target_thread_id: 'thread_main',
          intent: '三点开私密董事会',
          remind_at: new Date(tDue).toISOString(),
        },
      });

      vi.spyOn(h.runStore, 'spawnRun').mockImplementationOnce(() => {
        throw new AiloraError('ERR_INTERNAL', 'simulated scheduler dispatch failure');
      });

      const ticks = scheduler.tickDueRoutines({ threadId: 'thread_main', nowMs: tDue + 1_000 });
      expect(ticks).toHaveLength(1);
      expect(ticks[0]?.errorCode).toBe('dispatch_failed');

      await h.webPush.flushPendingDeliveries();
      expect(h.getCallbackSawOpenTx()).toBe(false);
      expect(logged.some((entry) => entry.msg === 'scheduler.routine_dispatch_failed')).toBe(true);
      expect(h.mockDriver.calls).toHaveLength(1);
      expect(h.mockDriver.calls[0]!.payload).not.toContain('SecretBoardMeeting');
      expect(h.mockDriver.calls[0]!.payload).not.toContain(rtn.id);
      expect(JSON.parse(h.mockDriver.calls[0]!.payload)).toEqual(
        buildRedactedPushPayload('approval'),
      );

      // Verify RealtimeWsHub broadcasts schema-valid chat.error frames and main.ts wires both hooks.
      const wsHub = new RealtimeWsHub(h.db);
      const sentFrames: string[] = [];
      wsHub.addClient({
        readyState: 1,
        send: (data) => sentFrames.push(data),
      });
      wsHub.broadcastFrame({
        kind: 'chat.error',
        thread_id: 'thread_main',
        stream_id: 'run_test_1',
        error: { code: 'presentation_unavailable', retryable: true },
      });
      expect(sentFrames).toHaveLength(1);
      const parsedFrame = WsServerFrameSchema.parse(JSON.parse(sentFrames[0]!));
      expect(parsedFrame).toEqual({
        kind: 'chat.error',
        thread_id: 'thread_main',
        stream_id: 'run_test_1',
        error: { code: 'presentation_unavailable', retryable: true },
      });

      const mainSrc = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8');
      expect(mainSrc).toContain('new RoutineScheduler(db, runStore, { logger, attentionGate })');
      expect(mainSrc).toContain("kind: 'chat.error'");
      expect(mainSrc).toContain('onTurnError:');
    } finally {
      h.cleanup();
    }
  });
});
