import {
  AiloraError,
  originFromUrl,
  redactBrowserSnapshotSecret,
  type BrowserActionEffectReport,
  type BrowserSnapshot,
  type BrowserTabInfo,
} from '@ailora/protocol';
import { extractSemanticDom } from '../quarantine.js';
import {
  ALL_STRUCTURED_EFFECTS,
  CAPTCHA_SELECTOR,
  MAX_ARIA_SNAPSHOT_CHARS,
  type ActivePageSession,
  type BrowserActionGuardOptions,
  type BrowserNavigateResult,
  type BrowserTargetSpec,
  type PlaywrightLocator,
  type PlaywrightPage,
} from './types.js';

const LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|auth|sso|account\/login)(?:\/|$|\?)/i;
const PAYMENT_URL_RE = /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i;
const PAYMENT_TEXT_RE =
  /(?:place\s+order|pay\s+now|complete\s+purchase|buy\s+now|确认支付|立即支付|去结算|提交订单|付款)/i;

const PAYMENT_AMOUNT_CONTEXT_WEIGHTS: readonly (readonly [RegExp, number])[] = [
  [
    /\b(?:grand\s+total|amount\s+due|balance\s+due)\b|订单金额|支付金额|合计|总计|总额|应付|实付/gi,
    4,
  ],
  [/\btotal\b|总价/gi, 3],
  [/\b(?:pay(?:ment)?|amount|due)\b|金额/gi, 2],
  [/\bsubtotal\b|小计/gi, 1],
];
const PAYMENT_AMOUNT_NUMBER = String.raw`(?<![\d.,])(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!\d)(?!,\d)(?!\.\d)`;
const USD_AMOUNT_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`(?<![A-Za-z])(?:US\$|\$)\s*${PAYMENT_AMOUNT_NUMBER}`, 'gi'),
  new RegExp(String.raw`\bUSD\s*${PAYMENT_AMOUNT_NUMBER}`, 'gi'),
  new RegExp(String.raw`${PAYMENT_AMOUNT_NUMBER}\s*(?:USD\b|美元)`, 'gi'),
];
// Any non-USD currency amount on the page makes the USD hint ambiguous (mixed-currency
// checkout, converted approximations, etc.), so the hint fails closed instead of picking one.
const NON_USD_AMOUNT_RES: readonly RegExp[] = [
  /\b(?:HK|CA|AU|SG|NZ|NT|TW|MX|C|A|S|R)\$\s*\d/i,
  /[€£¥￥]\s*\d/,
  /\b(?:EUR|GBP|JPY|CNY|RMB|HKD|CAD|AUD|SGD|NZD|CHF|KRW|INR|TWD|MXN)\s*\$?\s*\d/i,
  /\d[\d.,]*\s*元/,
  /\d[\d.,]*\s*(?:EUR|GBP|JPY|CNY|RMB|HKD|CAD|AUD|SGD|NZD|CHF|KRW|INR|TWD|MXN)\b/i,
];

function paymentAmountContextScore(text: string, index: number): number {
  const window = text.slice(Math.max(0, index - 48), index);
  let nearest: { readonly end: number; readonly weight: number } | null = null;
  for (const [pattern, weight] of PAYMENT_AMOUNT_CONTEXT_WEIGHTS) {
    pattern.lastIndex = 0;
    for (const match of window.matchAll(pattern)) {
      if (match.index === undefined) continue;
      const end = match.index + match[0].length;
      if (!nearest || end > nearest.end || (end === nearest.end && weight > nearest.weight)) {
        nearest = { end, weight };
      }
    }
  }
  return nearest?.weight ?? 0;
}

/**
 * Best-effort USD amount hint copied from visible page text for the human payment card.
 * Never a security boundary: structured effects + payment pre-approval + a fresh once spend
 * checkpoint/payment confirmation enforce the red line. Ambiguous or non-USD amounts return
 * undefined so range checks fail closed instead of guessing a potentially smaller number.
 */
export function extractPaymentAmountUsd(text: string): number | undefined {
  if (NON_USD_AMOUNT_RES.some((pattern) => pattern.test(text))) return undefined;
  const candidates: Array<{
    readonly value: number;
    readonly index: number;
    readonly length: number;
  }> = [];
  for (const pattern of USD_AMOUNT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      // A leading minus/unicode minus marks a credit/refund/adjustment, not the amount due.
      if (/[-\u2212]\s*$/.test(text.slice(0, match.index))) continue;
      const value = Number(raw.replaceAll(',', ''));
      if (!Number.isFinite(value) || value < 0) continue;
      candidates.push({ value, index: match.index, length: match[0].length });
    }
  }
  if (candidates.length === 0) return undefined;
  const scored = candidates.map((candidate) => ({
    ...candidate,
    score: paymentAmountContextScore(text, candidate.index),
  }));
  const topScore = Math.max(...scored.map((candidate) => candidate.score));
  const values = [
    ...new Set(
      scored
        .filter((candidate) => candidate.score === topScore)
        .map((candidate) => candidate.value),
    ),
  ];
  return values.length === 1 ? values[0] : undefined;
}

