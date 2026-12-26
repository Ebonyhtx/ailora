import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createBootstrapTestHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0097-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('adr0097-test-master-key-32-chars-ok');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'm',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({ chunks: [] }),
        }),
      }),
  });

  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const steward = new MemorySteward(db, gateway);
  const runStore = new RunStore(db);
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    attentionGate: new AttentionGate(db),
    gateway,
    allowedOrigins: ['https://ailora.example'],
  });

  const pairDevice = () => {
    const invite = auth.createPairingInvite({ ttlSeconds: 180 });
    return auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'Test Desk',
      platform: 'web',
      clientIp: '127.0.0.1',
      createWebSession: true,
    });
  };

  return {
    app,
    db,
    auth,
    gateway,
    wsHub,
    pairDevice,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0097: GET /api/desk/bootstrap & safe read-only API compression', () => {
  it('fails closed when unauthenticated, invalid cookie, or revoked device and never leaks Desk data', async () => {
    const ctx = createBootstrapTestHarness();
    try {
      // Day-0 (0 paired devices)
      const day0Res = await ctx.app.request('/api/desk/bootstrap');
      expect(day0Res.status).toBe(200);
      expect(day0Res.headers.get('cache-control')).toContain('no-store');
      const day0Body = (await day0Res.json()) as Record<string, unknown>;
      expect(day0Body).toEqual({ paired: false, can_bootstrap: true });
      expect(day0Body['settings']).toBeUndefined();
      expect(day0Body['messages']).toBeUndefined();

      // Pair a device -> unauthenticated now sees can_bootstrap: false
      const paired = ctx.pairDevice();
      const anonRes = await ctx.app.request('/api/desk/bootstrap');
      expect(anonRes.status).toBe(200);
      expect(await anonRes.json()).toEqual({ paired: false, can_bootstrap: false });

      // Invalid cookie fails closed without leaking Desk data
      const badCookieRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          cookie: 'ailora_session=invalid-session-token',
        },
      });
      expect(badCookieRes.status).toBe(200);
      expect(await badCookieRes.json()).toEqual({ paired: false, can_bootstrap: false });

      // Valid session cookie succeeds
      const cookieRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          cookie: `ailora_session=${paired.sessionToken}`,
        },
      });
      expect(cookieRes.status).toBe(200);
      const cookieBody = (await cookieRes.json()) as { paired: boolean; device_id?: string };
      expect(cookieBody.paired).toBe(true);
      expect(cookieBody.device_id).toBe(paired.deviceId);

      // Pair a second device so revoking the first leaves active devices > 0 (can_bootstrap stays false)
      ctx.pairDevice();
      ctx.auth.revokeDevice(paired.deviceId);
      const revokedRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
        },
      });
      expect(revokedRes.status).toBe(200);
      expect(await revokedRes.json()).toEqual({ paired: false, can_bootstrap: false });

      const revokedCookieRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          cookie: `ailora_session=${paired.sessionToken}`,
        },
      });
      expect(revokedCookieRes.status).toBe(200);
      expect(await revokedCookieRes.json()).toEqual({ paired: false, can_bootstrap: false });
    } finally {
      ctx.cleanup();
    }
  });

  it('returns complete critical Desk snapshot, honors thread_id safely, reports exact >200 event_log cursor, and compresses JSON', async () => {
    const ctx = createBootstrapTestHarness();
    try {
      const paired = ctx.pairDevice();
      const nowIso = new Date().toISOString();

      // Seed a branch thread, a hidden workspace thread, and large messages (> 1 KB)
      ctx.db
        .prepare(
          `INSERT INTO threads (id, kind, title, created_at, updated_at)
           VALUES (?, 'branch', 'Branch One', ?, ?), (?, 'workspace', 'Internal WS', ?, ?)`,
        )
        .run('thr_branch_1', nowIso, nowIso, 'thr_ws_internal', nowIso, nowIso);

      const longText = '云端桌前加载优化回归测试内容。'.repeat(120);
      ctx.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', 'ailora', ?, ?), (?, 'thr_branch_1', 'ailora', ?, ?)`,
        )
        .run(
          'msg_main_1',
          JSON.stringify({ text: longText }),
          nowIso,
          'msg_branch_1',
          JSON.stringify({ text: 'Branch message' }),
          nowIso,
        );

      // Seed > 200 event_log entries to verify O(1) MAX(seq) exceeds the 200-row /api/sync/events cap
      const insertEvt = ctx.db.prepare(
        `INSERT INTO event_log (event_type, entity_type, entity_id, payload_json, is_tombstone, created_at)
         VALUES ('thread.updated', 'thread', 'thread_main', '{}', 0, ?)`,
      );
      for (let i = 0; i < 235; i += 1) {
        insertEvt.run(nowIso);
      }
      const expectedMaxSeq = ctx.wsHub.getLatestSeq();
      expect(expectedMaxSeq).toBeGreaterThanOrEqual(235);

      // Brotli-compressed bootstrap on default main thread
      const brRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'gzip, deflate, br',
        },
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers.get('content-encoding')).toBe('br');
      expect(brRes.headers.get('vary')).toContain('Accept-Encoding');
      expect(brRes.headers.get('cache-control')).toContain('no-store');
      const brBytes = Buffer.from(await brRes.arrayBuffer());
      expect(Number(brRes.headers.get('content-length'))).toBe(brBytes.byteLength);
      const boot = JSON.parse(brotliDecompressSync(brBytes).toString('utf8')) as {
        paired: boolean;
        active_thread_id: string;
        sync_next_seq: number;
        messages: { items: Array<{ id: string }> };
        threads: { items: Array<{ id: string }> };
        settings: { theme_id: string };
        character: { character: { display_name: string } };
        runs: { items: unknown[] };
        requests: { items: unknown[] };
        attention_capsule: { capsule_items: unknown[] };
        model_config: { vault_unlocked: boolean } | null;
        model_config_error: string | null;
        browser_sessions: { items: unknown[] };
      };

      expect(boot.paired).toBe(true);
      expect(boot.active_thread_id).toBe('thread_main');
      expect(boot.sync_next_seq).toBe(expectedMaxSeq);
      expect(boot.messages.items.some((m) => m.id === 'msg_main_1')).toBe(true);
      expect(boot.threads.items.some((t) => t.id === 'thr_ws_internal')).toBe(false);
      expect(boot.settings.theme_id).toBeTruthy();
      expect(boot.character.character.display_name).toBeTruthy();
      expect(Array.isArray(boot.runs.items)).toBe(true);
      expect(Array.isArray(boot.requests.items)).toBe(true);
      expect(Array.isArray(boot.attention_capsule.capsule_items)).toBe(true);
      expect(boot.model_config?.vault_unlocked).toBe(true);
      expect(boot.model_config_error).toBeNull();
      expect(Array.isArray(boot.browser_sessions.items)).toBe(true);

      // HEAD preserves Content-Encoding, Vary, and exact Content-Length with empty body
      const headRes = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'HEAD',
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br',
        },
      });
      const getMsgBrRes = await ctx.app.request('/api/threads/thread_main/messages', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br',
        },
      });
      const msgBrBytes = Buffer.from(await getMsgBrRes.arrayBuffer());
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-encoding')).toBe('br');
      expect(headRes.headers.get('vary')).toContain('Accept-Encoding');
      expect(Number(headRes.headers.get('content-length'))).toBe(msgBrBytes.byteLength);
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // Gzip negotiation on /api/threads/:id/messages
      const msgGzipRes = await ctx.app.request('/api/threads/thread_main/messages', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br;q=0, gzip;q=1',
        },
      });
      expect(msgGzipRes.status).toBe(200);
      expect(msgGzipRes.headers.get('content-encoding')).toBe('gzip');
      expect(msgGzipRes.headers.get('vary')).toContain('Accept-Encoding');
      const msgJson = JSON.parse(
        gunzipSync(Buffer.from(await msgGzipRes.arrayBuffer())).toString('utf8'),
      ) as { items: Array<{ id: string }> };
      expect(msgJson.items.some((m) => m.id === 'msg_main_1')).toBe(true);

      // Explicit valid branch thread_id returns branch messages
      const branchRes = await ctx.app.request('/api/desk/bootstrap?thread_id=thr_branch_1', {
        headers: { authorization: `Bearer ${paired.deviceToken}` },
      });
      const branchBoot = (await branchRes.json()) as {
        active_thread_id: string;
        messages: { items: Array<{ id: string }> };
      };
      expect(branchBoot.active_thread_id).toBe('thr_branch_1');
      expect(branchBoot.messages.items.some((m) => m.id === 'msg_branch_1')).toBe(true);

      // Hidden workspace thread_id is rejected back to main thread
      const wsThreadRes = await ctx.app.request('/api/desk/bootstrap?thread_id=thr_ws_internal', {
        headers: { authorization: `Bearer ${paired.deviceToken}` },
      });
      const wsThreadBoot = (await wsThreadRes.json()) as { active_thread_id: string };
      expect(wsThreadBoot.active_thread_id).toBe('thread_main');

      // Sensitive endpoints are NEVER compressed (BREACH defense-in-depth), even when payload >= 1 KB
      for (let i = 0; i < 20; i += 1) {
        ctx.db
          .prepare(
            `INSERT INTO personal_vault_items (id, name, site_url, origin, username, credential_handle, notes, created_at, updated_at)
             VALUES (?, ?, 'https://example.com', 'https://example.com', 'user@example.com', ?, ?, ?, ?)`,
          )
          .run(
            `pv_${i}`,
            `Account ${i} with padded description `.repeat(4),
            `cred://pv_${i}`,
            'notes '.repeat(20),
            nowIso,
            nowIso,
          );
      }
      const pvRes = await ctx.app.request('/api/personal-vault', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br, gzip',
        },
      });
      expect(pvRes.status).toBe(200);
      expect(pvRes.headers.get('content-encoding')).toBeNull();
      const pvBody = await pvRes.text();
      expect(Buffer.byteLength(pvBody)).toBeGreaterThan(1024);

      const authSessRes = await ctx.app.request('/api/auth/session', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br, gzip',
        },
      });
      expect(authSessRes.status).toBe(200);
      expect(authSessRes.headers.get('content-encoding')).toBeNull();

      // Identity-only negotiation, < 1 KB JSON, and non-GET requests stay uncompressed
      const identityBootRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'identity;q=1, br;q=0.5, gzip;q=0.5',
        },
      });
      expect(identityBootRes.status).toBe(200);
      expect(identityBootRes.headers.get('content-encoding')).toBeNull();
      expect(identityBootRes.headers.get('vary')).toContain('Accept-Encoding');

      const tinyRes = await ctx.app.request('/api/browser/sessions', {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br, gzip',
        },
      });
      expect(tinyRes.status).toBe(200);
      expect(tinyRes.headers.get('content-encoding')).toBeNull();
      expect(tinyRes.headers.get('vary')).toContain('Accept-Encoding');

      const postTicketRes = await ctx.app.request('/api/ws-ticket', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'content-type': 'application/json',
          'accept-encoding': 'br, gzip',
        },
        body: '{}',
      });
      expect(postTicketRes.status).toBe(200);
      expect(postTicketRes.headers.get('content-encoding')).toBeNull();

      // Raw JSON attachment with Accept-Ranges: bytes is skipped (prevents compressed range corruption)
      const jsonUpload = Buffer.from(JSON.stringify({ data: 'x'.repeat(2500) }), 'utf8');
      const form = new FormData();
      form.append('file', new Blob([jsonUpload], { type: 'application/json' }), 'payload.json');
      const uploadRes = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: { authorization: `Bearer ${paired.deviceToken}` },
        body: form,
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { id: string };
      const rawJsonRes = await ctx.app.request(`/api/library/${uploaded.id}/raw`, {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br, gzip',
        },
      });
      expect(rawJsonRes.status).toBe(200);
      expect(rawJsonRes.headers.get('content-encoding')).toBeNull();
      expect(rawJsonRes.headers.get('accept-ranges')).toBe('bytes');

      // Capability-token bundle-preview descriptor is excluded from compression (BREACH defense-in-depth)
      const bundlePreviewRes = await ctx.app.request(`/api/library/${uploaded.id}/bundle-preview`, {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          'accept-encoding': 'br, gzip',
        },
      });
      expect(bundlePreviewRes.headers.get('content-encoding')).toBeNull();
      expect(bundlePreviewRes.headers.get('vary')).toBeNull();

      // Idle >30-day high-water head cursor returns [] instead of 410 ERR_SYNC_CURSOR_EXPIRED
      const latestSeq = ctx.wsHub.getLatestSeq();
      const oldIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
      ctx.db.prepare('UPDATE event_log SET created_at = ?').run(oldIso);
      expect(ctx.wsHub.readEventsSince(latestSeq)).toEqual([]);
      expect(() => ctx.wsHub.readEventsSince(latestSeq - 1)).toThrow(/older than 30 days/i);

      // Corrupt model config degrades cleanly inside /api/desk/bootstrap without failing the request
      ctx.db
        .prepare(
          "INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES ('llm_providers_v2', ?, ?)",
        )
        .run('{corrupt-model-config-secret', nowIso);
      ctx.gateway.reloadModelConfig();
      const corruptRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: { authorization: `Bearer ${paired.deviceToken}` },
      });
      expect(corruptRes.status).toBe(200);
      const corruptBodyText = await corruptRes.text();
      expect(corruptBodyText).not.toContain('corrupt-model-config-secret');
      const corruptBoot = JSON.parse(corruptBodyText) as {
        paired: boolean;
        model_config: unknown;
        model_config_error: string | null;
      };
      expect(corruptBoot.paired).toBe(true);
      expect(corruptBoot.model_config).toBeNull();
      expect(corruptBoot.model_config_error).toBe('ERR_MODEL_CONFIG_CORRUPT');
    } finally {
      ctx.cleanup();
    }
  });
});
