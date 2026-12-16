import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BrowserSnapshot } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore } from '../approval/index.js';
import type { ManagedBrowserEngine } from '../capabilities/browser-provider.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import { BrowserBroker } from '../orchestrator/browser-broker.js';
import { guessMimeType } from '../config/workspace-fs.js';
import { isTextDeliverableForAcceptance } from '../orchestrator/built-in-sops.js';
import {
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  summarizeHtmlForAcceptance,
  verifyInteractiveAppHtml,
} from '../worker/skills/interactive-app.js';

type EngineVerify = NonNullable<ManagedBrowserEngine['verifyHtml']>;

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
    readonly openError?: string;
    readonly openErrorAfterConnect?: string;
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
    },
  };
  if (options.verify) engine.verifyHtml = options.verify;
  return { engine, opened, closed };
}

function createBrokerHarness(
  engine: ManagedBrowserEngine,
  options: { readonly cdpUrl?: string | undefined } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-browser-verify-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const broker = new BrowserBroker({
    db,
    dataDir: dir,
    approvalGate: new ApprovalGate(db),
    connectorPolicy: new ConnectorPolicyStore(db),
    managedEngine: engine,
    ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
  });
  return {
    broker,
    db,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('BrowserBroker HTML verification', () => {
  it('fails closed with verifiable:false when the engine has no verifyHtml method', async () => {
    const { engine, opened } = createFakeEngine();
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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
    const h = createBrokerHarness(engine);
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await h.broker.verifyHtml({ runId: 'run_verify_1', html: VALID_APP_HTML });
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

describe('verifyInteractiveAppHtml', () => {
  it('rejects CSP eval violations statically without touching the browser bridge', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: [],
      interactive_count: 1,
    });
    const { engine, opened } = createFakeEngine({ verify });
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const badHtml = '<button type="button" id="go">Go</button><script>eval("1 + 1");</script>';
      const result = await verifyInteractiveAppHtml(badHtml, {
        runBrowserSmoke: true,
        browserBridge: h.broker,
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

  it('falls back to offline static verification when smoke verification is requested without a BrowserBroker', async () => {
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserBridge: h.broker,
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserBridge: h.broker,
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
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserBridge: h.broker,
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

  it('fails closed when the verifyHtml bridge itself throws after a browser attempt', async () => {
    const res = await verifyInteractiveAppHtml(VALID_APP_HTML, {
      runBrowserSmoke: true,
      browserBridge: {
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

  it('routes smoke verification through the attached BrowserBroker and merges warnings', async () => {
    const verify: EngineVerify = async () => ({
      ok: true,
      errors: [],
      warnings: ['No interactive button/input elements detected in DOM.'],
      interactive_count: 0,
    });
    const { engine } = createFakeEngine({ verify });
    const h = createBrokerHarness(engine, { cdpUrl: 'http://127.0.0.1:9222' });
    try {
      const result = await verifyInteractiveAppHtml(VALID_APP_HTML, {
        runBrowserSmoke: true,
        browserBridge: h.broker,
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

  it('summarizes large HTML deliverables by complete structure and visible text, never a head-CSS slice', () => {
    const bigStyle = 'body{color:#222;background:#fbf7ee;line-height:1.8}'.repeat(600);
    const html = [
      '<!doctype html><html><head><title>三篇短文</title>',
      `<style>${bigStyle}</style></head><body>`,
      '<h1>留一盏灯</h1><p>夜深了，客厅的灯先关掉，只留玄关那一盏。</p>',
      '<h1>冬晨的物候</h1><p>六点半，天还没亮透。</p>',
      '<h1>开始这件小事</h1><p>新本子买回来在抽屉里放了些日子。</p>',
      '<button type="button" id="prev">上一篇</button><button type="button" id="next">下一篇</button>',
      '<script>var articles = [{ title: "留一盏灯", body: "夜深了，客厅的灯先关掉，只留玄关那一盏。全文在脚本里渲染。" }];',
      'document.querySelector("#next").addEventListener("click", function () { renderArticle(0); });</script>',
      '</body></html>',
    ].join('');
    const digest = summarizeHtmlForAcceptance(html);
    expect(digest).toContain('complete structural summary');
    expect(digest).toContain('Title: 三篇短文');
    expect(digest).toContain('Headings (3): 留一盏灯 | 冬晨的物候 | 开始这件小事');
    expect(digest).toContain('2 button(s)');
    expect(digest).toContain('1 inline script block(s)');
    expect(digest).toContain('1 event listener(s)');
    expect(digest).toContain('Script-embedded text/content');
    expect(digest).toContain('全文在脚本里渲染');
    expect(digest).not.toContain('body{color:#222');
    expect(digest).not.toContain('<script>');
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

describe('code deliverable MIME & acceptance visibility', () => {
  it('classifies ESM and other source files as text so acceptance can inspect them', () => {
    expect(guessMimeType('ledger.mjs')).toContain('text/javascript');
    expect(guessMimeType('script.py')).toContain('text/');
    expect(guessMimeType('run.sh')).toContain('text/');
    expect(isTextDeliverableForAcceptance('application/octet-stream', 'ledger.mjs')).toBe(true);
    expect(isTextDeliverableForAcceptance('application/octet-stream', 'main.py')).toBe(true);
    expect(isTextDeliverableForAcceptance('text/javascript; charset=utf-8', 'ledger')).toBe(true);
    expect(isTextDeliverableForAcceptance('image/png', 'preview.png')).toBe(false);
  });

  describe('HTML acceptance digest entity boundary handling', () => {
    it('does not throw on out-of-range numeric character entities', () => {
      const html = '<main><h1>标题</h1><p>&#1114112; &#x110000; &#xD800; 有效 &#x4E2D;</p></main>';
      const digest = summarizeHtmlForAcceptance(html);
      expect(digest).toContain('标题');
      expect(digest).toContain('中');
    });
  });
});