export async function collectSessionTabs(active: ActivePageSession): Promise<BrowserTabInfo[]> {
  const pagesList = Array.isArray(active.pages) ? active.pages : [];
  const openPages = pagesList.filter((p) => p && typeof p.url === 'function' && !p.isClosed?.());
  if (
    openPages.length === 0 &&
    active.page &&
    typeof active.page.url === 'function' &&
    !active.page.isClosed?.()
  ) {
    openPages.push(active.page);
  }
  const tabs: BrowserTabInfo[] = [];
  for (let index = 0; index < openPages.length; index += 1) {
    const tabPage = openPages[index]!;
    const title = await tabPage.title().catch(() => '');
    tabs.push({
      index,
      url: tabPage.url(),
      title,
      active: tabPage === active.page,
    });
  }
  return tabs;
}

export async function captureSessionSnapshot(active: ActivePageSession): Promise<BrowserSnapshot> {
  const page = active.page;
  const url = page.url();
  const title = await page.title();
  const html = await page.content();
  const text = extractSemanticDom(html, url);
  let ariaSnapshot: string | undefined;
  if (typeof page.ariaSnapshot === 'function') {
    try {
      const rawAria = await page.ariaSnapshot({ mode: 'ai' });
      if (typeof rawAria === 'string' && rawAria.trim().length > 0) {
        ariaSnapshot =
          rawAria.length > MAX_ARIA_SNAPSHOT_CHARS
            ? `${rawAria.slice(0, MAX_ARIA_SNAPSHOT_CHARS)}\n# ... truncated (${rawAria.length} chars total)`
            : rawAria;
      }
    } catch {
      // Fallback cleanly to extractSemanticDom when ariaSnapshot is unsupported or page is navigating.
    }
  }
  const tabs = await collectSessionTabs(active);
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
    ...(ariaSnapshot ? { aria_snapshot: ariaSnapshot } : {}),
    ...(tabs.length > 0 ? { tabs } : {}),
    is_login_page:
      LOGIN_PATH_RE.test(url) || passwordInputs > 0 || /(?:sign in|log in|登录|登入)/i.test(title),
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

export function consumeSessionActionEffects(
  active: ActivePageSession | undefined,
): BrowserActionEffectReport | null {
  if (!active) return null;
  const report = active.lastActionEffects;
  active.lastActionEffects = null;
  return report;
}

async function runGuardedAction(
  active: ActivePageSession,
  options: BrowserActionGuardOptions | undefined,
  action: () => Promise<BrowserSnapshot>,
): Promise<BrowserSnapshot> {
  active.lastActionEffects = null;
  active.blockedNavigationUrls.clear();
  const allowedEffects = options?.allowed_effects ?? [];
  const explicitUnguarded = options?.unguarded === true;
  const bypassUnknown = allowedEffects.includes('unknown');
  if (!explicitUnguarded && (!active.supportsStructuredGuards || active.cdp === null)) {
    active.lastActionEffects = { effects: ['unknown'], blocked: true };
    return await captureSessionSnapshot(active);
  }
  if (
    !explicitUnguarded &&
    active.guardMode === 'guarded' &&
    active.pendingUnattributedEffects.size > 0 &&
    !bypassUnknown
  ) {
    active.lastActionEffects = { effects: ['unknown'], blocked: true };
    return await captureSessionSnapshot(active);
  }
  if (explicitUnguarded || bypassUnknown) {
    if (bypassUnknown) active.pendingUnattributedEffects.clear();
    active.actionGuard = {
      allow: new Set(ALL_STRUCTURED_EFFECTS),
      observed: new Set(),
      blocked: false,
    };
    try {
      const result = await action();
      const observed = active.actionGuard ? [...active.actionGuard.observed] : [];
      active.lastActionEffects = explicitUnguarded
        ? {
            effects: observed.length > 0 ? observed : ['read_only'],
            blocked: false,
          }
        : { effects: ['unknown'], blocked: false };
      return result;
    } finally {
      active.actionGuard = null;
    }
  }
  active.actionGuard = {
    allow: new Set(allowedEffects),
    observed: new Set(),
    blocked: false,
  };
  try {
    const result = await action();
    const guard = active.actionGuard;
    const observed = guard ? [...guard.observed] : [];
    active.lastActionEffects = {
      effects: observed.length > 0 ? observed : ['read_only'],
      blocked: guard?.blocked === true,
    };
    return result;
  } catch (error) {
    active.lastActionEffects = {
      effects: ['unknown'],
      blocked: active.actionGuard?.blocked === true,
    };
    throw error;
  } finally {
    active.actionGuard = null;
  }
}

function normalizeTarget(target: string | BrowserTargetSpec | undefined): BrowserTargetSpec {
  if (!target) return {};
  if (typeof target === 'string') return { selector: target };
  return target;
}

function resolveTargetLocator(page: PlaywrightPage, spec: BrowserTargetSpec): PlaywrightLocator {
  const ref = spec.ref?.trim();
  if (ref) {
    if (typeof page.getByRef !== 'function') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `ARIA ref "${ref}" is not supported by this browser page; supply a selector instead`,
      );
    }
    return page.getByRef(ref);
  }
  const selector = spec.selector?.trim();
  if (!selector) {
    throw new AiloraError('ERR_VALIDATION', 'A target ref or selector is required');
  }
  return page.locator(selector);
}

