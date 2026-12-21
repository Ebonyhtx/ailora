import { readFileSync, statSync } from 'node:fs';
import {
  AiloraError,
  MICRO_CARD_CSP,
  originFromUrl,
  redactBrowserSnapshotSecret,
  buildPrimaryBundleCsp,
  type BrowserArtifactVerificationInput,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserDownload,
  type BrowserSnapshot,
} from '@ailora/protocol';
import { guessMimeType } from '../config/workspace-fs.js';
import { extractSemanticDom, saveQuarantinedDownload } from './quarantine.js';

type PlaywrightPage = {
  goto(
    url: string,
    options?: { readonly waitUntil?: string; readonly timeout?: number },
  ): Promise<{ readonly status: () => number } | null>;
  setContent(
    html: string,
    options?: { readonly waitUntil?: string; readonly timeout?: number },
  ): Promise<void>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  innerText(selector?: string): Promise<string>;
  locator(selector: string): PlaywrightLocator;
  keyboard: { press(key: string): Promise<void>; insertText(text: string): Promise<void> };
  mouse: { wheel(deltaX: number, deltaY: number): Promise<void> };
  evaluate<R, Arg = undefined>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R>;
  screenshot(options?: {
    readonly type?: 'png' | 'jpeg';
    readonly fullPage?: boolean;
    readonly timeout?: number;
  }): Promise<Buffer>;
  waitForSelector(selector: string, options?: { readonly timeout?: number }): Promise<unknown>;
  reload(options?: { readonly timeout?: number }): Promise<unknown>;
  on(event: 'download', listener: (download: PlaywrightDownload) => void): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'console', listener: (message: PlaywrightConsoleMessage) => void): void;
  on(
    event: 'requestfailed',
    listener: (request: { url(): string; failure(): { errorText?: string } | null }) => void,
  ): void;
  on(event: 'response', listener: (response: { url(): string; status(): number }) => void): void;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};

interface PlaywrightLocator {
  count(): Promise<number>;
  first(): PlaywrightLocator;
  click(options?: { readonly timeout?: number }): Promise<void>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  type(value: string): Promise<void>;
  press(key: string, options?: { readonly timeout?: number }): Promise<void>;
  isVisible?(): Promise<boolean>;
  innerText?(): Promise<string>;
  textContent?(): Promise<string | null>;
}

type PlaywrightDownload = {
  suggestedFilename(): string;
  path(): Promise<string | null>;
  cancel(): Promise<void>;
};

type PlaywrightConsoleMessage = {
  type(): string;
  text(): string;
};

type PlaywrightRoute = {
  request(): { url(): string };
  fulfill(options: {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer;
  }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
};

type PlaywrightRouteHandler = (route: PlaywrightRoute) => Promise<void> | void;

type PlaywrightContext = {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
  route?(url: string, handler: PlaywrightRouteHandler): Promise<void>;
};

type PlaywrightBrowser = {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
};

export interface BrowserNavigateResult {
  readonly url: string;
  readonly title: string;
  readonly status: number;
  readonly snapshot: BrowserSnapshot;
}

class BrowserVerificationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserVerificationTimeoutError';
  }
}

class BrowserVerificationAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserVerificationAbortedError';
  }
}

