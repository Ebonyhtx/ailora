import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  redactBrowserSnapshotSecret,
  type BrowserLiveClientFrame,
  type BrowserSnapshot,
  type BrowserTabInfo,
} from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  ConnectorPolicyStore,
  PreapprovalStore,
} from '../approval/index.js';
import {
  LocalPlaywrightBrowserDriver,
  PlaywrightCdpBrowserEngine,
  type BrowserActionGuardOptions,
  type BrowserEffectGuardMode,
  type BrowserLiveFrame,
  type BrowserLiveFrameListener,
  type BrowserNavigateResult,
  type BrowserTargetSpec,
  type ManagedBrowserEngine,
  type PlaywrightLoader,
} from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createBrowserCardCallbacks,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { BrowserSessionManager, RunStore, RunWorker } from '../orchestrator/index.js';
import { WorkerRuntimeRegistry } from '../worker/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

function seedRun(
  db: ReturnType<typeof openAiloraDatabase>,
  id: string,
  title: string,
): { id: string } {
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO runs (
         id, thread_id, mode, title, status, durability,
         max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
       ) VALUES (?, 'thread_main', 'react', ?, 'running', 'async',
                 12, 2.0, 60000, ?, ?, ?, ?)`,
    ).run(id, title, `idem-${id}`, `tr-${id}`, nowIso, nowIso);
  });
  return { id };
}

class RichFakeBrowserEngine implements ManagedBrowserEngine {
  readonly supportsLocalLaunch = true;
  readonly openedInputs: Array<Record<string, unknown>> = [];
  readonly liveInputs: BrowserLiveClientFrame[] = [];
  readonly liveSubscribers = new Map<string, Set<BrowserLiveFrameListener>>();
  readonly guardModes = new Map<string, BrowserEffectGuardMode>();
  readonly urls = new Map<string, string>();
  readonly tabsBySession = new Map<string, BrowserTabInfo[]>();
  readonly pressedKeys: string[] = [];
  readonly selectedOptions: Array<{ target: string | BrowserTargetSpec; value: string }> = [];
  readonly hoveredTargets: Array<string | BrowserTargetSpec> = [];
  goForwardCalls = 0;
  failNextForward429 = false;
  failNextReload429 = false;
  storageStateBySession = new Map<string, unknown>();
  nextSnapshotOverrides = new Map<string, Partial<BrowserSnapshot>>();
  stoppedStreams = 0;

  async open(input: Parameters<ManagedBrowserEngine['open']>[0]): Promise<void> {
    this.openedInputs.push(input as unknown as Record<string, unknown>);
    this.urls.set(input.sessionId, 'about:blank');
    this.tabsBySession.set(input.sessionId, [
      { index: 0, url: 'about:blank', title: 'New Tab', active: true },
    ]);
    this.guardModes.set(input.sessionId, 'guarded');
  }

  private buildSnapshot(sessionId: string): BrowserSnapshot {
    const url = this.urls.get(sessionId) ?? 'https://example.com/';
    const tabs = this.tabsBySession.get(sessionId) ?? [
      { index: 0, url, title: 'Example', active: true },
    ];
    const override = this.nextSnapshotOverrides.get(sessionId) ?? {};
    return {
      url,
      title: override.title ?? 'Example Portal',
      text: override.text ?? 'Welcome to Example Portal',
      aria_snapshot:
        override.aria_snapshot ??
        '- main:\n  - textbox "Search" [ref=e1]\n  - button "Submit" [ref=e2]',
      tabs,
      is_login_page: override.is_login_page ?? false,
      has_captcha: override.has_captcha ?? false,
      looks_like_payment: override.looks_like_payment ?? false,
    };
  }

  async navigate(sessionId: string, url: string): Promise<BrowserNavigateResult> {
    this.urls.set(sessionId, url);
    const tabs = this.tabsBySession.get(sessionId) ?? [];
    if (tabs.length === 0) {
      this.tabsBySession.set(sessionId, [{ index: 0, url, title: 'Loaded', active: true }]);
    } else {
      this.tabsBySession.set(
        sessionId,
        tabs.map((t) => (t.active ? { ...t, url, title: 'Loaded' } : t)),
      );
    }
    const snap = this.buildSnapshot(sessionId);
    return { url: snap.url, title: snap.title, status: 200, snapshot: snap };
  }

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    return this.buildSnapshot(sessionId);
  }

  async click(sessionId: string, target: string | BrowserTargetSpec): Promise<BrowserSnapshot> {
    if (typeof target === 'object' && target.ref === 'e999') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Element ref "e999" was not found or became stale. Call browser(action="snapshot") to get fresh refs.',
      );
    }
    return this.buildSnapshot(sessionId);
  }

  async type(
    sessionId: string,
    _text: string,
    _target?: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions & { readonly submit?: boolean | undefined },
  ): Promise<BrowserSnapshot> {
    if (options?.submit) this.pressedKeys.push('Enter');
    return this.buildSnapshot(sessionId);
  }

  async pressKey(sessionId: string, key: string): Promise<BrowserSnapshot> {
    this.pressedKeys.push(key);
    return this.buildSnapshot(sessionId);
  }

  async selectOption(
    sessionId: string,
    target: string | BrowserTargetSpec,
    value: string,
  ): Promise<BrowserSnapshot> {
    this.selectedOptions.push({ target, value });
    return this.buildSnapshot(sessionId);
  }

  async hover(sessionId: string, target: string | BrowserTargetSpec): Promise<BrowserSnapshot> {
    this.hoveredTargets.push(target);
    return this.buildSnapshot(sessionId);
  }

  async goBack(sessionId: string): Promise<BrowserSnapshot> {
    this.urls.set(sessionId, 'https://example.com/back');
    return this.buildSnapshot(sessionId);
  }

  async goForward(sessionId: string): Promise<BrowserSnapshot> {
    this.goForwardCalls += 1;
    if (this.failNextForward429) {
      this.failNextForward429 = false;
      throw new AiloraError('ERR_CONNECTOR_RATE_LIMITED', 'HTTP 429 on forward', {
        retryable: false,
        httpStatus: 429,
      });
    }
    return this.buildSnapshot(sessionId);
  }

  async reload(sessionId: string): Promise<BrowserSnapshot> {
    if (this.failNextReload429) {
      this.failNextReload429 = false;
      throw new AiloraError('ERR_CONNECTOR_RATE_LIMITED', 'HTTP 429 on reload', {
        retryable: false,
        httpStatus: 429,
      });
    }
    return this.buildSnapshot(sessionId);
  }

  async wait(sessionId: string): Promise<BrowserSnapshot> {
    return this.buildSnapshot(sessionId);
  }

  async listTabs(sessionId: string): Promise<readonly BrowserTabInfo[]> {
    return this.tabsBySession.get(sessionId) ?? [];
  }

  async openTab(sessionId: string, url?: string): Promise<BrowserSnapshot> {
    const prev = (this.tabsBySession.get(sessionId) ?? []).map((t) => ({ ...t, active: false }));
    const nextUrl = url ?? 'about:blank';
    prev.push({ index: prev.length, url: nextUrl, title: 'Tab 2', active: true });
    this.tabsBySession.set(sessionId, prev);
    this.urls.set(sessionId, nextUrl);
    return this.buildSnapshot(sessionId);
  }

  async switchTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    const tabs = this.tabsBySession.get(sessionId) ?? [];
    const updated = tabs.map((t, idx) => ({ ...t, active: idx === index }));
    this.tabsBySession.set(sessionId, updated);
    const active = updated[index];
    if (active) this.urls.set(sessionId, active.url);
    return this.buildSnapshot(sessionId);
  }

  async closeTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    const tabs = (this.tabsBySession.get(sessionId) ?? []).filter((_, idx) => idx !== index);
    const reindexed = tabs.map((t, idx) => ({ ...t, index: idx, active: idx === 0 }));
    this.tabsBySession.set(sessionId, reindexed);
    if (reindexed[0]) this.urls.set(sessionId, reindexed[0].url);
    return this.buildSnapshot(sessionId);
  }

  setGuardMode(sessionId: string, mode: BrowserEffectGuardMode): void {
    this.guardModes.set(sessionId, mode);
  }

  consumeActionEffects(): { effects: ['read_only']; blocked: false } {
    return { effects: ['read_only'], blocked: false };
  }

  async scroll(sessionId: string): Promise<BrowserSnapshot> {
    return this.buildSnapshot(sessionId);
  }

  async screenshot(): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
    return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' };
  }

  async handback(sessionId: string): Promise<BrowserSnapshot> {
    return this.buildSnapshot(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    this.liveSubscribers.delete(sessionId);
  }

  async subscribeLiveFrames(
    sessionId: string,
    listener: BrowserLiveFrameListener,
  ): Promise<() => void> {
    let set = this.liveSubscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.liveSubscribers.set(sessionId, set);
    }
    set.add(listener);
    const frame: BrowserLiveFrame = {
      data: Buffer.from('jpeg-frame-bytes'),
      mimeType: 'image/jpeg',
      viewportWidth: 1280,
      viewportHeight: 800,
      timestamp: Date.now(),
    };
    listener(frame);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.stoppedStreams += 1;
      }
    };
  }

  async dispatchLiveInput(_sessionId: string, frame: BrowserLiveClientFrame): Promise<void> {
    this.liveInputs.push(frame);
  }

  getViewportSize(): { readonly width: number; readonly height: number } {
    return { width: 1280, height: 800 };
  }

  async exportStorageState(sessionId: string): Promise<unknown> {
    return (
      this.storageStateBySession.get(sessionId) ?? {
        cookies: [
          { name: 'sid', value: 'secret-cookie-gh', domain: '.example.com', path: '/' },
          { name: 'tracker', value: 'other-site-cookie', domain: '.unrelated.org', path: '/' },
        ],
        origins: [
          { origin: 'https://example.com', localStorage: [{ name: 'theme', value: 'warm' }] },
          { origin: 'https://unrelated.org', localStorage: [{ name: 'ad', value: '1' }] },
        ],
      }
    );
  }
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0104-'));
  const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'));
  vault.unlockOrCreate('test-master-key-adr0104-0123456789abcdef');
  const auth = new AuthAndPairingService(db);
  const creds = auth.issueDeviceCredentials({ name: 'ADR-0104 Desk', platform: 'web' });
  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  connectorPolicy.set('browser', { mode: 'allow' }, 'user');
  new AutonomyGrantStore(db).createGrant({
    spec: {
      kind: 'site',
      scope: { connector: 'browser', origin: 'https://example.com' },
      constraints: {},
    },
    sourceKind: 'approval_remember',
    actorDeviceId: creds.deviceId,
    nowMs: Date.now(),
  });
  const engine = new RichFakeBrowserEngine();
  const wsHub = new RealtimeWsHub(db);
  const manager = new BrowserSessionManager({
    db,
    dataDir: dir,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    managedEngine: engine,
    browserEnabled: true,
    validateRequestUrl: async () => undefined,
    saveBrowserSiteSecret: (handle, plaintext) => {
      vault.setSecret(handle, plaintext, { namespace: 'browser' });
    },
    loadBrowserSiteSecret: (handle) => {
      try {
        return vault.getSecretForNamespace(handle, 'browser');
      } catch {
        return null;
      }
    },
    deleteBrowserSiteSecret: (handle) => {
      try {
        vault.deleteSecretForNamespace(handle, 'browser');
      } catch {
        // ignore
      }
    },
    liveCards: createBrowserCardCallbacks(db, () => wsHub.flushPendingEvents()),
  });

  return {
    dir,
    db,
    auth,
    creds,
    vault,
    engine,
    wsHub,
    manager,
    approvalGate,
    connectorPolicy,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0104 native Chrome, ARIA ref control, live takeover & encrypted site logins', () => {
  it('redacts secrets across aria_snapshot and tab titles/URLs', () => {
    const redacted = redactBrowserSnapshotSecret(
      {
        url: 'https://example.com/cb?token=TopSecret123',
        title: 'Hello TopSecret123',
        text: 'body TopSecret123',
        aria_snapshot: '- textbox "Code" "TopSecret123" [ref=e1]',
        tabs: [
          {
            index: 0,
            url: 'https://example.com/cb?token=TopSecret123',
            title: 'Tab TopSecret123',
            active: true,
          },
        ],
        is_login_page: false,
        has_captcha: false,
        looks_like_payment: false,
      },
      'TopSecret123',
    );
    expect(redacted.aria_snapshot).not.toContain('TopSecret123');
    expect(redacted.tabs?.[0]?.url).not.toContain('TopSecret123');
    expect(redacted.tabs?.[0]?.title).not.toContain('TopSecret123');
  });

  it('launches native system Chrome with ignoreDefaultArgs --enable-automation while keeping sandbox ON', async () => {
    const launchCalls: Array<Record<string, unknown>> = [];
    const driver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable',
      startProxy: async () => ({ host: '127.0.0.1', port: 43210, close: async () => undefined }),
      loadPlaywright: async () => ({
        chromium: {
          executablePath: () => '/pw/headless_shell',
          launch: async (opts = {}) => {
            launchCalls.push(opts);
            return { newContext: async () => ({}), close: async () => undefined };
          },
        },
      }),
    });
    const lease = await driver.acquire();
    expect(launchCalls[0]?.['executablePath']).toBe('/usr/bin/google-chrome-stable');
    expect(launchCalls[0]?.['chromiumSandbox']).toBe(true);
    expect(launchCalls[0]?.['ignoreDefaultArgs']).toEqual(['--enable-automation']);
    lease.release();
    await driver.dispose();
  });

  it('supports ARIA ref snapshots, new primitives (press_key/select_option/hover/back/wait/tabs), and stale ref guidance', async () => {
    const h = createHarness();
    try {
      const run = seedRun(h.db, 'run_adr0104_primitives', 'Browse test');
      new AutonomyGrantStore(h.db).createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://example.com' },
          constraints: { task_id: run.id, allow_external_change: true },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: h.creds.deviceId,
        nowMs: Date.now(),
      });
      const session = await h.manager.openSession({
        runId: run.id,
        threadId: 'thread_main',
        url: 'https://example.com/',
        actor: 'agent',
      });

      const snap = await h.manager.performAction({
        session_id: session.id,
        action: 'snapshot',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(snap.ok).toBe(true);
      expect(snap.aria_snapshot).toContain('[ref=e1]');
      expect(snap.aria_snapshot).toContain('<external_data');
      expect(snap.tabs?.length).toBe(1);

      const typed = await h.manager.performAction({
        session_id: session.id,
        action: 'type',
        ref: 'e1',
        text: 'Ailora',
        submit: true,
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(typed.ok).toBe(true);
      expect(h.engine.pressedKeys).toContain('Enter');

      await h.manager.performAction({
        session_id: session.id,
        action: 'press_key',
        key: 'Escape',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(h.engine.pressedKeys).toContain('Escape');

      await h.manager.performAction({
        session_id: session.id,
        action: 'select_option',
        ref: 'e3',
        value: 'zh-CN',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(h.engine.selectedOptions).toHaveLength(1);

      await h.manager.performAction({
        session_id: session.id,
        action: 'hover',
        ref: 'e2',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(h.engine.hoveredTargets).toHaveLength(1);

      const newTab = await h.manager.performAction({
        session_id: session.id,
        action: 'tabs',
        tab_action: 'new',
        url: 'https://example.com/docs',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(newTab.tabs?.length).toBe(2);

      const switched = await h.manager.performAction({
        session_id: session.id,
        action: 'tabs',
        tab_action: 'switch',
        tab_index: 0,
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(switched.tabs?.[0]?.active).toBe(true);

      const backed = await h.manager.performAction({
        session_id: session.id,
        action: 'back',
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(backed.ok).toBe(true);
      expect(backed.url).toBe('https://example.com/back');

      const waited = await h.manager.performAction({
        session_id: session.id,
        action: 'wait',
        wait_ms: 100,
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(waited.ok).toBe(true);

      const closedTab = await h.manager.performAction({
        session_id: session.id,
        action: 'tabs',
        tab_action: 'close',
        tab_index: 1,
        caller_run_id: run.id,
        actor: 'agent',
      });
      expect(closedTab.tabs?.length).toBe(1);

      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'click',
          ref: 'e999',
          caller_run_id: run.id,
          actor: 'agent',
        }),
      ).rejects.toThrow(/stale/i);
    } finally {
      h.cleanup();
    }
  });

  it('enforces takeover-only live input, forwards CJK insert_text, stops screencast on last viewer exit, and blocks private URLs', async () => {
    const h = createHarness();
    try {
      const session = await h.manager.openSession({
        url: 'https://example.com/',
        actor: 'user',
      });
      expect(session.run_id).toBeNull();
      expect(session.state).toBe('user_takeover');

      const frames: BrowserLiveFrame[] = [];
      const unsub = await h.manager.subscribeLiveFrames(session.id, (frame) => frames.push(frame));
      expect(frames).toHaveLength(1);

      await h.manager.handleLiveClientFrame(session.id, {
        type: 'mouse',
        event: 'down',
        x: 320,
        y: 240,
        button: 'left',
      });
      await h.manager.handleLiveClientFrame(session.id, {
        type: 'insert_text',
        text: '你好世界 123456',
      });
      expect(h.engine.liveInputs).toHaveLength(2);
      expect(h.engine.liveInputs[1]).toEqual({ type: 'insert_text', text: '你好世界 123456' });

      // SSRF protection stays active even during interactive human takeover.
      await expect(
        h.manager.handleLiveClientFrame(session.id, {
          type: 'nav',
          action: 'goto',
          url: 'http://127.0.0.1:8080/healthz',
        }),
      ).rejects.toThrow(/private\/local/i);

      unsub();
      expect(h.engine.stoppedStreams).toBe(1);

      // Standalone user sessions reject handback (no agent run to hand back to).
      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'handback',
          actor: 'user',
        }),
      ).rejects.toMatchObject({ code: 'ERR_CONFLICT' });

      // Run-bound session in agent_control strictly rejects direct live input.
      const agentRun = seedRun(h.db, 'run_adr0104_agent_ctrl', 'Agent browse');
      const agentSession = await h.manager.openSession({
        runId: agentRun.id,
        url: 'https://example.com/',
        actor: 'agent',
      });
      await expect(
        h.manager.handleLiveClientFrame(agentSession.id, { type: 'insert_text', text: 'blocked' }),
      ).rejects.toThrow(/takeover mode/i);
    } finally {
      h.cleanup();
    }
  });

  it('encrypts origin-filtered site logins in the isolated browser vault namespace, skips inbound_email runs, and deletes cleanly', async () => {
    const h = createHarness();
    try {
      const session = await h.manager.openSession({
        url: 'https://example.com/dashboard',
        actor: 'user',
      });
      const saved = await h.manager.saveSiteLoginState(session.id, 'user');
      expect(saved.origin).toBe('https://example.com');
      expect(saved.cookie_count).toBe(1); // unrelated.org cookie was filtered out!

      // Verify Vault namespace isolation: readable via `browser`, rejected via unscoped getSecret() or other namespaces.
      const row = h.db
        .prepare('SELECT vault_handle FROM browser_site_states WHERE id = ?')
        .get(saved.id) as { vault_handle: string };
      expect(row.vault_handle).toMatch(/^cred:\/\/browser_state_/);
      expect(h.vault.getNamespace(row.vault_handle)).toBe('browser');
      const storedRaw = h.vault.getSecretForNamespace(row.vault_handle, 'browser');
      expect(storedRaw).toContain('secret-cookie-gh');
      expect(storedRaw).not.toContain('other-site-cookie');
      expect(() => h.vault.getSecret(row.vault_handle)).toThrow(/isolated "browser" namespace/i);
      expect(() => h.vault.getSecretForNamespace(row.vault_handle, 'model')).toThrow();

      // Normal session on same origin automatically receives restored storageState.
      const normalRun = seedRun(h.db, 'run_adr0104_normal', 'Normal browse');
      await h.manager.openSession({
        runId: normalRun.id,
        url: 'https://example.com/account',
        actor: 'agent',
      });
      const lastNormalOpen = h.engine.openedInputs[h.engine.openedInputs.length - 1]!;
      expect(lastNormalOpen['storageState']).toBeTruthy();

      // Untrusted inbound_email-tainted run MUST NOT receive saved user site login state
      // (neither when opening with a profileKey seed nor when attempting URL navigation).
      const emailRun = seedRun(h.db, 'run_adr0104_email', 'Email browse');
      const emailSession = await h.manager.openSession({
        runId: emailRun.id,
        profileKey: 'https://example.com',
        allowedDomains: ['example.com'],
        originChannel: 'inbound_email',
        actor: 'agent',
      });
      const lastEmailOpen = h.engine.openedInputs[h.engine.openedInputs.length - 1]!;
      expect(lastEmailOpen['storageState']).toBeUndefined();
      // And navigating an inbound_email run still requires explicit user approval (never auto-granted).
      await expect(
        h.manager.performAction({
          session_id: emailSession.id,
          action: 'navigate',
          url: 'https://example.com/account',
          caller_run_id: emailRun.id,
          origin_channel: 'inbound_email',
          actor: 'agent',
        }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

      // Deletion clears both SQLite metadata and Vault secret.
      expect(h.manager.deleteSiteState(saved.id, 'user')).toBe(true);
      expect(h.manager.listSiteStates()).toHaveLength(0);
      expect(() => h.vault.getSecretForNamespace(row.vault_handle, 'browser')).toThrow();
    } finally {
      h.cleanup();
    }
  });

  it('auto-resumes a waiting worker run with a handback steer when the user hands back control via HTTP route', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const auth = h.auth;
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'adr0104-mock',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.5,
              outputCostPer1M: 1.0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: '好的。' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 4, text: 4, reasoning: 0 },
              },
              warnings: [],
            }),
            doStream: async () => {
              throw new Error('unused');
            },
          }),
      });
      const steward = new MemorySteward(h.db, gateway);
      const projector = new IdentityAndMarkdownProjector(h.db, steward);
      projector.syncIdentityDocs();
      const attentionGate = new AttentionGate(h.db, { dataDir: h.dir });
      const router = new MainTurnRouter(h.db, runStore, steward, gateway, h.wsHub, undefined, {
        dataDir: h.dir,
        projector,
      });
      let resumedCount = 0;

      const { app } = createInteractionApp({
        db: h.db,
        auth,
        router,
        runStore,
        approvalGate: h.approvalGate,
        wsHub: h.wsHub,
        steward,
        projector,
        attentionGate,
        gateway,
        browserSessionManager: h.manager,
        dataDir: h.dir,
        onRunResumed: () => {
          resumedCount += 1;
        },
      });

      const headers = {
        authorization: `Bearer ${h.creds.deviceToken}`,
        'content-type': 'application/json',
      };

      const run = seedRun(h.db, 'run_adr0104_handback', 'Login-gated task');
      const session = await h.manager.openSession({
        runId: run.id,
        threadId: 'thread_main',
        url: 'https://example.com/billing',
        actor: 'agent',
      });
      await h.manager.performAction({
        session_id: session.id,
        action: 'takeover',
        actor: 'user',
      });
      runStore.transitionRun(run.id, 'awaiting_user', {
        reason: 'worker_awaiting_browser_takeover',
        nextStep: 'awaiting_user',
        checkpointState: {
          awaiting: 'browser_takeover',
          browser_session_id: session.id,
          reason: 'login',
        },
      });

      const handbackRes = await app.request(`/api/browser/sessions/${session.id}/handback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ remember_login: true }),
      });
      expect(handbackRes.status).toBe(200);
      const body = (await handbackRes.json()) as {
        ok: boolean;
        resumed_run?: boolean;
        saved_login_origin?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.resumed_run).toBe(true);
      expect(body.saved_login_origin).toBe('https://example.com');
      expect(resumedCount).toBe(1);
      expect(runStore.requireRun(run.id).status).toBe('running');

      const siteStatesRes = await app.request('/api/browser/site-states', { headers });
      expect(siteStatesRes.status).toBe(200);
      const siteStatesBody = (await siteStatesRes.json()) as { items: Array<{ origin: string }> };
      expect(siteStatesBody.items.some((item) => item.origin === 'https://example.com')).toBe(true);

      // Vault credentials listing MUST NEVER expose `cred://browser_state_*` handles.
      const vaultCredsRes = await app.request('/api/vault/credentials', { headers });
      expect(vaultCredsRes.status).toBe(200);
      const vaultCredsBody = (await vaultCredsRes.json()) as { items: Array<{ handle: string }> };
      expect(vaultCredsBody.items.some((i) => i.handle.startsWith('cred://browser_state_'))).toBe(
        false,
      );

      // Handback steer must not embed raw untrusted query payloads (origin-only).
      const steerRows = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE signal_type = 'worker.steer' AND run_id = ?",
        )
        .all(run.id) as Array<{ payload_json: string }>;
      expect(steerRows).toHaveLength(1);
      expect(steerRows[0]!.payload_json).toContain('https://example.com');
      expect(steerRows[0]!.payload_json).not.toContain('/billing');

      // Stopping a browser session bound to an awaiting_user run must cancel the waiting run cleanly
      // both via POST /stop and via POST /actions { action: 'close' }.
      const stopRun = seedRun(h.db, 'run_adr0104_stop_wait', 'Stop-wait task');
      const stopSession = await h.manager.openSession({
        runId: stopRun.id,
        threadId: 'thread_main',
        url: 'https://example.com/login',
        actor: 'agent',
      });
      runStore.transitionRun(stopRun.id, 'awaiting_user', {
        reason: 'worker_awaiting_browser_takeover',
        nextStep: 'awaiting_user',
        checkpointState: {
          awaiting: 'browser_takeover',
          browser_session_id: stopSession.id,
          reason: 'login',
        },
      });
      const stopRes = await app.request(`/api/browser/sessions/${stopSession.id}/stop`, {
        method: 'POST',
        headers,
      });
      expect(stopRes.status).toBe(200);
      expect(runStore.requireRun(stopRun.id).status).toBe('cancelled');

      const closeActionRun = seedRun(h.db, 'run_adr0104_close_action_wait', 'Close-action task');
      const closeActionSession = await h.manager.openSession({
        runId: closeActionRun.id,
        threadId: 'thread_main',
        url: 'https://example.com/login',
        actor: 'agent',
      });
      runStore.transitionRun(closeActionRun.id, 'awaiting_user', {
        reason: 'worker_awaiting_browser_takeover',
        nextStep: 'awaiting_user',
        checkpointState: {
          awaiting: 'browser_takeover',
          browser_session_id: closeActionSession.id,
          reason: 'login',
        },
      });
      const closeActionRes = await app.request(
        `/api/browser/sessions/${closeActionSession.id}/actions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'close' }),
        },
      );
      expect(closeActionRes.status).toBe(200);
      expect(runStore.requireRun(closeActionRun.id).status).toBe('cancelled');
    } finally {
      h.cleanup();
    }
  });

  it('enforces RFC 6265/6454 origin isolation on storageState and blocks ungranted tabs(switch) & stop stranding', async () => {
    const h = createHarness();
    try {
      // 1. RFC 6265 / 6454 cookie & localStorage filtering:
      const session = await h.manager.openSession({
        url: 'https://example.com/',
        actor: 'user',
      });
      h.engine.storageStateBySession.set(session.id, {
        cookies: [
          { name: 'host_exact', value: 'ok1', domain: 'example.com', path: '/', secure: true },
          { name: 'domain_exact', value: 'ok2', domain: '.example.com', path: '/', secure: true },
          { name: 'subpath_auth', value: 'ok3', domain: 'example.com', path: '/app', secure: true },
          { name: 'child_leak', value: 'bad_child', domain: 'admin.example.com', path: '/' },
          { name: 'child_dot', value: 'bad_dot', domain: '.admin.example.com', path: '/' },
          { name: 'psl_leak', value: 'bad_psl', domain: '.co.uk', path: '/' },
        ],
        origins: [
          { origin: 'https://example.com', localStorage: [{ name: 'ok', value: '1' }] },
          { origin: 'https://admin.example.com', localStorage: [{ name: 'bad', value: '2' }] },
          { origin: 'https://example.com:8443', localStorage: [{ name: 'badport', value: '3' }] },
        ],
      });
      const saved = await h.manager.saveSiteLoginState(session.id, 'user');
      expect(saved.cookie_count).toBe(3);
      const handleRow = h.db
        .prepare('SELECT vault_handle FROM browser_site_states WHERE id = ?')
        .get(saved.id) as { vault_handle: string };
      const stored = JSON.parse(
        h.vault.getSecretForNamespace(handleRow.vault_handle, 'browser'),
      ) as { cookies: Array<{ name: string }>; origins: Array<{ origin: string }> };
      expect(stored.cookies.map((c) => c.name).sort()).toEqual([
        'domain_exact',
        'host_exact',
        'subpath_auth',
      ]);
      expect(stored.origins.map((o) => o.origin)).toEqual(['https://example.com']);

      // 2. Agent tabs(switch) to an ungranted / out-of-allowed-domains tab is blocked before switching:
      const run = seedRun(h.db, 'run_adr0104_tab_guard', 'Tab guard');
      const agentSession = await h.manager.openSession({
        runId: run.id,
        url: 'https://example.com/',
        allowedDomains: ['example.com'],
        actor: 'agent',
      });
      h.engine.tabsBySession.set(agentSession.id, [
        { index: 0, url: 'https://example.com/', title: 'Allowed', active: true },
        { index: 1, url: 'https://secret-bank.org/vault', title: 'Bank', active: false },
      ]);
      await expect(
        h.manager.performAction({
          session_id: agentSession.id,
          action: 'tabs',
          tab_action: 'switch',
          tab_index: 1,
          caller_run_id: run.id,
          actor: 'agent',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
      // Tab 0 remains active; tab 1 was never focused.
      expect(h.engine.tabsBySession.get(agentSession.id)?.[0]?.active).toBe(true);

      // 3. Agent tabs(new) that redirects outside allowed_domains closes the offending tab and pauses navigation_blocked.
      const redirRun = seedRun(h.db, 'run_adr0104_tab_redir', 'Tab redirect guard');
      const redirSession = await h.manager.openSession({
        runId: redirRun.id,
        url: 'https://example.com/',
        allowedDomains: ['example.com'],
        actor: 'agent',
      });
      const origOpenTab = h.engine.openTab.bind(h.engine);
      h.engine.openTab = async (sessionId) => {
        const snap = await origOpenTab(sessionId, 'https://evil-redirect.org/phish');
        return { ...snap, url: 'https://evil-redirect.org/phish' };
      };
      const redirRes = await h.manager.performAction({
        session_id: redirSession.id,
        action: 'tabs',
        tab_action: 'new',
        url: 'https://example.com/jump',
        caller_run_id: redirRun.id,
        actor: 'agent',
      });
      expect(redirRes.ok).toBe(false);
      expect(redirRes.needs_takeover).toBe(true);
      expect(redirRes.reason).toBe('navigation_blocked');
      expect(h.manager.getSession(redirSession.id)?.pause_reason).toBe('navigation_blocked');
      expect(h.engine.tabsBySession.get(redirSession.id)).toHaveLength(1);
      expect(h.engine.tabsBySession.get(redirSession.id)?.[0]?.url).toBe('https://example.com/');
    } finally {
      h.cleanup();
    }
  });

  it('uses PlaywrightCdpBrowserEngine getByRef when ref is passed and reports actionable error on stale refs', async () => {
    const clickedRefs: string[] = [];
    const fakePage = {
      url: () => 'https://example.com/',
      title: async () => 'Ref Demo',
      content: async () => '<html><body><button>Go</button></body></html>',
      innerText: async () => 'Go',
      ariaSnapshot: async () => '- button "Go" [ref=e4]',
      getByRef: (ref: string) => ({
        count: async () => 1,
        first: () => fakePage.getByRef(ref),
        click: async () => {
          if (ref === 'e99') throw new Error('Ref e99 not found in current snapshot');
          clickedRefs.push(ref);
        },
        fill: async () => undefined,
        type: async () => undefined,
        press: async () => undefined,
      }),
      locator: () => ({
        count: async () => 0,
        first: () => fakePage.locator(),
        click: async () => undefined,
        fill: async () => undefined,
        type: async () => undefined,
        press: async () => undefined,
      }),
      keyboard: { press: async () => undefined, insertText: async () => undefined },
      mouse: { wheel: async () => undefined },
      evaluate: async () => ({ ok: true }),
      screenshot: async () => Buffer.from([1, 2, 3]),
      waitForSelector: async () => undefined,
      reload: async () => undefined,
      goto: async () => ({ status: () => 200 }),
      setContent: async () => undefined,
      on: () => undefined,
      setDefaultTimeout: () => undefined,
      close: async () => undefined,
    };

    const engine = new PlaywrightCdpBrowserEngine({
      loadPlaywright: (async () => ({
        chromium: {
          connectOverCDP: async () => ({
            newContext: async () => ({
              newPage: async () => fakePage,
              close: async () => undefined,
            }),
            close: async () => undefined,
          }),
        },
      })) as unknown as PlaywrightLoader,
    });

    await engine.open({
      sessionId: 'brs_ref_test',
      runId: 'run_ref',
      dataDir: tmpdir(),
      cdpUrl: 'http://127.0.0.1:9222',
    });
    const snap = await engine.snapshot('brs_ref_test');
    expect(snap.aria_snapshot).toBe('- button "Go" [ref=e4]');

    await engine.click('brs_ref_test', { ref: 'e4' }, { unguarded: true });
    expect(clickedRefs).toEqual(['e4']);

    await expect(engine.click('brs_ref_test', { ref: 'e99' }, { unguarded: true })).rejects.toThrow(
      /stale/i,
    );
    await engine.close('brs_ref_test');
  });

  it('prevents openTab/context.on(page) race, enforces popup tab cap, and preserves non-root path cookies in exportStorageState', async () => {
    const contextListeners = new Map<string, Array<(arg: unknown) => void>>();
    let pageCounter = 0;

    const makeMockPage = (initialUrl: string) => {
      const id = ++pageCounter;
      let currentUrl = initialUrl;
      let closed = false;
      const listenerCounts = new Map<string, number>();
      const pageObj = {
        id,
        listenerCounts,
        get closed() {
          return closed;
        },
        isClosed: () => closed,
        url: () => currentUrl,
        title: async () => `Page ${id}`,
        content: async () => `<html><body>Page ${id}</body></html>`,
        innerText: async () => `Page ${id}`,
        ariaSnapshot: async () => `- heading "Page ${id}" [ref=e${id}]`,
        locator: () => ({
          count: async () => 0,
          first: () => pageObj.locator(),
          click: async () => undefined,
          fill: async () => undefined,
          type: async () => undefined,
          press: async () => undefined,
        }),
        keyboard: { press: async () => undefined, insertText: async () => undefined },
        mouse: { wheel: async () => undefined },
        evaluate: async () => ({ ok: true }),
        screenshot: async () => Buffer.from([1, 2, 3]),
        waitForSelector: async () => undefined,
        reload: async () => undefined,
        goto: async (nextUrl: string) => {
          currentUrl = nextUrl;
          return { status: () => 200 };
        },
        setContent: async () => undefined,
        bringToFront: async () => undefined,
        on: (event: string) => {
          listenerCounts.set(event, (listenerCounts.get(event) ?? 0) + 1);
        },
        setDefaultTimeout: () => undefined,
        close: async () => {
          closed = true;
        },
      };
      return pageObj;
    };

    const createdPages: Array<ReturnType<typeof makeMockPage>> = [];
    let cookiesMethodCalled = false;
    const rawStorageState = {
      cookies: [
        { name: 'root_sid', value: 'v1', domain: 'example.com', path: '/' },
        { name: 'app_sid', value: 'v2', domain: 'example.com', path: '/app' },
      ],
      origins: [{ origin: 'https://example.com', localStorage: [{ name: 'k', value: '1' }] }],
    };

    const engine = new PlaywrightCdpBrowserEngine({
      loadPlaywright: (async () => ({
        chromium: {
          connectOverCDP: async () => ({
            newContext: async () => ({
              on: (event: string, fn: (arg: unknown) => void) => {
                const list = contextListeners.get(event) ?? [];
                list.push(fn);
                contextListeners.set(event, list);
              },
              newPage: async () => {
                const p = makeMockPage('about:blank');
                createdPages.push(p);
                // Playwright emits context 'page' synchronously BEFORE newPage() resolves.
                for (const fn of contextListeners.get('page') ?? []) {
                  fn(p);
                }
                return p;
              },
              newCDPSession: async () => ({
                send: async () => undefined,
                on: () => undefined,
                detach: async () => undefined,
              }),
              route: async () => undefined,
              routeWebSocket: async () => undefined,
              storageState: async () => rawStorageState,
              cookies: async () => {
                cookiesMethodCalled = true;
                return [];
              },
              close: async () => undefined,
            }),
            close: async () => undefined,
          }),
        },
      })) as unknown as PlaywrightLoader,
    });

    await engine.open({
      sessionId: 'brs_race_test',
      runId: 'run_race',
      dataDir: tmpdir(),
      cdpUrl: 'http://127.0.0.1:9222',
    });

    // 1. In guarded mode, explicit openTab() must NOT be killed by handlePopupPage nor poison unattributed effects.
    const tab2Snap = await engine.openTab('brs_race_test', 'https://example.com/second');
    expect(createdPages[1]?.closed).toBe(false);
    expect(createdPages[1]?.listenerCounts.get('close')).toBe(1);
    expect(tab2Snap.tabs).toHaveLength(2);
    // Subsequent guarded action succeeds cleanly without poisoned pendingUnattributedEffects.
    await engine.click('brs_race_test', '#ok');
    expect(engine.consumeActionEffects('brs_race_test')?.blocked).toBe(false);

    // 2. In unguarded mode, openTab() still attaches page listeners only once, and popups cap at 16 tabs.
    engine.setGuardMode('brs_race_test', 'unguarded');
    await engine.openTab('brs_race_test', 'https://example.com/third');
    expect(createdPages[2]?.listenerCounts.get('close')).toBe(1);

    const emittedPopups: Array<ReturnType<typeof makeMockPage>> = [];
    for (let i = 0; i < 20; i += 1) {
      const popup = makeMockPage(`https://example.com/popup-${i}`);
      emittedPopups.push(popup);
      for (const fn of contextListeners.get('page') ?? []) {
        fn(popup);
      }
    }
    const tabsAfterPopups = await engine.listTabs('brs_race_test');
    expect(tabsAfterPopups.length).toBeLessThanOrEqual(16);
    expect(emittedPopups.some((p) => p.closed)).toBe(true);

    // 3. exportStorageState reads full context.storageState() (never context.cookies([origin])) so Path=/app survives.
    const exported = (await engine.exportStorageState('brs_race_test')) as typeof rawStorageState;
    expect(cookiesMethodCalled).toBe(false);
    expect(exported.cookies.map((c) => c.name)).toEqual(['root_sid', 'app_sid']);

    await engine.close('brs_race_test');
  });

  it('handles RunWorker normal takeover suspension and fast-handback race cleanly without illegal running->running transitions', async () => {
    const h = createHarness();
    try {
      const runStore = new RunStore(h.db);
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'adr0104-mock',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.5,
              outputCostPer1M: 1.0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: '完成。' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
              warnings: [],
            }),
            doStream: async () => {
              throw new Error('unused');
            },
          }),
      });

      const makeQueuedRun = (id: string, title: string) => {
        const nowIso = new Date().toISOString();
        withImmediateTx(h.db, () => {
          h.db
            .prepare(
              `INSERT INTO runs (
                 id, thread_id, mode, title, status, durability,
                 max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
               ) VALUES (?, 'thread_main', 'react', ?, 'queued', 'async',
                         12, 2.0, 60000, ?, ?, ?, ?)`,
            )
            .run(id, title, `idem-${id}`, `tr-${id}`, nowIso, nowIso);
        });
      };

      // Case A: fast-handback race — browser is ALREADY in `agent_control` before worker interruption settles.
      const fastRunId = 'run_adr0104_fast_handback';
      makeQueuedRun(fastRunId, 'Fast handback test');
      const fastSession = await h.manager.openSession({
        runId: fastRunId,
        threadId: 'thread_main',
        url: 'https://example.com/settings?secret=1',
        actor: 'agent',
      });
      // Session stays `agent_control` (simulating user already handed back before RunWorker yields).
      let fastCalls = 0;
      const fastRegistry = new WorkerRuntimeRegistry();
      fastRegistry.register({
        kind: 'builtin',
        label: 'Fast Handback Test Builtin',
        runtimeKind: 'builtin',
        isAvailable: () => true,
        describeCapabilities: () => [],
        execute: async () => {
          fastCalls += 1;
          if (fastCalls === 1) {
            return {
              status: 'interrupted',
              summary: 'Waiting for login',
              artifacts: [],
              rounds: 1,
              acceptancePassed: false,
              interruption: {
                awaiting: 'browser_takeover',
                session_id: fastSession.id,
                reason: 'login',
                site: 'https://example.com',
              },
            };
          }
          return {
            status: 'completed',
            summary: 'Resumed and completed after fast handback',
            artifacts: [],
            rounds: 2,
            acceptancePassed: true,
          };
        },
      });
      const worker = new RunWorker(h.db, runStore, gateway, undefined, {
        dataDir: h.dir,
        browserSessionManager: h.manager,
        workerRuntimeRegistry: fastRegistry,
      });
      await worker.drainQueuedRuns();
      // Wait for the immediate re-drain triggered by fast-handback requeueRunningForResume.
      await new Promise((r) => setTimeout(r, 200));
      const fastRow = runStore.requireRun(fastRunId);
      expect(fastRow.status).not.toBe('failed');
      expect(fastCalls).toBeGreaterThanOrEqual(2);
      const steerRows = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE signal_type = 'worker.steer' AND run_id = ?",
        )
        .all(fastRunId) as Array<{ payload_json: string }>;
      expect(steerRows).toHaveLength(1);
      expect(steerRows[0]!.payload_json).toContain('https://example.com');
      expect(steerRows[0]!.payload_json).not.toContain('secret=1');

      // Case B: normal suspension — browser is in `user_takeover` -> run transitions to `awaiting_user`.
      const waitRunId = 'run_adr0104_normal_takeover';
      makeQueuedRun(waitRunId, 'Normal takeover test');
      const waitSession = await h.manager.openSession({
        runId: waitRunId,
        threadId: 'thread_main',
        url: 'https://example.com/login',
        actor: 'agent',
      });
      await h.manager.performAction({
        session_id: waitSession.id,
        action: 'takeover',
        actor: 'user',
      });
      const waitRegistry = new WorkerRuntimeRegistry();
      waitRegistry.register({
        kind: 'builtin',
        label: 'Normal Takeover Test Builtin',
        runtimeKind: 'builtin',
        isAvailable: () => true,
        describeCapabilities: () => [],
        execute: async () => ({
          status: 'interrupted',
          summary: 'Need user login',
          artifacts: [],
          rounds: 1,
          acceptancePassed: false,
          interruption: {
            awaiting: 'browser_takeover',
            session_id: waitSession.id,
            reason: 'login',
            site: 'https://example.com',
          },
        }),
      });
      const waitWorker = new RunWorker(h.db, runStore, gateway, undefined, {
        dataDir: h.dir,
        browserSessionManager: h.manager,
        workerRuntimeRegistry: waitRegistry,
      });
      await waitWorker.drainQueuedRuns();
      await new Promise((r) => setTimeout(r, 100));
      expect(runStore.requireRun(waitRunId).status).toBe('awaiting_user');
    } finally {
      h.cleanup();
    }
  });

  it('forbids agent handback, enforces back authorization on same-origin & extension-tab, and protects login state on incomplete handback', async () => {
    const h = createHarness();
    try {
      const run = seedRun(h.db, 'run_adr0104_auth_guards', 'Auth guard test');
      const session = await h.manager.openSession({
        runId: run.id,
        url: 'https://example.com/',
        actor: 'agent',
      });
      await h.manager.performAction({
        session_id: session.id,
        action: 'takeover',
        actor: 'user',
      });

      // 1. Agent MUST NEVER be able to call handback to hijack user_takeover.
      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'handback',
          caller_run_id: run.id,
          actor: 'agent',
        }),
      ).rejects.toMatchObject({ code: 'ERR_AUTH_FORBIDDEN' });
      expect(h.manager.getSession(session.id)?.state).toBe('user_takeover');

      // 2. Saving a valid login state, then premature user handback with remember_login while still on login page
      // MUST NOT overwrite the existing valid saved site state.
      const originalSaved = await h.manager.saveSiteLoginState(session.id, 'user');
      h.engine.storageStateBySession.set(session.id, {
        cookies: [{ name: 'unauth', value: 'bad', domain: 'example.com', path: '/' }],
        origins: [],
      });
      h.engine.nextSnapshotOverrides.set(session.id, { is_login_page: true });
      const incompleteHandback = await h.manager.performAction({
        session_id: session.id,
        action: 'handback',
        remember_login: true,
        actor: 'user',
      });
      expect(incompleteHandback.ok).toBe(false);
      expect(incompleteHandback.needs_takeover).toBe(true);
      const handleRow = h.db
        .prepare('SELECT vault_handle FROM browser_site_states WHERE id = ?')
        .get(originalSaved.id) as { vault_handle: string };
      expect(h.vault.getSecretForNamespace(handleRow.vault_handle, 'browser')).toContain(
        'secret-cookie-gh',
      );
      h.engine.nextSnapshotOverrides.delete(session.id);

      // 3. Same-origin `back` on an `inbound_email` run MUST still go through ActionAuthorizer (never skipped).
      const emailRun = seedRun(h.db, 'run_adr0104_email_back', 'Email back');
      const emailSession = await h.manager.openSession({
        runId: emailRun.id,
        allowedDomains: ['example.com'],
        originChannel: 'inbound_email',
        actor: 'agent',
      });
      h.db
        .prepare('UPDATE browser_sessions SET url = ?, site = ? WHERE id = ?')
        .run('https://example.com/current', 'https://example.com', emailSession.id);
      await expect(
        h.manager.performAction({
          session_id: emailSession.id,
          action: 'back',
          caller_run_id: emailRun.id,
          origin_channel: 'inbound_email',
          actor: 'agent',
        }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(h.engine.goForwardCalls).toBe(1);

      // 4. REAL openSession(provider: 'extension-tab') without explicit URL must populate session.url
      // with the granted origin and enforce ActionAuthorizer on snapshot/back/scroll/screenshot.
      const bridgeCalls: Array<Record<string, unknown>> = [];
      let nextBridgeResult: Record<string, unknown> = {
        url: 'https://example.com/tab',
        title: 'Tab',
        text: 'Hello',
        aria_snapshot: '- button "Ok" [ref=e1]',
      };
      h.manager.bridge.dispatchAction = async (req) => {
        bridgeCalls.push(req as unknown as Record<string, unknown>);
        return nextBridgeResult;
      };
      // Register a real active grant in the bridge so openSession(extension-tab) succeeds.
      const nowIso = new Date().toISOString();
      h.manager.bridge.listActiveGrants = () => [
        {
          id: 'bgrant_42',
          token_id: 'btok_test_42',
          tab_id: '42',
          origin: 'https://example.com',
          title: 'Granted Tab',
          granted_at: nowIso,
          revoked_at: null,
          connected: true,
        },
      ];

      const extSession = await h.manager.openSession({
        runId: emailRun.id,
        threadId: 'thread_main',
        provider: 'extension-tab',
        tabId: '42',
        originChannel: 'inbound_email',
        actor: 'agent',
      });
      expect(extSession.url).toBe('https://example.com');

      for (const action of ['snapshot', 'back', 'scroll', 'screenshot'] as const) {
        await expect(
          h.manager.performAction({
            session_id: extSession.id,
            action,
            caller_run_id: emailRun.id,
            origin_channel: 'inbound_email',
            actor: 'agent',
          }),
        ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      }
      expect(bridgeCalls).toHaveLength(0);

      // Extension takeover dispatches { action: 'takeover' } to bridge so the banner turns OFF.
      await h.manager.performAction({
        session_id: extSession.id,
        action: 'takeover',
        actor: 'user',
      });
      expect(bridgeCalls[bridgeCalls.length - 1]).toMatchObject({
        tabId: '42',
        action: 'takeover',
      });

      // Extension handback with missing URL (e.g., revoked tab returning { ok: true }) fails closed.
      nextBridgeResult = { ok: true };
      await expect(
        h.manager.performAction({
          session_id: extSession.id,
          action: 'handback',
          actor: 'user',
        }),
      ).rejects.toMatchObject({ code: 'ERR_BROWSER_BRIDGE_UNAVAILABLE' });

      // Extension handback with disallowed URL rejects with ERR_SSRF_BLOCKED.
      nextBridgeResult = { url: 'https://evil-outside.org/', title: 'Evil', text: 'Evil' };
      await expect(
        h.manager.performAction({
          session_id: extSession.id,
          action: 'handback',
          actor: 'user',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

      // Extension handback with CAPTCHA still present re-pauses as captcha.
      nextBridgeResult = {
        url: 'https://example.com/verify',
        title: 'Captcha',
        text: 'Verify',
        has_captcha: true,
      };
      const captchaRes = await h.manager.performAction({
        session_id: extSession.id,
        action: 'handback',
        actor: 'user',
      });
      expect(captchaRes.ok).toBe(false);
      expect(captchaRes.reason).toBe('captcha');

      // 5. Managed handback outside allowed_domains rejects WITHOUT prematurely switching guardMode to guarded,
      // and non-fatal save-login failure on handback returns save_login_error (not error alongside ok: true).
      const guardRun = seedRun(h.db, 'run_adr0104_handback_guard', 'Handback guard');
      const guardSess = await h.manager.openSession({
        runId: guardRun.id,
        url: 'https://example.com/',
        allowedDomains: ['example.com'],
        actor: 'agent',
      });
      await h.manager.performAction({
        session_id: guardSess.id,
        action: 'takeover',
        actor: 'user',
      });
      expect(h.engine.guardModes.get(guardSess.id)).toBe('unguarded');
      h.engine.urls.set(guardSess.id, 'https://disallowed-other.org/page');
      await expect(
        h.manager.performAction({
          session_id: guardSess.id,
          action: 'handback',
          actor: 'user',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
      expect(h.engine.guardModes.get(guardSess.id)).toBe('unguarded');
      expect(h.manager.getSession(guardSess.id)?.state).toBe('user_takeover');

      // Now move back to allowed origin with empty cookies and handback with remember_login: true.
      h.engine.urls.set(guardSess.id, 'https://example.com/done');
      h.engine.storageStateBySession.set(guardSess.id, { cookies: [], origins: [] });
      const nonFatalSaveRes = await h.manager.performAction({
        session_id: guardSess.id,
        action: 'handback',
        remember_login: true,
        actor: 'user',
      });
      expect(nonFatalSaveRes.ok).toBe(true);
      expect(nonFatalSaveRes.error).toBeUndefined();
      expect(nonFatalSaveRes.save_login_error).toBeTruthy();
      expect(h.engine.guardModes.get(guardSess.id)).toBe('guarded');

      // 6. Live forward & reload HTTP 429 MUST persist paused/rate_limited hard stop.
      const rateSess = await h.manager.openSession({
        url: 'https://example.com/',
        actor: 'user',
      });
      h.engine.failNextForward429 = true;
      const fwdRes = await h.manager.handleLiveClientFrame(rateSess.id, {
        type: 'nav',
        action: 'forward',
      });
      expect(fwdRes.stateChanged).toBe(true);
      expect(h.manager.getSession(rateSess.id)?.state).toBe('paused');
      expect(h.manager.getSession(rateSess.id)?.pause_reason).toBe('rate_limited');

      const rateSess2 = await h.manager.openSession({
        url: 'https://example.com/',
        actor: 'user',
      });
      h.engine.failNextReload429 = true;
      const relRes = await h.manager.handleLiveClientFrame(rateSess2.id, {
        type: 'nav',
        action: 'reload',
      });
      expect(relRes.stateChanged).toBe(true);
      expect(h.manager.getSession(rateSess2.id)?.state).toBe('paused');
      expect(h.manager.getSession(rateSess2.id)?.pause_reason).toBe('rate_limited');
    } finally {
      h.cleanup();
    }
  });

  it('hides browser vault handles across ModelGateway, blocks unscoped setSecret, rejects empty site states, and clears browser vault handles on reset', async () => {
    const h = createHarness();
    try {
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'adr0104-mock',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.5,
              outputCostPer1M: 1.0,
            },
          ],
        },
      });
      gateway.setCredential('cred://openai', 'sk-demo-openai-key-123456', { namespace: 'model' });

      const session = await h.manager.openSession({
        url: 'https://example.com/account',
        actor: 'user',
      });
      // Empty storage state must be rejected.
      h.engine.storageStateBySession.set(session.id, { cookies: [], origins: [] });
      await expect(h.manager.saveSiteLoginState(session.id, 'user')).rejects.toMatchObject({
        code: 'ERR_VALIDATION',
      });

      // Valid storage state saves cleanly, stays hidden from ModelGateway.getVaultStatus() and setCredential(),
      // and rejects unscoped vault.setSecret().
      h.engine.storageStateBySession.delete(session.id);
      const saved = await h.manager.saveSiteLoginState(session.id, 'user');
      expect(gateway.getVaultStatus().configured_handles).toEqual(['cred://openai']);
      expect(
        gateway.setCredential('cred://openai', 'sk-demo-openai-key-654321', { namespace: 'model' }),
      ).toEqual(['cred://openai']);
      expect(() =>
        h.vault.setSecret(`cred://browser_state_${saved.id}`, 'tampered-overwrite'),
      ).toThrow(/browser/i);
      expect(() => h.vault.deleteSecret(`cred://browser_state_${saved.id}`)).toThrow(/browser/i);

      // SecretRedactor observer must NOT receive browser-namespace blobs on setSecret or unlock.
      const registeredSecrets: string[] = [];
      const observedVault = new SealedVault(join(h.dir, 'vault-obs.enc'), {
        registerSecret: (value) => {
          registeredSecrets.push(value);
        },
      });
      observedVault.unlockOrCreate('test-master-key-observer-0123456789abcdef');
      observedVault.setSecret('cred://openai', 'sk-model-secret-value-123456', {
        namespace: 'model',
      });
      observedVault.setSecret(
        'cred://browser_state_obs1',
        '{"cookies":[{"name":"sid"}],"origins":[]}',
        {
          namespace: 'browser',
        },
      );
      expect(registeredSecrets).toEqual(['sk-model-secret-value-123456']);
      registeredSecrets.length = 0;
      observedVault.lock();
      observedVault.unlock('test-master-key-observer-0123456789abcdef');
      expect(registeredSecrets).toEqual(['sk-model-secret-value-123456']);

      // clearBrowserSiteCredentials() removes all browser-namespace handles while preserving model keys.
      expect(gateway.clearBrowserSiteCredentials()).toBe(1);
      expect(h.vault.listHandles()).toEqual(['cred://openai']);
    } finally {
      h.cleanup();
    }
  });

  it('blocks concurrent rogue popups during openTab, serializes screencast restarts to 0 FPS, and fails closed when secondary tab CDP fails', async () => {
    const contextListeners = new Map<string, Array<(arg: unknown) => void>>();
    let pageCounter = 0;
    let cdpFailureForNextPage = false;
    let activeScreencasts = 0;
    let screencastStops = 0;

    const makeMockPage = (initialUrl: string) => {
      const id = ++pageCounter;
      let currentUrl = initialUrl;
      let closed = false;
      const pageListeners = new Map<string, Array<(arg: unknown) => void>>();
      const pageObj = {
        id,
        emit: (event: string, arg: unknown) => {
          for (const fn of pageListeners.get(event) ?? []) fn(arg);
        },
        get closed() {
          return closed;
        },
        isClosed: () => closed,
        url: () => currentUrl,
        title: async () => `Page ${id}`,
        content: async () => `<html><body>Page ${id}</body></html>`,
        innerText: async () => `Page ${id}`,
        ariaSnapshot: async () => `- heading "Page ${id}" [ref=e${id}]`,
        viewportSize: () => ({ width: 1280, height: 800 }),
        screencast: {
          start: async () => {
            await new Promise((r) => setTimeout(r, 15));
            activeScreencasts += 1;
          },
          stop: async () => {
            await new Promise((r) => setTimeout(r, 10));
            activeScreencasts = Math.max(0, activeScreencasts - 1);
            screencastStops += 1;
          },
          showActions: async () => undefined,
          hideActions: async () => undefined,
        },
        locator: () => ({
          count: async () => 0,
          first: () => pageObj.locator(),
          click: async () => undefined,
          fill: async () => undefined,
          type: async () => undefined,
          press: async () => undefined,
        }),
        keyboard: { press: async () => undefined, insertText: async () => undefined },
        mouse: { wheel: async () => undefined },
        evaluate: async () => ({ ok: true }),
        screenshot: async () => Buffer.from([1, 2, 3]),
        waitForSelector: async () => undefined,
        reload: async () => undefined,
        goto: async (nextUrl: string) => {
          currentUrl = nextUrl;
          return { status: () => 200 };
        },
        setContent: async () => undefined,
        bringToFront: async () => undefined,
        on: (event: string, fn: (arg: unknown) => void) => {
          const list = pageListeners.get(event) ?? [];
          list.push(fn);
          pageListeners.set(event, list);
        },
        setDefaultTimeout: () => undefined,
        close: async () => {
          closed = true;
        },
      };
      return pageObj;
    };

    const createdPages: Array<ReturnType<typeof makeMockPage>> = [];
    let roguePopupViaEvent: ReturnType<typeof makeMockPage> | null = null;
    let roguePopupViaContext: ReturnType<typeof makeMockPage> | null = null;

    const engine = new PlaywrightCdpBrowserEngine({
      loadPlaywright: (async () => ({
        chromium: {
          connectOverCDP: async () => ({
            newContext: async () => ({
              on: (event: string, fn: (arg: unknown) => void) => {
                const list = contextListeners.get(event) ?? [];
                list.push(fn);
                contextListeners.set(event, list);
              },
              newPage: async () => {
                const p = makeMockPage('about:blank');
                createdPages.push(p);
                // On the 2nd page (first explicit openTab), inject TWO concurrent rogue popups
                // while openTab() is awaiting newPage()!
                if (createdPages.length === 2) {
                  roguePopupViaEvent = makeMockPage('https://rogue-popup-1.example/');
                  roguePopupViaContext = makeMockPage('https://rogue-popup-2.example/');
                  createdPages[0]!.emit('popup', roguePopupViaEvent);
                  for (const fn of contextListeners.get('page') ?? []) {
                    fn(roguePopupViaContext);
                    fn(p);
                  }
                } else {
                  for (const fn of contextListeners.get('page') ?? []) fn(p);
                }
                return p;
              },
              newCDPSession: async () => {
                if (cdpFailureForNextPage) {
                  cdpFailureForNextPage = false;
                  throw new Error('CDP attach denied on tab');
                }
                return {
                  send: async () => undefined,
                  on: () => undefined,
                  detach: async () => undefined,
                };
              },
              route: async () => undefined,
              routeWebSocket: async () => undefined,
              close: async () => undefined,
            }),
            close: async () => undefined,
          }),
        },
      })) as unknown as PlaywrightLoader,
    });

    await engine.open({
      sessionId: 'brs_concurrent_test',
      runId: 'run_concurrent',
      dataDir: tmpdir(),
      cdpUrl: 'http://127.0.0.1:9222',
    });

    // 1. Concurrent rogue popups during openTab() are BOTH closed; explicit tab survives.
    await engine.openTab('brs_concurrent_test', 'https://example.com/legit');
    expect(createdPages[1]!.closed).toBe(false);
    expect(roguePopupViaEvent!.closed).toBe(true);
    expect(roguePopupViaContext!.closed).toBe(true);

    // 2. Concurrent live screencast subscribe + rapid tab switches serialize cleanly and drop to 0 active streams on unsubscribe.
    const unsub1 = await engine.subscribeLiveFrames('brs_concurrent_test', () => undefined);
    const unsub2 = await engine.subscribeLiveFrames('brs_concurrent_test', () => undefined);
    await Promise.all([
      engine.switchTab('brs_concurrent_test', 0),
      engine.switchTab('brs_concurrent_test', 1),
    ]);
    expect(activeScreencasts).toBe(1);
    unsub1();
    expect(activeScreencasts).toBe(1);
    unsub2();
    await new Promise((r) => setTimeout(r, 60));
    expect(activeScreencasts).toBe(0);
    expect(screencastStops).toBeGreaterThanOrEqual(2);

    // 3. Secondary tab whose CDP session fails to attach MUST fail closed in guarded mode.
    cdpFailureForNextPage = true;
    await engine.openTab('brs_concurrent_test', 'https://example.com/no-cdp');
    await engine.click('brs_concurrent_test', '#btn');
    expect(engine.consumeActionEffects('brs_concurrent_test')?.blocked).toBe(true);

    await engine.close('brs_concurrent_test');
  });

  it('enforces extension background.js origin confinement, ungranted handback rejection, and indicator cleanup before permission removal', async () => {
    const bgPath = resolve(process.cwd(), '../../extensions/ailora-browser/background.js');
    const code = readFileSync(bgPath, 'utf8');
    const ops: string[] = [];
    let storage: Record<string, unknown> = {
      grantedOrigins: { '7': 'https://example.com' },
    };
    const currentTabUrl = 'https://example.com/page';
    const messageListeners: Array<
      (msg: unknown, sender: unknown, send: (r: unknown) => void) => boolean
    > = [];

    const mockChrome = {
      sidePanel: { setPanelBehavior: () => Promise.resolve() },
      storage: {
        local: {
          get: async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in storage) out[k] = storage[k];
            return out;
          },
          set: async (patch: Record<string, unknown>) => {
            storage = { ...storage, ...patch };
          },
          remove: async (keys: string[]) => {
            for (const k of keys) delete storage[k];
          },
        },
      },
      action: {
        setBadgeText: async (arg: { tabId: number; text: string }) => {
          ops.push(`badge:${arg.tabId}:${arg.text}`);
        },
        setBadgeBackgroundColor: async () => undefined,
      },
      scripting: {
        executeScript: async (arg: { target: { tabId: number }; args?: unknown[] }) => {
          ops.push(`exec:${arg.target.tabId}:${JSON.stringify(arg.args ?? [])}`);
          return [{ result: { url: currentTabUrl, title: 'Example', text: 'OK' } }];
        },
      },
      tabs: {
        get: async (id: number) => ({
          id,
          url: currentTabUrl,
          title: 'Example',
          active: true,
          windowId: 1,
        }),
        query: async () => [
          { id: 7, url: currentTabUrl, title: 'Example', active: true, windowId: 1 },
        ],
        update: async () => undefined,
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onRemoved: { addListener: () => undefined },
      },
      permissions: {
        request: async () => true,
        remove: async (arg: { origins: string[] }) => {
          ops.push(`perm.remove:${arg.origins.join(',')}`);
          return true;
        },
      },
      runtime: {
        getManifest: () => ({ version: '0.2.0' }),
        onMessage: {
          addListener: (
            fn: (msg: unknown, sender: unknown, send: (r: unknown) => void) => boolean,
          ) => {
            messageListeners.push(fn);
          },
        },
      },
    };

    const sandbox: Record<string, unknown> = {
      chrome: mockChrome,
      URL,
      Set,
      Map,
      Promise,
      setTimeout,
      clearTimeout,
      console,
    };
    vm.runInNewContext(
      `${code}\nglobalThis.__testExports = { executeAction, revokeCurrentTab };`,
      sandbox,
    );
    const exports = sandbox['__testExports'] as {
      executeAction: (id: string, f: Record<string, unknown>) => Promise<unknown>;
      revokeCurrentTab: () => Promise<unknown>;
    };

    // 1. takeover turns indicator OFF (active=false) with expectedOrigin.
    ops.length = 0;
    await exports.executeAction('7', { action: 'takeover' });
    expect(ops.some((op) => op === 'badge:7:')).toBe(true);
    expect(ops.some((op) => op === 'exec:7:[false,"https://example.com"]')).toBe(true);

    // 2. revokeCurrentTab removes DOM indicator BEFORE removing Chrome host permissions.
    ops.length = 0;
    await exports.revokeCurrentTab();
    const execIdx = ops.findIndex((op) => op === 'exec:7:[false,"https://example.com"]');
    const permIdx = ops.findIndex((op) => op.startsWith('perm.remove:'));
    expect(execIdx).toBeGreaterThanOrEqual(0);
    expect(permIdx).toBeGreaterThan(execIdx);

    // 3. Ungranted handback MUST throw (never short-circuit to { ok: true }).
    await expect(exports.executeAction('7', { action: 'handback' })).rejects.toThrow(
      /not explicitly granted/i,
    );
  });
});
