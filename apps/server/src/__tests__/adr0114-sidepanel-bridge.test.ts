import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { WebSocket } from 'ws';
import { BrowserBridgeServerFrameSchema } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore } from '../approval/index.js';
import {
  BROWSER_EXTENSION_BUNDLE_FILES,
  buildBrowserExtensionZip,
} from '../config/extension-bundle.js';
import { readZipArchive } from '../config/zip.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { BrowserSessionManager, RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

function readBundledExtensionBackgroundForVm(bgPath: string): string {
  const dir = dirname(bgPath);
  const raw = readFileSync(bgPath, 'utf8');
  return raw.replace(
    /import\s*\{[\s\S]*?\}\s*from\s*['"](\.\/lib\/[^'"]+)['"]\s*;/g,
    (_match, relPath: string) => {
      const modSrc = readFileSync(resolve(dir, relPath), 'utf8');
      return modSrc.replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var)\b)/gm, '');
    },
  );
}

describe('ADR-0114: Chrome Side Panel Bridge Closure & MV3 Modularization', () => {
  it('packages modular ES lib files in extension.zip and resolves waitForTabComplete immediately on already-complete tabs', async () => {
    expect(BROWSER_EXTENSION_BUNDLE_FILES).toContain('lib/url-policy.js');
    expect(BROWSER_EXTENSION_BUNDLE_FILES).toContain('lib/key-map.js');
    expect(BROWSER_EXTENSION_BUNDLE_FILES).toContain('lib/redline-inspector.js');

    const extDir = resolve(process.cwd(), '../../extensions/ailora-browser');
    const zipBuf = buildBrowserExtensionZip(extDir, { appOrigin: 'https://desk.example.com' });
    const entries = readZipArchive(zipBuf);
    const names = entries.map((e) => e.path);
    expect(names).toContain('ailora-browser/lib/url-policy.js');
    expect(names).toContain('ailora-browser/lib/key-map.js');
    expect(names).toContain('ailora-browser/lib/redline-inspector.js');

    // Verify waitForTabComplete does not stall 20s when tab is already complete before onUpdated fires.
    const bgCode = readBundledExtensionBackgroundForVm(resolve(extDir, 'background.js'));
    let removedListener = false;
    const sandbox: Record<string, unknown> = {
      URL,
      Set,
      Map,
      Promise,
      setTimeout,
      clearTimeout,
      console,
      chrome: {
        sidePanel: { setPanelBehavior: () => Promise.resolve() },
        storage: {
          local: {
            get: async () => ({}),
            set: async () => undefined,
            remove: async () => undefined,
          },
        },
        tabs: {
          get: async (id: number) => ({ id, status: 'complete', url: 'https://example.com' }),
          onUpdated: {
            addListener: () => undefined,
            removeListener: () => {
              removedListener = true;
            },
          },
          onRemoved: { addListener: () => undefined },
          onActivated: { addListener: () => undefined },
        },
        runtime: {
          getManifest: () => ({ version: '2.1.0' }),
          onMessage: { addListener: () => undefined },
          sendMessage: () => Promise.resolve(),
        },
      },
    };
    vm.runInNewContext(`${bgCode}\nglobalThis.__wait = waitForTabComplete;`, sandbox);
    const waitForTabComplete = sandbox['__wait'] as (
      tabId: number,
      timeoutMs: number,
    ) => Promise<void>;
    const start = Date.now();
    await waitForTabComplete(42, 15_000);
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(removedListener).toBe(true);

    // MAJOR-8: must NOT resolve prematurely while `pendingUrl` is still set.
    const listenerBox: {
      cb: ((id: number, info: { status?: string }, tab?: { pendingUrl?: string }) => void) | null;
    } = { cb: null };
    let pendingState: { id: number; status: string; url: string; pendingUrl?: string } = {
      id: 43,
      status: 'complete',
      url: 'https://old.example',
      pendingUrl: 'https://new.example',
    };
    const sandbox2: Record<string, unknown> = {
      URL,
      Set,
      Map,
      Promise,
      setTimeout,
      clearTimeout,
      console,
      chrome: {
        sidePanel: { setPanelBehavior: () => Promise.resolve() },
        storage: {
          local: {
            get: async () => ({}),
            set: async () => undefined,
            remove: async () => undefined,
          },
        },
        tabs: {
          get: async () => pendingState,
          onUpdated: {
            addListener: (
              fn: (id: number, info: { status?: string }, tab?: { pendingUrl?: string }) => void,
            ) => {
              listenerBox.cb = fn;
            },
            removeListener: () => undefined,
          },
          onRemoved: { addListener: () => undefined },
          onActivated: { addListener: () => undefined },
        },
        runtime: {
          getManifest: () => ({ version: '2.1.0' }),
          onMessage: { addListener: () => undefined },
          sendMessage: () => Promise.resolve(),
        },
      },
    };
    vm.runInNewContext(`${bgCode}\nglobalThis.__wait = waitForTabComplete;`, sandbox2);
    const wait2 = sandbox2['__wait'] as (tabId: number, timeoutMs: number) => Promise<void>;
    let resolvedEarly = false;
    const p = wait2(43, 5_000).then(() => {
      resolvedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(resolvedEarly).toBe(false);
    pendingState = { id: 43, status: 'complete', url: 'https://new.example' };
    listenerBox.cb?.(43, { status: 'complete' }, pendingState);
    await p;
    expect(resolvedEarly).toBe(true);
  });

  it('syncs theme, locale, non-email threads, pending checkpoints, active run progress, and delivery_group attachments over /browser-bridge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0114-bridge-'));
    let server: ReturnType<typeof serve> | null = null;
    let db: ReturnType<typeof openAiloraDatabase> | null = null;
    try {
      db = openAiloraDatabase({ dbPath: join(dir, 'brain.db') });
      runMigrations(db);
      const nowIso = new Date().toISOString();

      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', 'midnight-study', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(nowIso);
      db.prepare('UPDATE user_state SET locale = ?, updated_at = ? WHERE id = 1').run(
        'en-US',
        nowIso,
      );

      // Seed one normal branch thread + one email-routed branch thread (which must be excluded).
      db.prepare(
        `INSERT INTO threads (id, kind, title, parent_thread_id, pinned, created_at, updated_at)
         VALUES ('thr_research', 'branch', 'Research Branch', 'thread_main', 1, ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO threads (id, kind, title, parent_thread_id, pinned, created_at, updated_at)
         VALUES ('thr_email_secret', 'branch', 'Email Thread', 'thread_main', 0, ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_email_1', 'thr_email_secret', 'user', '{"text":"Hi","email_source":{"from":"a@b.com"}}', ?)`,
      ).run(nowIso);

      // Seed a pure delivery_group bubble (text: '') + active run + pending human checkpoint on thr_research.
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_deliv_1', 'thr_research', 'ailora', '{"text":"","blocks":[{"type":"delivery_group","items":[{"title":"Budget Sheet","kind":"html_app","board_id":"brd_budget"}]}]}', ?)`,
      ).run(nowIso);
      db.prepare(
        `INSERT INTO runs (id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at)
         VALUES ('run_br_1', 'thr_research', 'react', 'Drafting comparison', 'running', 'async', 6, 1.0, 60000, 'idem_br_1', 'trace_br_1', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO human_checkpoints (id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at)
         VALUES ('hc_br_1', 'run_br_1', 'thr_research', 'msg_deliv_1', 'direction', 'Pick layout', 'Choose A or B', 'pending', ?, ?)`,
      ).run(nowIso, nowIso);

      const auth = new AuthAndPairingService(db);
      const wsHub = new RealtimeWsHub(db);
      const runStore = new RunStore(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      const gateway = new ModelGateway({ db, vault, catalog: {} });
      const approvalGate = new ApprovalGate(db);
      const connectorPolicy = new ConnectorPolicyStore(db);
      const steward = new MemorySteward(db, gateway);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const attentionGate = new AttentionGate(db, { dataDir: dir });
      const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
        dataDir: dir,
        projector,
      });
      const browserSessionManager = new BrowserSessionManager({
        db,
        dataDir: dir,
        approvalGate,
        connectorPolicy,
      });

      const { app, injectWebSocket } = createInteractionApp({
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
        browserSessionManager,
      });

      server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
      injectWebSocket(server);
      await new Promise<void>((resolveReady) => {
        if (server?.listening) resolveReady();
        else server?.once('listening', () => resolveReady());
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP port');
      const wsUrl = `ws://127.0.0.1:${address.port}/browser-bridge`;
      const issued = browserSessionManager.bridge.createPairingToken('Side Panel Test');

      const ws = new WebSocket(wsUrl);
      const received: Array<Record<string, unknown>> = [];
      const waitFrame = (pred: (f: Record<string, unknown>) => boolean) =>
        new Promise<Record<string, unknown>>((resolveFrame, rejectFrame) => {
          const existing = received.find(pred);
          if (existing) {
            resolveFrame(existing);
            return;
          }
          const timer = setTimeout(
            () => rejectFrame(new Error('Timed out waiting for frame')),
            5000,
          );
          const onMsg = (buf: Buffer) => {
            const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
            received.push(parsed);
            if (pred(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              resolveFrame(parsed);
            }
          };
          ws.on('message', onMsg);
        });

      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once('open', () => resolveOpen());
        ws.once('error', rejectOpen);
      });

      ws.send(JSON.stringify({ type: 'hello', token: issued.token, extension_version: '2.1.0' }));
      const helloAck = await waitFrame((f) => f['type'] === 'hello_ack');
      expect(BrowserBridgeServerFrameSchema.parse(helloAck)).toMatchObject({
        type: 'hello_ack',
        theme: 'midnight-study',
        locale: 'en-US',
      });

      ws.send(JSON.stringify({ type: 'chat_sync', thread_id: 'thr_research', limit: 20 }));
      const history = await waitFrame(
        (f) => f['type'] === 'chat_history' && f['thread_id'] === 'thr_research',
      );
      const parsedHistory = BrowserBridgeServerFrameSchema.parse(history);
      if (parsedHistory.type !== 'chat_history') throw new Error('Expected chat_history');

      expect(parsedHistory.theme).toBe('midnight-study');
      expect(parsedHistory.locale).toBe('en-US');
      expect(parsedHistory.threads?.map((t) => t.id)).toContain('thread_main');
      expect(parsedHistory.threads?.map((t) => t.id)).toContain('thr_research');
      expect(parsedHistory.threads?.map((t) => t.id)).not.toContain('thr_email_secret');
      expect(parsedHistory.pending_checkpoints).toEqual([
        { id: 'hc_br_1', run_id: 'run_br_1', title: 'Pick layout', kind: 'direction' },
      ]);
      expect(parsedHistory.progress).toEqual({
        state: 'running',
        label: 'Drafting comparison',
      });
      expect(parsedHistory.messages).toHaveLength(1);
      expect(parsedHistory.messages[0]?.attachments).toEqual([
        { title: 'Budget Sheet', kind: 'html_app', board_id: 'brd_budget' },
      ]);

      // BLOCK-1 & BLOCK-2 regression: hidden email run progress and unlinked/cross-thread events
      // MUST NOT leak onto `/browser-bridge` (fail-closed, zero raw `active_run_id` leakage).
      db.prepare(
        `INSERT INTO runs (id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at)
         VALUES ('run_email_secret', 'thr_email_secret', 'react', 'Hidden email task', 'running', 'async', 6, 1.0, 60000, 'idem_em_1', 'trace_em_1', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO human_checkpoints (id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at)
         VALUES ('hc_email_secret', 'run_email_secret', 'thr_email_secret', 'msg_email_1', 'direction', 'Secret CP', 'Private', 'pending', ?, ?)`,
      ).run(nowIso, nowIso);

      const frameCountBefore = received.length;
      wsHub.broadcastFrame({
        kind: 'progress.state',
        state: 'working',
        active_run_id: 'run_email_secret',
        updated_at: nowIso,
      });
      wsHub.broadcastFrame({
        kind: 'event',
        event: {
          seq: 99901,
          event_type: 'run.updated',
          entity_type: 'run',
          entity_id: 'run_email_secret',
          payload: { status: 'running' },
          is_tombstone: false,
          created_at: nowIso,
        },
      });
      wsHub.broadcastFrame({
        kind: 'event',
        event: {
          seq: 99902,
          event_type: 'checkpoint.decided',
          entity_type: 'checkpoint',
          entity_id: 'hc_email_secret',
          payload: { checkpoint_id: 'hc_email_secret', status: 'approved' },
          is_tombstone: false,
          created_at: nowIso,
        },
      });
      // Active run on subscribed `thr_research` forwards sanitized progress WITHOUT active_run_id.
      wsHub.broadcastFrame({
        kind: 'progress.state',
        state: 'checking',
        active_run_id: 'run_br_1',
        updated_at: nowIso,
      });
      const progressEvt = await waitFrame(
        (f) =>
          f['type'] === 'chat_event' &&
          (f['frame'] as Record<string, unknown> | undefined)?.['kind'] === 'progress.state',
      );
      const newFrames = received.slice(frameCountBefore);
      expect(JSON.stringify(newFrames)).not.toContain('run_email_secret');
      expect(JSON.stringify(newFrames)).not.toContain('hc_email_secret');
      expect(JSON.stringify(newFrames)).not.toContain('run_br_1');
      expect(progressEvt['frame']).toMatchObject({
        kind: 'progress.state',
        thread_id: 'thr_research',
        state: 'checking',
      });

      ws.close();
      await new Promise<void>((resolveClosed) => {
        if (ws.readyState === WebSocket.CLOSED) resolveClosed();
        else ws.once('close', () => resolveClosed());
      });
    } finally {
      server?.close();
      db?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
