import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  AuthAndPairingService,
  DualModeTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionTriageEngine,
  IdentityAndMarkdownProjector,
  MemorySteward,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createTestServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-http-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);

  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('interaction-test-master-key');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'chat-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'mini-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.1,
          outputCostPer1M: 0.2,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'm1' },
              { type: 'text-delta', id: 'm1', delta: 'Good morning, ' },
              { type: 'text-delta', id: 'm1', delta: 'desk is quiet.' },
              { type: 'text-end', id: 'm1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 100, noCache: 60, cacheRead: 40, cacheWrite: 0 },
                  outputTokens: { total: 20, text: 20, reasoning: 0 },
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
  const triage = new AttentionTriageEngine(db);
  projector.syncThreeIdentityDocs();

  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const router = new DualModeTurnRouter(db, runStore, steward, gateway, wsHub);
  const { app, injectWebSocket } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    triage,
    gateway,
  });

  return {
    dir,
    db,
    auth,
    wsHub,
    app,
    injectWebSocket,
    cleanup: () => {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('apps/server Interaction Gateway (Auth, Pairing, Turn Routing, WS, Sync)', () => {
  it('enforces QR pairing 3-strike revoke, cookie Origin CSRF check, and dual-mode routing', async () => {
    const ctx = createTestServer();
    try {
      const health = await ctx.app.request('/healthz');
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true, brain: 'ok' });

      // Unauthenticated /api/* rejects with 401
      const unauth = await ctx.app.request('/api/threads');
      expect(unauth.status).toBe(401);

      // Day-0 bootstrap invite + 3-strike wrong secret revocation
      const inv1Res = await ctx.app.request('/api/pairing/invites', { method: 'POST', body: '{}' });
      expect(inv1Res.status).toBe(201);
      const inv1 = (await inv1Res.json()) as { invite_id: string; one_time_secret: string };

      for (let i = 1; i <= 2; i++) {
        const bad = await ctx.app.request('/api/pairing/redeem', {
          method: 'POST',
          body: JSON.stringify({
            invite_id: inv1.invite_id,
            one_time_secret: 'wrong-secret',
            platform: 'web',
          }),
        });
        expect(bad.status).toBe(400);
      }
      const strike3 = await ctx.app.request('/api/pairing/redeem', {
        method: 'POST',
        body: JSON.stringify({
          invite_id: inv1.invite_id,
          one_time_secret: 'wrong-secret',
          platform: 'web',
        }),
      });
      expect(strike3.status).toBe(403);

      // Fresh valid invite sets HttpOnly; SameSite=Strict cookie for Web client
      const inv2Res = await ctx.app.request('/api/pairing/invites', { method: 'POST', body: '{}' });
      const inv2 = (await inv2Res.json()) as { invite_id: string; one_time_secret: string };
      const redeemOk = await ctx.app.request('/api/pairing/redeem', {
        method: 'POST',
        body: JSON.stringify({
          invite_id: inv2.invite_id,
          one_time_secret: inv2.one_time_secret,
          device_name: 'Desk Safari',
          platform: 'web',
        }),
      });
      expect(redeemOk.status).toBe(200);
      const setCookieHeader = redeemOk.headers.get('set-cookie') ?? '';
      expect(setCookieHeader).toContain('HttpOnly');
      expect(setCookieHeader).toContain('SameSite=Strict');
      const sessionCookie = setCookieHeader.split(';')[0]!;

      // Cookie-authenticated POST without matching Origin fails CSRF check cleanly (403)
      const badOrigin = await ctx.app.request('/api/focus-mode', {
        method: 'PATCH',
        headers: {
          cookie: sessionCookie,
          host: 'ailora.local',
          origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ focus_mode: 'deep_focus' }),
      });
      expect(badOrigin.status).toBe(403);

      // Matching Origin passes cleanly
      const goodOrigin = await ctx.app.request('/api/focus-mode', {
        method: 'PATCH',
        headers: {
          cookie: sessionCookie,
          host: 'ailora.local',
          origin: 'https://ailora.local',
        },
        body: JSON.stringify({ focus_mode: 'deep_focus' }),
      });
      expect(goodOrigin.status).toBe(200);

      // Native Bearer device tests Spark capture, Direct Turn, Durable Run & Outbox idempotency
      const nativeCreds = ctx.auth.issueDeviceCredentials({ name: 'CLI', platform: 'cli' });
      const authHeaders = {
        authorization: `Bearer ${nativeCreds.deviceToken}`,
        'content-type': 'application/json',
      };

      // 1. Spark capture creates 0 Runs
      const sparkTurn = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: '记一下买咖啡豆',
          client_mutation_id: 'mut_spark_0001',
        }),
      });
      expect(sparkTurn.status).toBe(201);
      const sparkJson = (await sparkTurn.json()) as { kind: string };
      expect(sparkJson.kind).toBe('spark');
      const runsRes = await ctx.app.request('/api/runs', { headers: authHeaders });
      expect(((await runsRes.json()) as { items: unknown[] }).items).toHaveLength(0);

      // Duplicate Outbox mutation deduplicates idempotently
      const dupTurn = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: '记一下买咖啡豆',
          client_mutation_id: 'mut_spark_0001',
        }),
      });
      expect(dupTurn.status).toBe(200);
      expect(((await dupTurn.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

      // 2. Direct Turn streams reply cleanly without spawning a Run
      const directTurn = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: 'How does the desk look today?',
          client_mutation_id: 'mut_direct_0002',
        }),
      });
      expect(directTurn.status).toBe(201);
      const directJson = (await directTurn.json()) as {
        kind: string;
        replyMessage: { content_json: string };
      };
      expect(directJson.kind).toBe('direct_reply');
      expect(JSON.parse(directJson.replyMessage.content_json).text).toBe(
        'Good morning, desk is quiet.',
      );

      // 3. Durable Handoff spawns a Run immediately without blocking
      const runTurn = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: '/run Gather release notes',
          client_mutation_id: 'mut_run_0003',
        }),
      });
      expect(runTurn.status).toBe(201);
      const runJson = (await runTurn.json()) as {
        kind: string;
        run: { id: string; status: string };
      };
      expect(runJson.kind).toBe('durable_run');
      expect(runJson.run.status).toBe('queued');

      // Settings WCAG AA rejection on bad custom palette
      const badSettings = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({
          custom_palette: { ink: '#dcdcdc', muted: '#e5e5e5' },
        }),
      });
      expect(badSettings.status).toBe(400);

      // Cannot delete main thread
      const delMain = await ctx.app.request('/api/threads/thread_main', {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(delMain.status).toBe(409);

      // Old event_log cursor > 30 days triggers 410 SyncCursorExpired
      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare('UPDATE event_log SET created_at = ? WHERE seq = 1')
          .run('2025-01-01T00:00:00Z');
      });
      const expiredSync = await ctx.app.request('/api/sync/events?since_seq=1', {
        headers: authHeaders,
      });
      expect(expiredSync.status).toBe(410);
    } finally {
      ctx.cleanup();
    }
  });

  it('authenticates WebSocket upgrades via single-use 30s tickets, rejects ?token=, and replays events', async () => {
    const ctx = createTestServer();
    const server = serve({
      fetch: ctx.app.fetch,
      port: 0,
      hostname: '127.0.0.1',
    }) as Server;
    ctx.injectWebSocket(server);

    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', resolve);
    });

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
      const httpBase = `http://127.0.0.1:${addr.port}`;
      const wsBase = `ws://127.0.0.1:${addr.port}`;

      const creds = ctx.auth.issueDeviceCredentials({ name: 'WS Test', platform: 'desktop' });

      // Raw ?token= query param MUST fail
      const rawTokenStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBase}/ws?token=${creds.deviceToken}`);
        ws.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        ws.once('open', () => {
          ws.close();
          resolve(200);
        });
      });
      expect(rawTokenStatus).toBe(401);

      // Mint single-use 30s ticket via REST
      const ticketRes = await fetch(`${httpBase}/api/ws-ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${creds.deviceToken}` },
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      const received = await new Promise<string[]>((resolve, reject) => {
        const frames: string[] = [];
        const ws = new WebSocket(`${wsBase}/ws?since_seq=0&ticket=${encodeURIComponent(ticket)}`);
        ws.once('error', reject);
        ws.on('message', (data) => {
          frames.push(data.toString());
          if (frames.length >= 2) {
            ws.close();
            resolve(frames);
          }
        });
      });
      expect(received.some((f) => f.includes('"kind":"event"'))).toBe(true);
      expect(received.some((f) => f.includes('"kind":"presence.state"'))).toBe(true);

      // Unauthenticated probe returns HTTP 200 paired: false cleanly; authenticated probe returns paired: true
      const anonSession = await fetch(`${httpBase}/api/auth/session`);
      expect(anonSession.status).toBe(200);
      expect(((await anonSession.json()) as { paired: boolean }).paired).toBe(false);

      const authSession = await fetch(`${httpBase}/api/auth/session`, {
        headers: { authorization: `Bearer ${creds.deviceToken}` },
      });
      expect(authSession.status).toBe(200);
      expect(((await authSession.json()) as { paired: boolean }).paired).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.cleanup();
    }
  });
});
