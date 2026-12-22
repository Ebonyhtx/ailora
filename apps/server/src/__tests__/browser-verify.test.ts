import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MICRO_CARD_CSP, type BrowserSnapshot } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore } from '../approval/index.js';
import {
  resolveArtifactVerificationCsp,
  type ManagedBrowserEngine,
} from '../capabilities/browser-engine.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import { BrowserSessionManager } from '../orchestrator/browser-session-manager.js';
import { guessMimeType } from '../config/workspace-fs.js';
import {
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  verifyInteractiveAppHtml,
} from '../worker/skills/interactive-app.js';

type EngineVerify = NonNullable<ManagedBrowserEngine['verifyHtml']>;
type EngineVerifyBundle = NonNullable<ManagedBrowserEngine['verifyBundle']>;
type BrowserManagerOptions = ConstructorParameters<typeof BrowserSessionManager>[0];

const VALID_APP_HTML =
  '<button type="button" id="go">Click me</button><script>document.getElementById("go").addEventListener("click", function () { console.log("ok"); });</script>';

function blankSnapshot(): BrowserSnapshot {
  return {
    url: 'about:blank',
    title: '',
    text: '',
    is_login_page: false,
    has_captcha: false,
    looks_like_payment: false,
  };
}

function createFakeEngine(
  options: {
    readonly verify?: EngineVerify;
    readonly verifyBundle?: EngineVerifyBundle;
    readonly openError?: string;
    readonly openErrorAfterConnect?: string;
    readonly closeError?: string;
  } = {},
) {
  const opened: Array<Parameters<ManagedBrowserEngine['open']>[0]> = [];
  const closed: string[] = [];
  const engine: ManagedBrowserEngine = {
    async open(input) {
      opened.push(input);
      if (options.openErrorAfterConnect) {
        input.onConnected?.();
        throw new Error(options.openErrorAfterConnect);
      }
      if (options.openError) throw new Error(options.openError);
    },
    async navigate() {
      return { url: 'about:blank', title: '', status: 200, snapshot: blankSnapshot() };
    },
    async snapshot() {
      return blankSnapshot();
    },
    async click() {
      return blankSnapshot();
    },
    async type() {
      return blankSnapshot();
    },
    async scroll() {
      return blankSnapshot();
    },
    async screenshot() {
      return { data: Buffer.from([0]), mimeType: 'image/png' };
    },
    async handback() {
      return blankSnapshot();
    },
    async close(sessionId) {
      closed.push(sessionId);
      if (options.closeError) throw new Error(options.closeError);
    },
  };
  if (options.verify) engine.verifyHtml = options.verify;
  if (options.verifyBundle) engine.verifyBundle = options.verifyBundle;
  return { engine, opened, closed };
}