function isBrowserVerificationDeadlineError(error: unknown): boolean {
  return (
    error instanceof BrowserVerificationTimeoutError ||
    error instanceof BrowserVerificationAbortedError
  );
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Low-level managed browser engine contract used by the orchestrator BrowserSessionManager.
 * Production uses `PlaywrightCdpBrowserEngine` connected to the isolated `ailora-browser`
 * sidecar; tests can inject a deterministic fake implementing this interface.
 */
export interface ManagedBrowserEngine {
  open(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly dataDir: string;
    readonly cdpUrl: string;
    /** Shared control token sent as `x-ailora-browser-token` to the sidecar CDP bridge. */
    readonly cdpToken?: string | undefined;
    readonly profileKey?: string | undefined;
    readonly allowedDomains?: readonly string[] | undefined;
    readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
    readonly onConnected?: (() => void) | undefined;
  }): Promise<void>;
  navigate(sessionId: string, url: string): Promise<BrowserNavigateResult>;
  snapshot(sessionId: string): Promise<BrowserSnapshot>;
  click(sessionId: string, selector: string): Promise<BrowserSnapshot>;
  type(sessionId: string, text: string, selector?: string): Promise<BrowserSnapshot>;
  preflightFillCredential?(sessionId: string, origin: string): Promise<void>;
  fillCredential?(
    sessionId: string,
    input: { readonly origin: string; readonly username: string; readonly secret: string },
  ): Promise<BrowserSnapshot>;
  scroll(sessionId: string, direction: 'up' | 'down' | 'top' | 'bottom'): Promise<BrowserSnapshot>;
  screenshot(sessionId: string): Promise<{ readonly data: Buffer; readonly mimeType: string }>;
  handback(sessionId: string): Promise<BrowserSnapshot>;
  close(sessionId: string): Promise<void>;
  verifyHtml?(sessionId: string, html: string): Promise<BrowserHtmlEngineVerification>;
  verifyBundle?(
    sessionId: string,
    input: BrowserBundleVerificationInput,
  ): Promise<BrowserHtmlEngineVerification>;
  verifyArtifact?(
    sessionId: string,
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult>;
}

export interface BrowserHtmlEngineVerification {
  readonly ok: boolean;
  readonly errors: string[];
  readonly warnings: string[];
  readonly interactive_count: number;
}

interface ActivePageSession {
  readonly browser: PlaywrightBrowser;
  readonly context: PlaywrightContext;
  readonly page: PlaywrightPage;
  readonly runId: string;
  readonly dataDir: string;
  readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
}

/**
 * Clean-room artifact verification CSP: single-file micro cards run inline script/style under the
 * same no-egress MICRO_CARD_CSP used by the live preview iframe; multi-file app bundles keep the
 * stricter `'self'` primary bundle CSP. Unknown surfaces default by file count (one file = card).
 */
export function resolveArtifactVerificationCsp(
  presentationSurface: 'micro_card' | 'app_bundle' | undefined,
  fileCount: number,
  verifyOrigin: string,
): string {
  const surface = presentationSurface ?? (fileCount === 1 ? 'micro_card' : 'app_bundle');
  return surface === 'micro_card' ? MICRO_CARD_CSP : buildPrimaryBundleCsp(verifyOrigin);
}

/**
 * Minimal BoardBridge-compatible bootstrap for isolated micro-card verification. The live
 * preview iframe injects `window.ailoraBoard`, `window.ailoraStorage` and
 * `window.__AILORA_BOARD_STATE__` before any app script runs; the worker smoke check and
 * Clean-Room Evaluator must provide the same startup surface or legitimate bridge-using apps
 * would fail with ReferenceError only in verification.
 */
const MICRO_CARD_BRIDGE_BOOTSTRAP = `<script>(function () {
  var stateStore = {};
  function clone(o) { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return {}; } }
  var storageApi = Object.freeze({
    get: function (k, f) {
      var key = String(k || '');
      if (!key) return f === undefined ? null : f;
      return Object.prototype.hasOwnProperty.call(stateStore, key)
        ? stateStore[key]
        : (f === undefined ? null : f);
    },
    set: function (k, v) {
      var key = String(k || '').slice(0, 180);
      if (key) stateStore[key] = v;
    },
    remove: function (k) { delete stateStore[String(k || '')]; },
    clear: function () {
      for (var p in stateStore) {
        if (Object.prototype.hasOwnProperty.call(stateStore, p)) delete stateStore[p];
      }
    },
    keys: function () { return Object.keys(stateStore); },
    all: function () { return clone(stateStore); }
  });
  var LS_PREFIX = '__ls:';
  var lsShim = {
    get length() {
      return Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; }).length;
    },
    key: function (index) {
      var lsKeys = Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; });
      var rawKey = lsKeys[index];
      return typeof rawKey === 'string' ? rawKey.slice(LS_PREFIX.length) : null;
    },
    getItem: function (k) {
      var key = LS_PREFIX + String(k);
      if (!Object.prototype.hasOwnProperty.call(stateStore, key)) return null;
      var val = stateStore[key];
      return val === undefined || val === null ? null : String(val);
    },
    setItem: function (k, v) { storageApi.set(LS_PREFIX + String(k), String(v)); },
    removeItem: function (k) { storageApi.remove(LS_PREFIX + String(k)); },
    clear: function () {
      var toDelete = Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; });
      toDelete.forEach(function (k) { storageApi.remove(k); });
    }
  };
  try {
    var nativeLs = window.localStorage;
    nativeLs.setItem('__ailora_probe__', '1');
    nativeLs.removeItem('__ailora_probe__');
  } catch (e) {
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        enumerable: true,
        get: function () { return lsShim; }
      });
    } catch (e2) {}
  }
  window.__AILORA_BOARD_STATE__ = stateStore;
  window.ailoraStorage = lsShim;
  window.ailoraBoard = Object.freeze({
    theme: 'cotton-paper',
    actions: Object.freeze([]),
    get state() { return clone(stateStore); },
    getState: function () { return clone(stateStore); },
    storage: storageApi,
    emitAction: function () {},
    triggerAction: function () { return false; },
    updateState: function (patch) {
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
        for (var pk in patch) {
          if (Object.prototype.hasOwnProperty.call(patch, pk)) stateStore[pk] = patch[pk];
        }
      }
    },
    citeToChat: function () {}
  });
})();</script>`;

function injectMicroCardBridge(html: string): string {
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}${MICRO_CARD_BRIDGE_BOOTSTRAP}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(
      /<html\b[^>]*>/i,
      (match) => `${match}<head>${MICRO_CARD_BRIDGE_BOOTSTRAP}</head>`,
    );
  }
  if (/<!doctype[^>]*>/i.test(html)) {
    return html.replace(/<!doctype[^>]*>/i, (match) => `${match}${MICRO_CARD_BRIDGE_BOOTSTRAP}`);
  }
  return `${MICRO_CARD_BRIDGE_BOOTSTRAP}${html}`;
}

const LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|auth|sso|account\/login)(?:\/|$|\?)/i;
const PAYMENT_URL_RE = /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i;
const PAYMENT_TEXT_RE =
  /(?:place\s+order|pay\s+now|complete\s+purchase|buy\s+now|确认支付|立即支付|去结算|提交订单|付款)/i;
const CAPTCHA_SELECTOR =
  'iframe[src*="captcha" i], .captcha, #captcha, [data-captcha], [class*="captcha" i], [id*="captcha" i]';