function wrapTargetError(err: unknown, spec: BrowserTargetSpec): never {
  if (err instanceof AiloraError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (spec.ref) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Element ref "${spec.ref}" was not found or became stale (${msg.slice(0, 160)}). Call browser(action="snapshot") to get fresh refs.`,
      { cause: err },
    );
  }
  throw err;
}

export async function navigateSession(
  active: ActivePageSession,
  url: string,
): Promise<BrowserNavigateResult> {
  active.blockedNavigationUrls.clear();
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
  const snapshot = await captureSessionSnapshot(active);
  return {
    url: snapshot.url,
    title: snapshot.title,
    status,
    snapshot,
  };
}

export async function clickSessionTarget(
  active: ActivePageSession,
  target: string | BrowserTargetSpec,
  options?: BrowserActionGuardOptions,
): Promise<BrowserSnapshot> {
  const spec = normalizeTarget(target);
  return await runGuardedAction(active, options, async () => {
    try {
      await resolveTargetLocator(active.page, spec).click({ timeout: 10_000 });
    } catch (err) {
      wrapTargetError(err, spec);
    }
    return captureSessionSnapshot(active);
  });
}

export async function typeSessionText(
  active: ActivePageSession,
  text: string,
  target?: string | BrowserTargetSpec,
  options?: BrowserActionGuardOptions & { readonly submit?: boolean | undefined },
): Promise<BrowserSnapshot> {
  const spec = normalizeTarget(target);
  return await runGuardedAction(active, options, async () => {
    if (spec.ref || spec.selector) {
      try {
        const locator = resolveTargetLocator(active.page, spec);
        await locator.fill(text, { timeout: 10_000 });
      } catch (err) {
        wrapTargetError(err, spec);
      }
    } else {
      await active.page.keyboard.insertText(text);
    }
    if (options?.submit) {
      await active.page.keyboard.press('Enter');
    }
    return captureSessionSnapshot(active);
  });
}

export async function pressSessionKey(
  active: ActivePageSession,
  key: string,
  options?: BrowserActionGuardOptions,
): Promise<BrowserSnapshot> {
  return await runGuardedAction(active, options, async () => {
    await active.page.keyboard.press(key);
    return captureSessionSnapshot(active);
  });
}

export async function selectSessionOption(
  active: ActivePageSession,
  target: string | BrowserTargetSpec,
  value: string,
  options?: BrowserActionGuardOptions,
): Promise<BrowserSnapshot> {
  const spec = normalizeTarget(target);
  return await runGuardedAction(active, options, async () => {
    const locator = resolveTargetLocator(active.page, spec);
    if (typeof locator.selectOption !== 'function') {
      throw new AiloraError('ERR_VALIDATION', 'select_option is not supported by this engine');
    }
    try {
      const picked = await locator.selectOption(value, { timeout: 5_000 }).catch(async () => {
        return await locator.selectOption!({ label: value }, { timeout: 5_000 });
      });
      if (!picked || picked.length === 0) {
        throw new Error(`No option matched "${value}"`);
      }
    } catch (err) {
      wrapTargetError(err, spec);
    }
    return captureSessionSnapshot(active);
  });
}

export async function hoverSessionTarget(
  active: ActivePageSession,
  target: string | BrowserTargetSpec,
): Promise<BrowserSnapshot> {
  const spec = normalizeTarget(target);
  const locator = resolveTargetLocator(active.page, spec);
  if (typeof locator.hover !== 'function') {
    throw new AiloraError('ERR_VALIDATION', 'hover is not supported by this engine');
  }
  try {
    await locator.hover({ timeout: 10_000 });
  } catch (err) {
    wrapTargetError(err, spec);
  }
  return captureSessionSnapshot(active);
}

export async function goBackSession(active: ActivePageSession): Promise<BrowserSnapshot> {
  if (typeof active.page.goBack === 'function') {
    const response = await active.page
      .goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 })
      .catch(() => null);
    const status =
      response &&
      typeof response === 'object' &&
      typeof (response as { status?: unknown }).status === 'function'
        ? (response as { status: () => number }).status()
        : 200;
    if (status === 429) {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        `Browser hard-stopped on HTTP 429 at ${active.page.url()}; no retry/bypass is permitted`,
        { retryable: false, httpStatus: 429, details: { status: 429, hard_stop: true } },
      );
    }
  }
  return captureSessionSnapshot(active);
}

export async function goForwardSession(active: ActivePageSession): Promise<BrowserSnapshot> {
  if (typeof active.page.goForward === 'function') {
    const response = await active.page
      .goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 })
      .catch(() => null);
    if (response && typeof response === 'object' && 'status' in response) {
      const status =
        typeof (response as { status?: unknown }).status === 'function'
          ? (response as { status: () => number }).status()
          : 200;
      if (status === 429) {
        throw new AiloraError(
          'ERR_CONNECTOR_RATE_LIMITED',
          `Browser hard-stopped on HTTP 429 at ${active.page.url()}; no retry/bypass is permitted`,
          { retryable: false, httpStatus: 429, details: { status: 429, hard_stop: true } },
        );
      }
    }
  }
  return captureSessionSnapshot(active);
}

export async function reloadSession(active: ActivePageSession): Promise<BrowserSnapshot> {
  const response = await active.page
    .reload({ waitUntil: 'domcontentloaded', timeout: 20_000 })
    .catch(() => null);
  if (response && typeof response === 'object' && 'status' in response) {
    const status =
      typeof (response as { status?: unknown }).status === 'function'
        ? (response as { status: () => number }).status()
        : 200;
    if (status === 429) {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        `Browser hard-stopped on HTTP 429 at ${active.page.url()}; no retry/bypass is permitted`,
        { retryable: false, httpStatus: 429, details: { status: 429, hard_stop: true } },
      );
    }
  }
  return captureSessionSnapshot(active);
}

export async function waitSession(
  active: ActivePageSession,
  waitMs: number,
): Promise<BrowserSnapshot> {
  const clamped = Math.min(Math.max(Math.round(waitMs), 100), 10_000);
  await new Promise<void>((resolve) => setTimeout(resolve, clamped));
  return captureSessionSnapshot(active);
}

export async function scrollSession(
  active: ActivePageSession,
  direction: 'up' | 'down' | 'top' | 'bottom',
): Promise<BrowserSnapshot> {
  if (direction === 'top' || direction === 'bottom') {
    await active.page.keyboard.press(direction === 'top' ? 'Home' : 'End');
  } else {
    await active.page.mouse.wheel(0, direction === 'down' ? 600 : -600);
  }
  return captureSessionSnapshot(active);
}

export async function screenshotSession(
  active: ActivePageSession,
): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
  const data = await active.page.screenshot({ type: 'png' });
  return { data, mimeType: 'image/png' };
}

export async function handbackSession(active: ActivePageSession): Promise<BrowserSnapshot> {
  active.actionGuard = null;
  // On handback the agent re-reads the page state rather than trusting cached snapshot;
  // guardMode is restored by BrowserSessionManager only after URL policy validation succeeds.
  return captureSessionSnapshot(active);
}

export async function exportSessionStorageState(active: ActivePageSession): Promise<unknown> {
  if (typeof active.context.storageState !== 'function') {
    return { cookies: [], origins: [] };
  }
  // Return full context storageState (preserving valid non-root Path=/... cookies) and rely
  // on BrowserSessionManager.filterStorageStateForOrigin for strict RFC 6265/6454 origin scoping.
  return await active.context.storageState();
}

function assertFillPageOrigin(page: PlaywrightPage, origin: string): void {
  const currentOrigin = originFromUrl(page.url());
  if (!currentOrigin || currentOrigin !== origin) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Credential autofill refused: the page origin changed or does not match',
    );
  }
}

export async function preflightSessionFillCredential(
  active: ActivePageSession,
  origin: string,
): Promise<void> {
  assertFillPageOrigin(active.page, origin);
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

export async function fillSessionCredential(
  active: ActivePageSession,
  input: { readonly origin: string; readonly username: string; readonly secret: string },
): Promise<BrowserSnapshot> {
  const page = active.page;
  const assertExactOrigin = (): void => assertFillPageOrigin(page, input.origin);
  await preflightSessionFillCredential(active, input.origin);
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
  const snapshot = await captureSessionSnapshot(active);
  return redactBrowserSnapshotSecret(snapshot, input.secret);
}