function createBrowserSessionHarness(
  engine: ManagedBrowserEngine,
  options: {
    readonly cdpUrl?: string | undefined;
    readonly browserEnabled?: boolean | undefined;
    readonly sandboxClient?: BrowserManagerOptions['sandboxClient'];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-browser-verify-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const sessionManager = new BrowserSessionManager({
    db,
    dataDir: dir,
    approvalGate: new ApprovalGate(db),
    connectorPolicy: new ConnectorPolicyStore(db),
    managedEngine: engine,
    ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
    ...(options.browserEnabled !== undefined ? { browserEnabled: options.browserEnabled } : {}),
    ...(options.sandboxClient !== undefined ? { sandboxClient: options.sandboxClient } : {}),
  });
  return {
    sessionManager,
    db,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('BrowserSessionManager HTML verification', () => {
  it('fails closed with verifiable:false when the engine has no verifyHtml method', async () => {
    const { engine, opened } = createFakeEngine();
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(false);
      expect(result.smoke_tested_in_browser).toBe(false);
      expect(result.warnings).toEqual([]);
      expect(result.errors[0]).toContain('Browser verification unavailable:');
      expect(opened).toHaveLength(0);
      const count = h.db.prepare('SELECT COUNT(*) AS cnt FROM browser_sessions').get() as {
        cnt: number;
      };
      expect(count.cnt).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed when the sidecar CDP URL is not configured', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: [],
      interactive_count: 1,
    });
    const { engine, opened } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine);
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(false);
      expect(result.errors[0]).toContain('CDP URL is not configured');
      expect(opened).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('opens a transient managed session, propagates engine results, and closes it without DB rows', async () => {
    const calls: Array<{ readonly sessionId: string; readonly html: string }> = [];
    const verify: EngineVerify = async (sessionId, html) => {
      calls.push({ sessionId, html });
      return {
        ok: true,
        errors: [],
        warnings: ['No interactive button/input elements detected in DOM.'],
        interactive_count: 1,
      };
    };
    const { engine, opened, closed } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: '../unsafe run id',
        html: VALID_APP_HTML,
      });
      expect(result).toEqual({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: ['No interactive button/input elements detected in DOM.'],
        smoke_tested_in_browser: true,
        interactive_count: 1,
      });
      expect(opened).toHaveLength(1);
      const openInput = opened[0];
      expect(openInput?.sessionId).toMatch(/^verify_[0-9a-f-]+$/);
      expect(openInput?.cdpUrl).toBe('http://127.0.0.1:9222');
      expect(openInput?.runId).toMatch(/^[a-zA-Z0-9_-]{3,64}$/);
      expect(openInput?.runId).not.toContain('..');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.sessionId).toBe(openInput?.sessionId);
      expect(calls[0]?.html).toBe(VALID_APP_HTML);
      expect(closed).toEqual([openInput?.sessionId]);
      const count = h.db.prepare('SELECT COUNT(*) AS cnt FROM browser_sessions').get() as {
        cnt: number;
      };
      expect(count.cnt).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('returns engine page errors as verifiable failures', async () => {
    const verify: EngineVerify = async () => ({
      ok: false,
      errors: ['ReferenceError: nope is not defined'],
      warnings: [],
      interactive_count: 2,
    });
    const { engine } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(true);
      expect(result.smoke_tested_in_browser).toBe(true);
      expect(result.errors).toEqual(['ReferenceError: nope is not defined']);
      expect(result.interactive_count).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed when the engine cannot open the sidecar session', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: [],
      interactive_count: 1,
    });
    const { engine, closed } = createFakeEngine({ verify, openError: 'connect ECONNREFUSED' });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(false);
      expect(result.errors[0]).toContain('Browser verification unavailable: connect ECONNREFUSED');
      expect(closed).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('treats a context/page crash after CDP connect as a real browser failure', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: [],
      interactive_count: 1,
    });
    const { engine, closed } = createFakeEngine({
      verify,
      openErrorAfterConnect: 'Target page crashed after CDP connect',
    });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(true);
      expect(result.smoke_tested_in_browser).toBe(true);
      expect(result.errors[0]).toContain(
        'Browser verification failed: Target page crashed after CDP connect',
      );
      expect(closed).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('treats a renderer crash or verification timeout after open as a real browser failure', async () => {
    const verify: EngineVerify = async () => {
      throw new Error('Page crashed while loading');
    };
    const { engine, closed } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.sessionManager.verifyHtml({
        runId: 'run_verify_1',
        html: VALID_APP_HTML,
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(true);
      expect(result.smoke_tested_in_browser).toBe(true);
      expect(result.errors[0]).toContain('Browser verification failed: Page crashed while loading');
      expect(closed).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });
});

describe('Clean-room artifact verification CSP', () => {
  it('uses the no-egress micro-card CSP for single-file HTML and the bundle CSP for app bundles', () => {
    const origin = 'http://artifact.verify.ailora.invalid';
    const micro = resolveArtifactVerificationCsp('micro_card', 1, origin);
    expect(micro).toBe(MICRO_CARD_CSP);
    expect(micro).toContain("script-src 'unsafe-inline'");
    expect(micro).toContain("default-src 'none'");
    const bundle = resolveArtifactVerificationCsp('app_bundle', 3, origin);
    expect(bundle).not.toBe(MICRO_CARD_CSP);
    expect(bundle).toContain("script-src 'self'");
    expect(resolveArtifactVerificationCsp(undefined, 1, origin)).toBe(MICRO_CARD_CSP);
    expect(resolveArtifactVerificationCsp(undefined, 2, origin)).toBe(bundle);
  });
});

describe('BrowserSessionManager app bundle verification', () => {
  it('acquires a broker browser lease, verifies through route interception, and releases without DB rows', async () => {
    const events: string[] = [];
    const verifyBundle: EngineVerifyBundle = async (sessionId, input) => {
      events.push(`verify:${sessionId}:${input.bundleId}:${input.entry}:${input.files.length}`);
      return { ok: true, errors: [], warnings: [], interactive_count: 2 };
    };
    const { engine, opened, closed } = createFakeEngine({ verifyBundle });
    const sandboxClient = {
      acquireBrowser: async (owner: string) => {
        events.push(`acquire:${owner}`);
        return { active: true, refs: 1, max_sessions: 1, idle_reap_ms: 300000 };
      },
      releaseBrowser: async (owner: string) => {
        events.push(`release:${owner}`);
        return { active: false, refs: 0, max_sessions: 1, idle_reap_ms: 300000 };
      },
    } as unknown as NonNullable<BrowserManagerOptions['sandboxClient']>;
    const h = createBrowserSessionHarness(engine, {
      cdpUrl: 'http://127.0.0.1:9222',
      sandboxClient,
    });
    try {
      const result = await h.sessionManager.verifyBundle({
        runId: 'run_bundle_1',
        bundleId: 'bnd-0123456789abcdef01234567',
        entry: 'index.html',
        files: [
          {
            path: 'index.html',
            mime_type: 'text/html',
            bytes: Buffer.from('<!doctype html><button>Go</button>'),
            sha256: 'a'.repeat(64),
          },
        ],
      });
      expect(result).toEqual({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: [],
        smoke_tested_in_browser: true,
        interactive_count: 2,
      });
      expect(opened).toHaveLength(1);
      const sessionId = opened[0]?.sessionId ?? '';
      expect(events).toEqual([
        `acquire:browser:${sessionId}`,
        `verify:${sessionId}:bnd-0123456789abcdef01234567:index.html:1`,
        `release:browser:${sessionId}`,
      ]);
      expect(closed).toEqual([sessionId]);
      const count = h.db.prepare('SELECT COUNT(*) AS cnt FROM browser_sessions').get() as {
        cnt: number;
      };
      expect(count.cnt).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('returns verifiable:false without opening or acquiring when browser is disabled', async () => {
    const events: string[] = [];
    const verifyBundle: EngineVerifyBundle = async () => {
      events.push('verify');
      return { ok: true, errors: [], warnings: [], interactive_count: 1 };
    };
    const { engine, opened } = createFakeEngine({ verifyBundle });
    const sandboxClient = {
      acquireBrowser: async () => {
        events.push('acquire');
        return { active: true, refs: 1, max_sessions: 1, idle_reap_ms: 300000 };
      },
      releaseBrowser: async () => {
        events.push('release');
        return { active: false, refs: 0, max_sessions: 1, idle_reap_ms: 300000 };
      },
    } as unknown as NonNullable<BrowserManagerOptions['sandboxClient']>;
    const h = createBrowserSessionHarness(engine, {
      cdpUrl: 'http://127.0.0.1:9222',
      browserEnabled: false,
      sandboxClient,
    });
    try {
      const result = await h.sessionManager.verifyBundle({
        runId: 'run_bundle_disabled',
        bundleId: 'bnd-0123456789abcdef01234567',
        entry: 'index.html',
        files: [
          {
            path: 'index.html',
            mime_type: 'text/html',
            bytes: Buffer.from('<!doctype html>'),
            sha256: 'b'.repeat(64),
          },
        ],
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(false);
      expect(result.errors[0]).toContain('browser verification is disabled');
      expect(opened).toHaveLength(0);
      expect(events).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('releases the broker browser lease even when engine.close throws', async () => {
    const releases: string[] = [];
    const { engine } = createFakeEngine({ closeError: 'CDP connection already closed' });
    const sandboxClient = {
      acquireBrowser: async () => ({
        active: true,
        refs: 1,
        max_sessions: 1,
        idle_reap_ms: 300000,
      }),
      releaseBrowser: async (owner: string) => {
        releases.push(owner);
        return { active: false, refs: 0, max_sessions: 1, idle_reap_ms: 300000 };
      },
    } as unknown as NonNullable<BrowserManagerOptions['sandboxClient']>;
    const h = createBrowserSessionHarness(engine, {
      cdpUrl: 'http://127.0.0.1:9222',
      sandboxClient,
    });
    try {
      const now = new Date().toISOString();
      h.db
        .prepare(
          `INSERT INTO browser_sessions (
             id, run_id, thread_id, provider, state, url, created_at, last_activity_at, updated_at
           ) VALUES ('brs_lease_close_fail', NULL, NULL, 'server-headless', 'agent_control', 'about:blank', ?, ?, ?)`,
        )
        .run(now, now, now);
      const closed = await h.sessionManager.closeSession(
        'brs_lease_close_fail',
        'user_stopped',
        'user',
      );
      expect(closed.state).toBe('closed');
      expect(releases).toEqual(['browser:brs_lease_close_fail']);
    } finally {
      h.cleanup();
    }
  });
});

describe('verifyInteractiveAppHtml', () => {
  it('rejects CSP eval violations statically without touching the browser session manager', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: [],
      interactive_count: 1,
    });
    const { engine, opened } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const badHtml = '<button type="button" id="go">Go</button><script>eval("1 + 1");</script>';
      const result = await verifyInteractiveAppHtml(badHtml, {
        runBrowserSmoke: true,
        browserPort: h.sessionManager,
        runId: 'run_verify_1',
      });
      expect(result.ok).toBe(false);
      expect(result.verifiable).toBe(true);
      expect(result.smokeTestedInBrowser).toBe(false);
      expect(result.errors.some((error) => error.includes('CSP violation'))).toBe(true);
      expect(opened).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('rejects HTML documents above the 1 MiB limit', async () => {
    const oversized = `<button type="button">ok</button><p>${'a'.repeat(1_048_576)}</p>`;
    const result = await verifyInteractiveAppHtml(oversized);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes('1 MiB'))).toBe(true);
  });

  it('accepts ESM module scripts and top-level await without classic-script false positives', async () => {
    const moduleHtml =
      '<button type="button" id="go">Go</button>' +
      '<script type="module">const value = await Promise.resolve(1); export default value;</script>';
    const result = await verifyInteractiveAppHtml(moduleHtml);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);

    const brokenModule = await verifyInteractiveAppHtml(
      '<button type="button">Go</button><script type="module">export const = 1;</script>',
    );
    expect(brokenModule.ok).toBe(false);
    expect(brokenModule.errors.some((error) => error.includes('syntax error'))).toBe(true);
  });

  it('falls back to offline static verification when smoke verification is requested without a BrowserSessionManager', async () => {
    const result = await verifyInteractiveAppHtml(VALID_APP_HTML, { runBrowserSmoke: true });
    expect(result.ok).toBe(true);
    expect(result.verifiable).toBe(true);
    expect(result.smokeTestedInBrowser).toBe(false);
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => w.includes('offline static verification'))).toBe(true);
  });

  it('reports static fallback when the browser sidecar is unavailable instead of dead-ending', async () => {
    const verify: EngineVerify = async () => ({
      ok: false,
      errors: [
        'Browser verification unavailable: managed browser sidecar CDP URL is not configured.',
      ],
      warnings: [],
      interactive_count: 1,
    });
    const { engine } = createFakeEngine({
      verify,
      openError: 'managed browser sidecar CDP URL is not configured.',
    });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserPort: h.sessionManager,
        runId: 'run_verify_fallback',
      });
      expect(res.ok).toBe(true);
      expect(res.verifiable).toBe(true);
      expect(res.smokeTestedInBrowser).toBe(false);
      expect(res.warnings.some((w) => w.includes('offline static verification'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('fails delivery when a real browser run reports page errors instead of using the static floor', async () => {
    const verify: EngineVerify = async () => ({
      ok: false,
      errors: ['ReferenceError: missingWidget is not defined'],
      warnings: [],
      interactive_count: 1,
    });
    const { engine } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserPort: h.sessionManager,
        runId: 'run_verify_fail',
      });
      expect(res.ok).toBe(false);
      expect(res.verifiable).toBe(true);
      expect(res.smokeTestedInBrowser).toBe(true);
      expect(res.errors).toContain('ReferenceError: missingWidget is not defined');
      expect(res.warnings.some((w) => w.includes('offline static verification'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed instead of static-passing when browser verification throws mid-run', async () => {
    const verify: EngineVerify = async () => {
      throw new Error('Timeout waiting for renderer');
    };
    const { engine } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserPort: h.sessionManager,
        runId: 'run_verify_throw',
      });
      expect(res.ok).toBe(false);
      expect(res.verifiable).toBe(true);
      expect(res.smokeTestedInBrowser).toBe(true);
      expect(res.errors.some((error) => error.includes('Timeout waiting for renderer'))).toBe(true);
      expect(res.warnings.some((w) => w.includes('offline static verification'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed when the browser port verifyHtml throws after a browser attempt', async () => {
    const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
      runBrowserSmoke: true,
      browserPort: {
        verifyHtml: async () => {
          throw new Error('bridge exploded');
        },
      } as never,
      runId: 'run_verify_bridge_throw',
    });
    expect(res.ok).toBe(false);
    expect(res.verifiable).toBe(true);
    expect(res.smokeTestedInBrowser).toBe(true);
    expect(res.errors.some((error) => error.includes('bridge exploded'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('offline static verification'))).toBe(false);
  });

  it('routes smoke verification through the attached BrowserSessionManager and merges warnings', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: ['No interactive button/input elements detected in DOM.'],
      interactive_count: 0,
    });
    const { engine } = createFakeEngine({ verify });
    const h = createBrowserSessionHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserPort: h.sessionManager,
        runId: 'run_verify_1',
      });
      expect(result).toEqual({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: ['No interactive button/input elements detected in DOM.'],
        smokeTestedInBrowser: true,
      });
    } finally {
      h.cleanup();
    }
  });
});

describe('generateBoardHtmlDetailed fail-closed behavior', () => {
  it('never synthesizes a fallback template when no model is configured', async () => {
    const gateway = { isTierReady: () => false } as unknown as ModelGateway;
    const outcome = await generateBoardHtmlDetailed({
      gateway,
      title: '桌面计算器',
      purpose: '可交互四则计算器',
      traceId: 'tr_verify_no_model',
    });
    expect(outcome.html).toBe('');
    expect(outcome.usedFallback).toBe(false);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('No LLM model configured');
    expect(sanitizeBoardHtml(outcome.html)).toBe('');
  });

  it('retries interactive-app generation on the same creation scenario without disabling reasoning', async () => {
    const requests: Array<{ scenario?: string | undefined; disableReasoning?: unknown }> = [];
    const html =
      '<style>.btn{color:red}</style><button type="button" id="go">Click</button><script>document.getElementById("go").addEventListener("click", function () { document.body.dataset.ok = "1"; });</script>';
    const gateway = {
      isTierReady: () => true,
      generateText: async (req: { scenario?: string | undefined; disableReasoning?: unknown }) => {
        requests.push(req);
        if (requests.length === 1) throw new Error('transient first attempt');
        return { text: html, costUsd: 0, provider: 'test', model: 'test' };
      },
    } as unknown as ModelGateway;
    const outcome = await generateBoardHtmlDetailed({
      gateway,
      title: '计算器',
      purpose: '可交互四则计算器',
      traceId: 'tr_verify_retry_binding',
    });
    expect(outcome.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests.every((req) => req.scenario === 'creation')).toBe(true);
    expect(requests.every((req) => !('disableReasoning' in req))).toBe(true);
  });

  it('returns sanitized existing HTML but ok:false when updating without a model', async () => {
    const gateway = { isTierReady: () => false } as unknown as ModelGateway;
    const outcome = await generateBoardHtmlDetailed({
      gateway,
      title: '清单',
      purpose: '继续完善',
      existingHtml: '  <button type="button">Keep</button>  ',
      traceId: 'tr_verify_update',
    });
    expect(outcome).toEqual({
      html: '<button type="button">Keep</button>',
      usedFallback: false,
      ok: false,
      error: 'No LLM model configured to update existing app.',
    });
  });
});

describe('code deliverable MIME classification', () => {
  it('classifies ESM and other source files as text', () => {
    expect(guessMimeType('ledger.mjs')).toContain('text/javascript');
    expect(guessMimeType('script.py')).toContain('text/');
    expect(guessMimeType('run.sh')).toContain('text/');
  });
});
