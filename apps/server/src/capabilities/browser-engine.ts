import { readFileSync, statSync } from 'node:fs';
import {
  AiloraError,
  MICRO_CARD_CSP,
  originFromUrl,
  redactBrowserSnapshotSecret,
  buildPrimaryBundleCsp,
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
  screenshot(options?: { readonly type?: 'png' | 'jpeg' }): Promise<Buffer>;
  on(event: 'download', listener: (download: PlaywrightDownload) => void): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'console', listener: (message: PlaywrightConsoleMessage) => void): void;
  on(
    event: 'requestfailed',
    listener: (request: { url(): string; failure(): { errorText?: string } | null }) => void,
  ): void;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};

interface PlaywrightLocator {
  count(): Promise<number>;
  first(): PlaywrightLocator;
  click(options?: { readonly timeout?: number }): Promise<void>;
  fill(value: string): Promise<void>;
  type(value: string): Promise<void>;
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
      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MICRO_CARD_CSP}"></head><body><script>window.__AILORA_BOARD_STATE__={};window.ailoraBoard={storage:{get:function(k,d){return d;},set:function(){},remove:function(){}},updateState:function(){},citeToChat:function(){}};</script>${html}</body></html>`;
      await page.setContent(doc, { waitUntil: 'domcontentloaded', timeout: 15_000 });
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
}