function extractPaymentAmountUsd(text: string): number | undefined {
  const usd = /(?:\$|USD\s*)(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i.exec(text);
  if (usd?.[1]) {
    const value = Number(usd[1].replaceAll(',', ''));
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/**
 * Playwright + Chromium CDP engine bound to the isolated browser sidecar.
 * Core never launches Chromium in-process; CDP is only reachable over the loopback/internal
 * network, and all downloads are validated into per-run quarantine.
 */
export class PlaywrightCdpBrowserEngine implements ManagedBrowserEngine {
  private readonly sessions = new Map<string, ActivePageSession>();

  async open(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly dataDir: string;
    readonly cdpUrl: string;
    /** Shared control token sent as `x-ailora-browser-token` to the sidecar CDP bridge. */
    readonly cdpToken?: string | undefined;
    readonly profileKey?: string | undefined;
    readonly allowedDomains?: readonly string[] | undefined;
    readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
    readonly onConnected?: (() => void) | undefined;
  }): Promise<void> {
    if (!input.cdpUrl) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser sidecar CDP URL is not configured',
      );
    }
    const pw = await import('playwright-core');
    const cdpHeaders = input.cdpToken ? { 'x-ailora-browser-token': input.cdpToken } : undefined;
    const browser = (await pw.chromium.connectOverCDP(
      input.cdpUrl,
      cdpHeaders ? { headers: cdpHeaders } : undefined,
    )) as unknown as PlaywrightBrowser;
    // CDP is connected from here on: context/page crashes are real browser failures, not
    // sidecar unavailability.
    input.onConnected?.();
    let context: PlaywrightContext | null = null;
    try {
      context = await browser.newContext({
        acceptDownloads: true,
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      page.on('download', (download) => {
        void this.handleDownload(input.sessionId, download);
      });
      this.sessions.set(input.sessionId, {
        browser,
        context,
        page,
        runId: input.runId,
        dataDir: input.dataDir,
        ...(input.onDownload ? { onDownload: input.onDownload } : {}),
      });
    } catch (err) {
      await context?.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      throw err;
    }
  }

  private requireSession(sessionId: string): ActivePageSession {
    const active = this.sessions.get(sessionId);
    if (!active) {
      throw new AiloraError('ERR_NOT_FOUND', `Managed browser session "${sessionId}" is not open`);
    }
    return active;
  }

  private async handleDownload(sessionId: string, download: PlaywrightDownload): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active) {
      await download.cancel().catch(() => undefined);
      return;
    }
    try {
      const localPath = await download.path();
      if (!localPath) throw new Error('download path unavailable');
      const st = statSync(localPath);
      const filename = download.suggestedFilename() || 'download.bin';
      const mimeType = guessMimeType(filename);
      const content = readFileSync(localPath);
      if (st.size !== content.length) throw new Error('download size mismatch');
      const saved = saveQuarantinedDownload({
        dataDir: active.dataDir,
        runId: active.runId,
        filename,
        mimeType,
        content,
      });
      active.onDownload?.(saved);
    } catch {
      await download.cancel().catch(() => undefined);
    }
  }

  async navigate(sessionId: string, url: string): Promise<BrowserNavigateResult> {
    const active = this.requireSession(sessionId);
    const response = await active.page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    const status = response?.status() ?? 200;
    if (status === 429) {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        `Browser hard-stopped on HTTP 429 at ${active.page.url()}; no retry/bypass is permitted`,
        { retryable: false, httpStatus: 429, details: { status, hard_stop: true } },
      );
    }
    const snapshot = await this.snapshot(sessionId);
    return {
      url: snapshot.url,
      title: snapshot.title,
      status,
      snapshot,
    };
  }

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const page = active.page;
    const url = page.url();
    const title = await page.title();
    const html = await page.content();
    const text = extractSemanticDom(html, url);
    const visibleText = (await page.innerText('body').catch(() => '')) || '';
    const passwordInputs = await page
      .locator('input[type="password"]')
      .count()
      .catch(() => 0);
    const captchaCount = await page
      .locator(CAPTCHA_SELECTOR)
      .count()
      .catch(() => 0);
    const looksLikePayment =
      PAYMENT_URL_RE.test(url) ||
      PAYMENT_TEXT_RE.test(visibleText.slice(0, 12_000)) ||
      PAYMENT_TEXT_RE.test(title);
    const host = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return '';
      }
    })();
    const paymentMerchant = looksLikePayment ? title.trim().slice(0, 120) || host : undefined;
    const paymentAmountUsd = looksLikePayment
      ? extractPaymentAmountUsd(`${title} ${visibleText.slice(0, 4000)}`)
      : undefined;
    return {
      url,
      title,
      text,
      is_login_page:
        LOGIN_PATH_RE.test(url) ||
        passwordInputs > 0 ||
        /(?:sign in|log in|登录|登入)/i.test(title),
      has_captcha:
        captchaCount > 0 ||
        /captcha|verify you are human|验证码|安全验证|人机验证/i.test(
          `${title} ${visibleText.slice(0, 2000)}`,
        ),
      looks_like_payment: looksLikePayment,
      ...(paymentMerchant ? { payment_merchant: paymentMerchant } : {}),
      ...(paymentAmountUsd !== undefined ? { payment_amount_usd: paymentAmountUsd } : {}),
    };
  }

  async click(sessionId: string, selector: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    await active.page.locator(selector).click({ timeout: 10_000 });
    return this.snapshot(sessionId);
  }

  async type(sessionId: string, text: string, selector?: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    if (selector) {
      const locator = active.page.locator(selector);
      await locator.fill(text);
    } else {
      await active.page.keyboard.insertText(text);
    }
    return this.snapshot(sessionId);
  }

  private assertFillPageOrigin(page: PlaywrightPage, origin: string): void {
    const currentOrigin = originFromUrl(page.url());
    if (!currentOrigin || currentOrigin !== origin) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Credential autofill refused: the page origin changed or does not match',
      );
    }
  }

  async preflightFillCredential(sessionId: string, origin: string): Promise<void> {
    const active = this.requireSession(sessionId);
    this.assertFillPageOrigin(active.page, origin);
    const captchaCount = await active.page
      .locator(CAPTCHA_SELECTOR)
      .count()
      .catch(() => 0);
    if (captchaCount > 0) {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        'CAPTCHA is present on the current page; credential autofill needs user takeover',
      );
    }
    const title = await active.page.title().catch(() => '');
    const bodyText = ((await active.page.innerText('body').catch(() => '')) || '').slice(0, 2000);
    if (/captcha|verify you are human|验证码|安全验证|人机验证/i.test(`${title} ${bodyText}`)) {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        'CAPTCHA is present on the current page; credential autofill needs user takeover',
      );
    }
    const passwordInputs = active.page.locator('input[type="password"]');
    if ((await passwordInputs.count()) < 1) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'No password field was found on the current page for credential autofill',
      );
    }
  }

  async fillCredential(
    sessionId: string,
    input: { readonly origin: string; readonly username: string; readonly secret: string },
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const page = active.page;
    const assertExactOrigin = (): void => this.assertFillPageOrigin(page, input.origin);
    await this.preflightFillCredential(sessionId, input.origin);
    if (input.username.trim()) {
      const usernameInputs = page.locator(
        [
          'input[autocomplete="username"]',
          'input[type="email"]',
          'input[name*="user" i]',
          'input[name*="email" i]',
          'input[id*="user" i]',
          'input[id*="email" i]',
          'input[name*="login" i]',
          'input[name*="account" i]',
        ].join(', '),
      );
      if ((await usernameInputs.count()) > 0) {
        assertExactOrigin();
        await usernameInputs.first().fill(input.username);
        assertExactOrigin();
      }
    }
    // The password assignment runs inside one main-frame page task with its own exact-origin
    // check, so a navigation between preflight and fill cannot deliver the secret to another
    // origin; the synchronous check immediately before and the post-check cover the rest.
    assertExactOrigin();
    const outcome = await page.evaluate(
      ({ expectedOrigin, value }) => {
        const globals = globalThis as unknown as {
          readonly top: unknown;
          readonly self: unknown;
          readonly location: { readonly origin: string };
          readonly document: { querySelector(selector: string): unknown };
          readonly Event: new (type: string, init?: { readonly bubbles?: boolean }) => unknown;
        };
        if (globals.top !== globals.self) {
          return { ok: false as const, reason: 'iframe' as const };
        }
        if (globals.location.origin !== expectedOrigin) {
          return { ok: false as const, reason: 'origin' as const };
        }
        const password = globals.document.querySelector('input[type="password"]') as {
          value?: unknown;
          dispatchEvent?: (event: unknown) => void;
        } | null;
        if (!password) return { ok: false as const, reason: 'missing' as const };
        const descriptor = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(password) ?? {},
          'value',
        );
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(password, value);
        } else {
          password.value = value;
        }
        password.dispatchEvent?.(new globals.Event('input', { bubbles: true }));
        password.dispatchEvent?.(new globals.Event('change', { bubbles: true }));
        return { ok: true as const };
      },
      { expectedOrigin: input.origin, value: input.secret },
    );
    if (!outcome.ok) {
      if (outcome.reason === 'iframe' || outcome.reason === 'origin') {
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          'Credential autofill refused: the page origin changed or does not match',
        );
      }
      throw new AiloraError(
        'ERR_VALIDATION',
        'No password field was found on the current page for credential autofill',
      );
    }
    assertExactOrigin();
    const snapshot = await this.snapshot(sessionId);
    return redactBrowserSnapshotSecret(snapshot, input.secret);
  }

  async scroll(
    sessionId: string,
    direction: 'up' | 'down' | 'top' | 'bottom',
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    if (direction === 'top' || direction === 'bottom') {
      await active.page.keyboard.press(direction === 'top' ? 'Home' : 'End');
    } else {
      await active.page.mouse.wheel(0, direction === 'down' ? 600 : -600);
    }
    return this.snapshot(sessionId);
  }

  async screenshot(
    sessionId: string,
  ): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
    const active = this.requireSession(sessionId);
    const data = await active.page.screenshot({ type: 'png' });
    return { data, mimeType: 'image/png' };
  }

  async handback(sessionId: string): Promise<BrowserSnapshot> {
    // On handback the agent re-reads the page state rather than trusting cached snapshot.
    return this.snapshot(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active) return;
    this.sessions.delete(sessionId);
    await active.context.close().catch(() => undefined);
    await active.browser.close().catch(() => undefined);
  }

  async verifyHtml(sessionId: string, html: string): Promise<BrowserHtmlEngineVerification> {
    const active = this.requireSession(sessionId);
    const page = await active.context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const warnings: string[] = [];
    const onPageError = (error: Error): void => {
      errors.push(error.message || 'Uncaught page error');
    };
    const onConsole = (message: PlaywrightConsoleMessage): void => {
      if (message.type() === 'error') errors.push(message.text());
    };
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    try {
      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MICRO_CARD_CSP}">${MICRO_CARD_BRIDGE_BOOTSTRAP}</head><body>${html}</body></html>`;
      await page.setContent(doc, { waitUntil: 'load', timeout: 15_000 });
      // Let deferred initializers and microtasks run so startup crashes (for example a
      // render() call after `cur = -1` that throws before marking the first page active) are
      // captured as real page errors instead of slipping through static-only syntax checks.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const interactiveCount = await page.locator('button, input, select').count();
      if (interactiveCount === 0) {
        warnings.push('No interactive button/input elements detected in DOM.');
      }
      return {
        ok: errors.length === 0,
        errors,
        warnings,
        interactive_count: interactiveCount,
      };
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Verifies a multi-file app bundle in the managed browser without exposing core filesystem
   * paths: a synthetic same-origin URL space is fulfilled by route interception so real ESM,
   * relative fetch, WASM, and Worker execution all run under the primary bundle CSP.
   */
  async verifyBundle(
    sessionId: string,
    input: BrowserBundleVerificationInput,
  ): Promise<BrowserHtmlEngineVerification> {
    const active = this.requireSession(sessionId);
    if (typeof active.context.route !== 'function') {
      return {
        ok: false,
        errors: ['Bundle browser verification unavailable: route interception is unsupported'],
        warnings: [],
        interactive_count: 0,
      };
    }
    const verifyOrigin = 'http://bundle.verify.ailora.invalid';
    const filesByPath = new Map(
      input.files.map((file) => [file.path.split('/').filter(Boolean).join('/'), file] as const),
    );
    const page = await active.context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const warnings: string[] = [];
    page.on('pageerror', (error) => {
      errors.push(error.message || 'Uncaught page error');
    });
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('requestfailed', (request) => {
      const failure = request.failure();
      errors.push(
        `Request failed: ${request.url()}${failure?.errorText ? ` (${failure.errorText})` : ''}`,
      );
    });
    const csp = buildPrimaryBundleCsp(verifyOrigin);
    await active.context.route('**/*', async (route) => {
      const rawUrl = route.request().url();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        await route.abort('failed');
        return;
      }
      if (parsed.origin !== verifyOrigin) {
        await route.abort('blockedbyclient');
        return;
      }
      if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
        await route.abort('blockedbyclient');
        return;
      }
      let relPath: string;
      try {
        relPath =
          parsed.pathname === '/' ? input.entry : decodeURIComponent(parsed.pathname.slice(1));
      } catch {
        await route.fulfill({ status: 400, body: 'Bad Request' });
        return;
      }
      const file = filesByPath.get(relPath);
      if (!file) {
        errors.push(`Missing bundle asset: /${relPath}`);
        await route.fulfill({ status: 404, body: 'Not Found' });
        return;
      }
      const mime =
        file.mime_type.startsWith('text/javascript') ||
        file.mime_type.startsWith('application/javascript')
          ? 'text/javascript; charset=utf-8'
          : file.mime_type;
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': mime,
          'content-security-policy': csp,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
        body: Buffer.from(file.bytes),
      });
    });
    try {
      await page.goto(`${verifyOrigin}/${encodeURI(input.entry).replace(/#/g, '%23')}`, {
        waitUntil: 'load',
        timeout: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const interactiveCount = await page.locator('button, input, select').count();
      if (interactiveCount === 0) {
        warnings.push('No interactive button/input elements detected in DOM.');
      }
      return {
        ok: errors.length === 0,
        errors,
        warnings,
        interactive_count: interactiveCount,
      };
    } catch (err) {
      errors.push(
        `Bundle navigation failed: ${err instanceof Error && err.message ? err.message : 'unknown error'}`,
      );
      return { ok: false, errors, warnings, interactive_count: 0 };
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * ADR-0069 Phase 3 Clean-Room Evaluator browser primitive. Opens a fresh isolated
   * BrowserContext (no user cookies/storage/extensions), serves only the frozen artifact
   * snapshot from a synthetic origin through route interception, aborts every non-synthetic
   * request (no egress), executes bounded steps and captures structured evidence.
   */
  async verifyArtifact(
    sessionId: string,
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult> {
    const active = this.requireSession(sessionId);
    const verifyOrigin = 'http://artifact.verify.ailora.invalid';
    const filesByPath = new Map(
      input.files.map((file) => [file.path.split('/').filter(Boolean).join('/'), file] as const),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: { url: string; status?: number }[] = [];
    const screenshots: { readonly data: Uint8Array; readonly mime_type: string }[] = [];
    const findings: string[] = [];
    const stepResults: Array<{
      readonly step: number;
      readonly action: string;
      readonly ok: boolean;
      readonly detail: string;
    }> = [];
    let assertionsOk = true;
    let page: PlaywrightPage | null = null;
    let context: PlaywrightContext | null = null;
    try {
      context = await active.browser.newContext({
        acceptDownloads: false,
        serviceWorkers: 'block',
        viewport: input.viewport ?? { width: 1280, height: 800 },
      });
      page = await context.newPage();
      page.setDefaultTimeout(15_000);
      page.on('pageerror', (error) => {
        pageErrors.push((error.message || 'Uncaught page error').slice(0, 300));
      });
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300));
      });
      page.on('requestfailed', (request) => {
        failedRequests.push({ url: request.url().slice(0, 500) });
      });
      page.on('response', (response) => {
        if (response.status() >= 400) {
          failedRequests.push({ url: response.url().slice(0, 500), status: response.status() });
        }
      });
      if (typeof context.route !== 'function') {
        return {
          ok: false,
          verifiable: false,
          url: '',
          title: '',
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          screenshots: [],
          findings: [],
          unavailable_reason: 'browser_unavailable',
          error: 'Artifact browser verification unavailable: route interception is unsupported',
        };
      }
      const artifactSurface =
        input.presentation_surface ?? (input.files.length === 1 ? 'micro_card' : 'app_bundle');
      const normalizedEntry = input.entry.replace(/^\/+/, '');
      const csp = resolveArtifactVerificationCsp(
        input.presentation_surface,
        input.files.length,
        verifyOrigin,
      );
      await context.route('**/*', async (route) => {
        const rawUrl = route.request().url();
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          await route.abort('failed');
          return;
        }
        if (parsed.origin !== verifyOrigin) {
          failedRequests.push({ url: rawUrl.slice(0, 500) });
          await route.abort('blockedbyclient');
          return;
        }
        if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
          failedRequests.push({ url: rawUrl.slice(0, 500), status: 403 });
          await route.abort('blockedbyclient');
          return;
        }
        let relPath: string;
        try {
          relPath =
            parsed.pathname === '/'
              ? normalizedEntry
              : decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        } catch {
          await route.fulfill({ status: 400, body: 'Bad Request' });
          return;
        }
        const file = filesByPath.get(relPath);
        if (!file) {
          failedRequests.push({ url: rawUrl.slice(0, 500), status: 404 });
          await route.fulfill({ status: 404, body: 'Not Found' });
          return;
        }
        const mime = file.mime_type.startsWith('text/javascript')
          ? 'text/javascript; charset=utf-8'
          : file.mime_type;
        const rawBody = Buffer.from(file.bytes);
        const body =
          artifactSurface === 'micro_card' && relPath === normalizedEntry && mime.includes('html')
            ? Buffer.from(injectMicroCardBridge(rawBody.toString('utf8')), 'utf8')
            : rawBody;
        await route.fulfill({
          status: 200,
          headers: {
            'content-type': mime,
            'content-security-policy': csp,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
          body,
        });
      });
      const overallTimeout = Math.min(Math.max(input.timeout_ms ?? 60_000, 1000), 90_000);
      // Navigation, settling, steps, final evaluation and screenshots all share one overall
      // verification deadline; timeout accounting starts before the initial page load.
      const verificationDeadlineAt = Date.now() + overallTimeout;
      const remainingVerificationBudgetMs = (): number =>
        Math.max(1, verificationDeadlineAt - Date.now());
      const verificationAbortSignal = input.abortSignal;
      // Race every non-timeout-bounded Playwright call (evaluate/count/title/etc.) against the
      // shared deadline and the evaluator abort signal so a hung page cannot stall verification.
      // The guarded promise consumes late rejections to avoid unhandled rejections.
      const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
        if (verificationAbortSignal?.aborted) {
          throw new BrowserVerificationAbortedError('Browser verification cancelled.');
        }
        const guarded = Promise.resolve()
          .then(operation)
          .then(
            (value) => ({ kind: 'ok' as const, value }),
            (error: unknown) => ({ kind: 'error' as const, error }),
          );
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
          const outcome = await Promise.race([
            guarded,
            new Promise<{ readonly kind: 'timeout' } | { readonly kind: 'aborted' }>((resolve) => {
              timer = setTimeout(
                () => resolve({ kind: 'timeout' }),
                remainingVerificationBudgetMs(),
              );
              if (verificationAbortSignal) {
                onAbort = () => resolve({ kind: 'aborted' });
                if (verificationAbortSignal.aborted) onAbort();
                else verificationAbortSignal.addEventListener('abort', onAbort, { once: true });
              }
            }),
          ]);
          if (outcome.kind === 'timeout') {
            throw new BrowserVerificationTimeoutError(
              `Browser verification exceeded its ${overallTimeout} ms deadline.`,
            );
          }
          if (outcome.kind === 'aborted') {
            throw new BrowserVerificationAbortedError('Browser verification cancelled.');
          }
          if (outcome.kind === 'error') throw outcome.error;
          return outcome.value;
        } finally {
          if (timer) clearTimeout(timer);
          if (verificationAbortSignal && onAbort) {
            verificationAbortSignal.removeEventListener('abort', onAbort);
          }
        }
      };
      const tolerateNonDeadline = async <T>(
        operation: () => Promise<T>,
        fallback: T,
      ): Promise<T> => {
        try {
          return await bounded(operation);
        } catch (error) {
          if (isBrowserVerificationDeadlineError(error)) throw error;
          return fallback;
        }
      };
      page.setDefaultTimeout(Math.min(overallTimeout, 30_000));
      // Wait for CSS transitions / animated page swaps to finish so action screenshots are not
      // captured mid-transition and mistaken for layout defects. The settle wait is capped by the
      // remaining overall verification budget.
      const settleVisual = async (): Promise<void> => {
        const settleBudgetMs = remainingVerificationBudgetMs();
        const maxAnimationWaitMs = Math.min(900, Math.max(1, settleBudgetMs - 120));
        try {
          await bounded(() =>
            page!.evaluate(async (maxAnimWait: number) => {
              const g = globalThis as unknown as {
                readonly requestAnimationFrame?: (cb: () => void) => number;
                readonly document?: {
                  getAnimations?: () => Array<{
                    readonly finished?: Promise<unknown>;
                  }>;
                };
                readonly setTimeout: (cb: () => void, ms: number) => number;
              };
              if (typeof g.requestAnimationFrame === 'function') {
                await new Promise<void>((resolve) => g.requestAnimationFrame!(() => resolve()));
              }
              const anims = g.document?.getAnimations?.() ?? [];
              if (anims.length > 0) {
                await Promise.race([
                  Promise.all(
                    anims.map((anim) => anim.finished?.catch(() => undefined) ?? Promise.resolve()),
                  ),
                  new Promise<void>((resolve) => g.setTimeout(resolve, maxAnimWait)),
                ]);
              }
              if (typeof g.requestAnimationFrame === 'function') {
                await new Promise<void>((resolve) => g.requestAnimationFrame!(() => resolve()));
              }
            }, maxAnimationWaitMs),
          );
        } catch (error) {
          if (isBrowserVerificationDeadlineError(error)) throw error;
          // Fall back to a bounded wall-clock settle below when evaluation is unavailable.
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(120, remainingVerificationBudgetMs())),
        );
      };
      await bounded(() =>
        page!.goto(`${verifyOrigin}/${encodeURI(normalizedEntry).replace(/#/g, '%23')}`, {
          waitUntil: 'load',
          timeout: remainingVerificationBudgetMs(),
        }),
      );
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(300, remainingVerificationBudgetMs())),
      );
      const remainingStepBudgetMs = remainingVerificationBudgetMs;
      for (const [index, step] of (input.steps ?? []).entries()) {
        // Playwright treats timeout 0 as unlimited; clamp at 1 ms and cap by the remaining
        // verification budget so malformed timeout values can never hang the evaluator.
        const stepTimeout =
          step.timeout_ms !== undefined
            ? Math.max(1, Math.min(step.timeout_ms, 30_000))
            : undefined;
        // Actions on a locally served frozen snapshot resolve immediately; cap the default wait
        // so a guessed/nonexistent selector fails fast with actionable evidence instead of
        // stalling the evaluator for the full page timeout.
        const actionTimeout = Math.min(
          stepTimeout ?? Math.min(overallTimeout, 5_000),
          remainingStepBudgetMs(),
        );
        if (step.action === 'wait_for') {
          if (!step.selector) {
            const detail = `step ${index + 1}: wait_for requires selector`;
            findings.push(detail);
            assertionsOk = false;
            stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
            continue;
          }
          const selector = step.selector;
          await bounded(() => page!.waitForSelector(selector, { timeout: actionTimeout }));
          await settleVisual();
        } else if (step.action === 'click') {
          if (!step.selector) {
            const detail = `step ${index + 1}: click requires selector`;
            findings.push(detail);
            assertionsOk = false;
            stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
            continue;
          }
          const selector = step.selector;
          await bounded(() => page!.locator(selector).first().click({ timeout: actionTimeout }));
          await settleVisual();
        } else if (step.action === 'fill') {
          if (!step.selector) {
            const detail = `step ${index + 1}: fill requires selector`;
            findings.push(detail);
            assertionsOk = false;
            stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
            continue;
          }
          const selector = step.selector;
          await bounded(() =>
            page!
              .locator(selector)
              .first()
              .fill(step.text ?? '', { timeout: actionTimeout }),
          );
          await settleVisual();
        } else if (step.action === 'press') {
          const key = step.text && step.text.length > 0 ? step.text : 'Enter';
          const selector = step.selector;
          if (selector) {
            await bounded(() =>
              page!.locator(selector).first().press(key, { timeout: actionTimeout }),
            );
          } else {
            await bounded(() => page!.keyboard.press(key));
          }
          await settleVisual();
        } else if (step.action === 'screenshot') {
          await settleVisual();
          const shot = await bounded(() =>
            page!.screenshot({
              type: 'png',
              ...(input.full_page ? { fullPage: true } : {}),
              timeout: remainingVerificationBudgetMs(),
            }),
          );
          screenshots.push({ data: shot, mime_type: 'image/png' });
        } else if (step.action === 'reload') {
          await bounded(() => page!.reload({ timeout: actionTimeout }));
          await settleVisual();
        } else if (
          step.action === 'assert_visible' ||
          step.action === 'assert_hidden' ||
          step.action === 'assert_text' ||
          step.action === 'assert_not_text'
        ) {
          if (
            (step.action === 'assert_visible' || step.action === 'assert_hidden') &&
            !step.selector
          ) {
            const detail = `step ${index + 1}: ${step.action} requires selector`;
            findings.push(detail);
            assertionsOk = false;
            stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
            continue;
          }
          if ((step.action === 'assert_text' || step.action === 'assert_not_text') && !step.text) {
            const detail = `step ${index + 1}: ${step.action} requires text`;
            findings.push(detail);
            assertionsOk = false;
            stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
            continue;
          }
          // Use the same Playwright locator engine as click/fill/wait_for so CSS selectors and
          // Playwright text selectors (`:has-text(...)`, `text=...`, `role=...`) behave
          // consistently. Using `document.querySelector` here made valid Playwright selectors
          // look like missing elements and caused evaluators to loop on false failures.
          // Assertions also poll briefly for asynchronous DOM swaps (apps often update after a
          // short JS timer or transition) instead of treating the immediate pre-swap state as a
          // permanent defect; a genuinely unmet assertion still fails deterministically.
          const selector = step.selector ?? 'body';
          const assertionWaitMs = Math.min(stepTimeout ?? 800, 30_000, remainingStepBudgetMs());
          const assertionDeadline = Date.now() + assertionWaitMs;
          let state: { exists: boolean; visible: boolean; text: string } = {
            exists: false,
            visible: false,
            text: '',
          };
          let ok = false;
          let stateError: string | null = null;
          while (true) {
            stateError = null;
            try {
              const matches = page.locator(selector);
              const count = await bounded(() => matches.count());
              if (count > 0) {
                const target = matches.first();
                const visible =
                  typeof target.isVisible === 'function'
                    ? await tolerateNonDeadline(() => target.isVisible!(), false)
                    : false;
                let rawText = '';
                if (typeof target.innerText === 'function') {
                  rawText = await tolerateNonDeadline(() => target.innerText!(), '');
                } else if (typeof target.textContent === 'function') {
                  rawText = (await tolerateNonDeadline(() => target.textContent!(), null)) ?? '';
                }
                state = {
                  exists: true,
                  visible,
                  text: String(rawText).replace(/\s+/g, ' ').trim().slice(0, 4000),
                };
              } else {
                state = { exists: false, visible: false, text: '' };
              }
              if (step.action === 'assert_visible') ok = state.exists && state.visible;
              else if (step.action === 'assert_hidden') ok = !state.exists || !state.visible;
              else if (step.action === 'assert_text') {
                ok = state.exists && state.text.includes(step.text ?? '');
              } else {
                ok = !state.exists || !state.text.includes(step.text ?? '');
              }
            } catch (error) {
              if (isBrowserVerificationDeadlineError(error)) throw error;
              stateError = error instanceof Error ? error.message : 'invalid selector';
              ok = false;
            }
            if (ok || Date.now() >= assertionDeadline) break;
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          const detail = ok
            ? 'ok'
            : stateError
              ? `${step.action} failed (selector=${selector}: ${stateError.slice(0, 160)})`
              : `${step.action} failed (selector=${selector}, exists=${state.exists}, visible=${state.visible}, text=${JSON.stringify(state.text.slice(0, 160))})`;
          stepResults.push({ step: index + 1, action: step.action, ok, detail });
          if (!ok) {
            assertionsOk = false;
            findings.push(`step ${index + 1}: ${detail}`);
          }
        }
      }
      await settleVisual();
      const layout = await tolerateNonDeadline(
        () =>
          page!.evaluate(() => {
            const g = globalThis as unknown as {
              readonly innerWidth: number;
              readonly innerHeight: number;
              readonly document: {
                readonly documentElement: {
                  readonly scrollWidth: number;
                  readonly scrollHeight: number;
                };
              };
            };
            const root = g.document.documentElement;
            const overflowX = Math.max(0, root.scrollWidth - g.innerWidth);
            return {
              viewport_width: Math.round(g.innerWidth),
              viewport_height: Math.round(g.innerHeight),
              scroll_width: Math.round(root.scrollWidth),
              scroll_height: Math.round(root.scrollHeight),
              horizontal_overflow: overflowX > 1,
              overflow_x: Math.round(overflowX),
            };
          }),
        undefined,
      );
      const finalShot = await bounded(() =>
        page!.screenshot({
          type: 'png',
          ...(input.full_page ? { fullPage: true } : {}),
          timeout: remainingVerificationBudgetMs(),
        }),
      );
      screenshots.push({ data: finalShot, mime_type: 'image/png' });
      const title = await tolerateNonDeadline(() => page!.title(), '');
      const pageExcerpt = (
        await tolerateNonDeadline(
          () =>
            page!.evaluate(() => {
              const g = globalThis as unknown as {
                readonly document: {
                  readonly body?: { readonly innerText?: string; readonly textContent?: string };
                };
              };
              return String(g.document.body?.innerText ?? g.document.body?.textContent ?? '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 240);
            }),
          '',
        )
      ).slice(0, 240);
      const interactiveCount = await bounded(() => page!.locator('button, input, select').count());
      if (interactiveCount === 0) {
        findings.push('No interactive button/input elements detected in DOM.');
      }
      if (layout?.horizontal_overflow) {
        findings.push(
          `Horizontal overflow detected: scrollWidth ${layout.scroll_width}px > viewport ${layout.viewport_width}px.`,
        );
      }
      const dedupedFailed: { url: string; status?: number }[] = [];
      const seenFailed = new Set<string>();
      for (const request of failedRequests) {
        const key = `${request.url}|${request.status ?? ''}`;
        if (seenFailed.has(key)) continue;
        seenFailed.add(key);
        dedupedFailed.push(request);
      }
      return {
        ok:
          assertionsOk &&
          pageErrors.length === 0 &&
          consoleErrors.length === 0 &&
          dedupedFailed.length === 0 &&
          !layout?.horizontal_overflow,
        verifiable: true,
        url: page.url(),
        title,
        console_errors: consoleErrors,
        page_errors: pageErrors,
        failed_requests: dedupedFailed,
        screenshots,
        findings,
        ...(stepResults.length > 0 ? { step_results: stepResults } : {}),
        ...(pageExcerpt ? { page_excerpt: pageExcerpt } : {}),
        ...(layout ? { layout } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        verifiable: true,
        url: page ? page.url() : '',
        title: '',
        console_errors: consoleErrors,
        page_errors: [
          ...pageErrors,
          err instanceof Error && err.message
            ? err.message
            : 'artifact browser verification failed',
        ],
        failed_requests: failedRequests,
        screenshots,
        findings,
      };
    } finally {
      // A page stuck in an infinite JS loop can also stall close(); bound cleanup so timeout
      // evidence is returned promptly while context closure tears down the hung page.
      await settleWithin(page?.close().catch(() => undefined) ?? Promise.resolve(), 1_500);
      await settleWithin(context?.close().catch(() => undefined) ?? Promise.resolve(), 1_500);
    }
  }
}
