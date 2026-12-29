import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import {
  AiloraError,
  MICRO_CARD_CSP,
  isInternalEgressHostname,
  originFromUrl,
  redactBrowserSnapshotSecret,
  buildPrimaryBundleCsp,
  type BrowserArtifactVerificationInput,
  type BrowserActionEffectReport,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserDownload,
  type BrowserLiveClientFrame,
  type BrowserSnapshot,
  type BrowserStructuredEffect,
  type BrowserTabInfo,
} from '@ailora/protocol';
import { guessMimeType } from '../config/workspace-fs.js';
import { validateOutboundUrl } from '../vault/index.js';
import type { LocalBrowserDriver } from './local-browser-driver.js';
import { extractSemanticDom, saveQuarantinedDownload } from './quarantine.js';

/**
 * Structural DNS-resolved SSRF guard for managed browser network requests.
 * Rejects private/loopback/link-local/CGNAT/IPv6-ULA/metadata IPs and single-label internal
 * hostnames (such as Docker service names `ailora-core` or `sandbox-broker`) on every main-frame,
 * redirect, and subresource request.
 */
export async function validateBrowserRequestUrl(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Malformed browser request URL');
  }
  if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    return;
  }
  let httpEquivalentUrl = rawUrl;
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const httpUrl = new URL(rawUrl);
    httpUrl.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    httpEquivalentUrl = httpUrl.toString();
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', `Blocked browser URL scheme "${parsed.protocol}"`);
  }
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host) {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Blocked empty browser host');
  }
  if (isIP(host) === 0 && (!host.includes('.') || isInternalEgressHostname(host))) {
    throw new AiloraError('ERR_SSRF_BLOCKED', `Blocked internal browser hostname "${host}"`);
  }
  await validateOutboundUrl(httpEquivalentUrl);
}

type PlaywrightScreencastFrame = {
  readonly data: Buffer;
  readonly timestamp: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
};

type PlaywrightScreencast = {
  start(options?: {
    readonly onFrame?:
      ((frame: PlaywrightScreencastFrame) => Promise<unknown> | unknown) | undefined;
    readonly quality?: number | undefined;
    readonly fps?: number | undefined;
    readonly size?: { readonly width: number; readonly height: number } | undefined;
  }): Promise<unknown>;
  stop(): Promise<void>;
  showActions?(options?: {
    readonly cursor?: 'none' | 'pointer' | undefined;
    readonly duration?: number | undefined;
  }): Promise<unknown>;
  hideActions?(): Promise<void>;
};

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
  ariaSnapshot?(options?: {
    readonly mode?: 'ai' | 'default' | undefined;
    readonly depth?: number | undefined;
    readonly boxes?: boolean | undefined;
  }): Promise<string>;
  getByRef?(ref: string): PlaywrightLocator;
  locator(selector: string): PlaywrightLocator;
  keyboard: {
    press(key: string): Promise<void>;
    insertText(text: string): Promise<void>;
    down?(key: string): Promise<void>;
    up?(key: string): Promise<void>;
  };
  mouse: {
    wheel(deltaX: number, deltaY: number): Promise<void>;
    move?(x: number, y: number): Promise<void>;
    down?(options?: {
      readonly button?: 'left' | 'middle' | 'right' | undefined;
      readonly clickCount?: number | undefined;
    }): Promise<void>;
    up?(options?: {
      readonly button?: 'left' | 'middle' | 'right' | undefined;
      readonly clickCount?: number | undefined;
    }): Promise<void>;
    click?(
      x: number,
      y: number,
      options?: {
        readonly button?: 'left' | 'middle' | 'right' | undefined;
        readonly clickCount?: number | undefined;
      },
    ): Promise<void>;
    dblclick?(
      x: number,
      y: number,
      options?: { readonly button?: 'left' | 'middle' | 'right' | undefined },
    ): Promise<void>;
  };
  evaluate<R, Arg = undefined>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R>;
  screenshot(options?: {
    readonly type?: 'png' | 'jpeg';
    readonly quality?: number;
    readonly fullPage?: boolean;
    readonly timeout?: number;
  }): Promise<Buffer>;
  waitForSelector(selector: string, options?: { readonly timeout?: number }): Promise<unknown>;
  reload(options?: { readonly waitUntil?: string; readonly timeout?: number }): Promise<unknown>;
  goBack?(options?: { readonly waitUntil?: string; readonly timeout?: number }): Promise<unknown>;
  goForward?(options?: {
    readonly waitUntil?: string;
    readonly timeout?: number;
  }): Promise<unknown>;
  bringToFront?(): Promise<void>;
  isClosed?(): boolean;
  viewportSize?(): { readonly width: number; readonly height: number } | null;
  setViewportSize?(viewportSize: {
    readonly width: number;
    readonly height: number;
  }): Promise<void>;
  mainFrame?(): unknown;
  readonly screencast?: PlaywrightScreencast | undefined;
  on(event: 'download', listener: (download: PlaywrightDownload) => void): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'console', listener: (message: PlaywrightConsoleMessage) => void): void;
  on(
    event: 'requestfailed',
    listener: (request: { url(): string; failure(): { errorText?: string } | null }) => void,
  ): void;
  on(event: 'request', listener: (request: { method(): string; url(): string }) => void): void;
  on(event: 'response', listener: (response: { url(): string; status(): number }) => void): void;
  on(event: 'filechooser', listener: (chooser: { cancel(): Promise<void> }) => void): void;
  on(event: 'popup', listener: (page: PlaywrightPage) => void): void;
  on(event: 'framenavigated', listener: (frame: unknown) => void): void;
  on(event: 'load', listener: () => void): void;
  on(event: 'close', listener: () => void): void;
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
  selectOption?(
    values: string | { readonly label: string },
    options?: { readonly timeout?: number },
  ): Promise<string[]>;
  hover?(options?: { readonly timeout?: number }): Promise<void>;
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
  request(): { url(): string; method(): string };
  fulfill(options: {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer;
  }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
};

type PlaywrightRouteHandler = (route: PlaywrightRoute) => Promise<void> | void;

type PlaywrightWebSocketRoute = {
  url?(): string;
  connectToServer?(): unknown;
  close(options?: { readonly code?: number; readonly reason?: string }): Promise<void>;
};

type PlaywrightWebSocketRouteHandler = (route: PlaywrightWebSocketRoute) => Promise<void> | void;

type PlaywrightCdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: unknown) => void): void;
  off?(event: string, listener: (params: unknown) => void): void;
  detach?(): Promise<void>;
};

type PlaywrightContext = {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
  newCDPSession?(page: PlaywrightPage): Promise<PlaywrightCdpSession>;
  route?(url: string, handler: PlaywrightRouteHandler): Promise<void>;
  unroute?(url: string, handler?: PlaywrightRouteHandler): Promise<void>;
  routeWebSocket?(url: string, handler: PlaywrightWebSocketRouteHandler): Promise<void>;
  storageState?(): Promise<unknown>;
  cookies?(urls?: string | readonly string[]): Promise<readonly unknown[]>;
  on?(event: 'page', listener: (page: PlaywrightPage) => void): void;
};

type PlaywrightBrowserCdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
};

type PlaywrightBrowser = {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
  version?(): string;
  newBrowserCDPSession?(): Promise<PlaywrightBrowserCdpSession>;
};

type PlaywrightChromium = {
  connectOverCDP(url: string, options?: Record<string, unknown>): Promise<PlaywrightBrowser>;
};

export type PlaywrightLoader = () => Promise<{
  readonly chromium: PlaywrightChromium;
}>;

export type BrowserEffectGuardMode = 'guarded' | 'unguarded';

export interface BrowserActionGuardOptions {
  readonly allowed_effects?: readonly BrowserStructuredEffect[] | undefined;
  /** Human or freshly approved payment actions bypass structured-effect blocking. */
  readonly unguarded?: boolean | undefined;
}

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
export interface BrowserTargetSpec {
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
}

export interface BrowserLiveFrame {
  readonly data: Buffer;
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly timestamp: number;
}

export type BrowserLiveFrameListener = (frame: BrowserLiveFrame) => void;

export interface ManagedBrowserEngine {
  /** True when the engine can acquire an on-demand local headless browser without a remote CDP URL (ADR-0092). */
  readonly supportsLocalLaunch?: boolean | undefined;
  /** Pure-FS check for whether a local Chromium/Chrome binary is actually installed and ready. */
  isLocalBrowserAvailable?(): boolean;
  open(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly dataDir: string;
    readonly cdpUrl: string;
    /** Shared control token sent as `x-ailora-browser-token` to the sidecar CDP bridge. */
    readonly cdpToken?: string | undefined;
    readonly profileKey?: string | undefined;
    readonly allowedDomains?: readonly string[] | undefined;
    /** Optional Playwright storageState payload injected from Vault for remembered origins (ADR-0104). */
    readonly storageState?: unknown;
    /** Optional BCP-47 locale passed to browser context (e.g. `zh-CN`). */
    readonly locale?: string | undefined;
    /** Optional IANA timezone ID passed to browser context (e.g. `Asia/Shanghai`). */
    readonly timezoneId?: string | undefined;
    /** Optional explicit clean User-Agent override (otherwise derived dynamically from the launched Chromium). */
    readonly userAgent?: string | undefined;
    /** Skip dynamic CDP User-Agent probing/override (used for offline synthetic artifact verification). */
    readonly skipUserAgentOverride?: boolean | undefined;
    readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
    readonly onConnected?: (() => void) | undefined;
    /** Optional callback notified (debounced) when the active page navigates or tabs change (ADR-0106). */
    readonly onNavigation?:
      ((info: { readonly url: string; readonly title: string }) => void) | undefined;
    /** Optional per-request network SSRF guard invoked on every live browser HTTP(S) request. */
    readonly validateRequestUrl?: ((url: string) => Promise<void>) | undefined;
    /** Optional initial guard mode (`unguarded` for standalone user sessions; default `guarded`; ADR-0105). */
    readonly initialGuardMode?: BrowserEffectGuardMode | undefined;
  }): Promise<void>;
  navigate(sessionId: string, url: string): Promise<BrowserNavigateResult>;
  snapshot(sessionId: string): Promise<BrowserSnapshot>;
  click(
    sessionId: string,
    target: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot>;
  type(
    sessionId: string,
    text: string,
    target?: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions & { readonly submit?: boolean | undefined },
  ): Promise<BrowserSnapshot>;
  pressKey?(
    sessionId: string,
    key: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot>;
  selectOption?(
    sessionId: string,
    target: string | BrowserTargetSpec,
    value: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot>;
  hover?(sessionId: string, target: string | BrowserTargetSpec): Promise<BrowserSnapshot>;
  goBack?(sessionId: string): Promise<BrowserSnapshot>;
  goForward?(sessionId: string): Promise<BrowserSnapshot>;
  reload?(sessionId: string): Promise<BrowserSnapshot>;
  wait?(sessionId: string, waitMs: number): Promise<BrowserSnapshot>;
  listTabs?(sessionId: string): Promise<readonly BrowserTabInfo[]>;
  switchTab?(sessionId: string, index: number): Promise<BrowserSnapshot>;
  closeTab?(sessionId: string, index: number): Promise<BrowserSnapshot>;
  openTab?(sessionId: string, url?: string): Promise<BrowserSnapshot>;
  /** Subscribes to reference-counted live JPEG frames (0 FPS when zero listeners remain). */
  subscribeLiveFrames?(sessionId: string, listener: BrowserLiveFrameListener): Promise<() => void>;
  /** Dispatches authenticated live-takeover user input (mouse/wheel/keyboard/IME insertText). */
  dispatchLiveInput?(sessionId: string, frame: BrowserLiveClientFrame): Promise<void>;
  /** Releases any held mouse buttons on disconnect/blur so remote drag state never sticks (ADR-0106). */
  releaseHeldLiveInputs?(sessionId: string): Promise<void>;
  /** Resizes the active page viewport during live takeover and refreshes screencast bounds (ADR-0106). */
  resizeViewport?(
    sessionId: string,
    width: number,
    height: number,
  ): Promise<{ readonly width: number; readonly height: number }>;
  getViewportSize?(sessionId: string): { readonly width: number; readonly height: number };
  /** Extracts raw Playwright storageState for explicit Vault encryption (ADR-0065 / ADR-0104). */
  exportStorageState?(sessionId: string, targetOrigin?: string): Promise<unknown>;
  /**
   * Switches whether session-level external effects are blocked while no explicit action
   * guard is active. Managed sessions start in `guarded`; user takeover sets `unguarded`.
   * May return a Promise when detaching/re-arming Playwright Fetch route interception (ADR-0105).
   */
  setGuardMode?(sessionId: string, mode: BrowserEffectGuardMode): Promise<void> | void;
  /**
   * Structured effects observed or blocked during the most recent click/type. Engines that
   * cannot report structured effects (for example bridge tabs) return null, which callers
   * must treat as unknown and fail closed.
   */
  consumeActionEffects?(sessionId: string): BrowserActionEffectReport | null;
  preflightFillCredential?(sessionId: string, origin: string): Promise<void>;
  fillCredential?(
    sessionId: string,
    input: { readonly origin: string; readonly username: string; readonly secret: string },
  ): Promise<BrowserSnapshot>;
  scroll(sessionId: string, direction: 'up' | 'down' | 'top' | 'bottom'): Promise<BrowserSnapshot>;
  screenshot(sessionId: string): Promise<{ readonly data: Buffer; readonly mimeType: string }>;
  handback(sessionId: string): Promise<BrowserSnapshot>;
  close(sessionId: string): Promise<void>;
  /** Closes all active sessions and tears down any underlying local browser / SSRF proxy. */
  dispose?(): Promise<void>;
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

interface ActionGuardState {
  readonly allow: ReadonlySet<BrowserStructuredEffect>;
  readonly observed: Set<BrowserStructuredEffect>;
  blocked: boolean;
}

interface ActivePageSession {
  readonly sessionId: string;
  readonly browser: PlaywrightBrowser;
  readonly releaseBrowser: () => Promise<void>;
  readonly context: PlaywrightContext;
  page: PlaywrightPage;
  readonly pages: PlaywrightPage[];
  activePageIndex: number;
  readonly runId: string;
  readonly dataDir: string;
  readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
  readonly onNavigation?:
    ((info: { readonly url: string; readonly title: string }) => void) | undefined;
  cdp: PlaywrightCdpSession | null;
  readonly cdpByPage: WeakMap<PlaywrightPage, PlaywrightCdpSession>;
  supportsStructuredGuards: boolean;
  readonly canSkipFetchRouteInUnguarded: boolean;
  readonly httpRouteHandler: PlaywrightRouteHandler | null;
  httpRouteActive: boolean;
  webSocketBoundaryReady: boolean;
  popupBoundaryReady: boolean;
  routeOpChain: Promise<void>;
  readonly knownPages: WeakSet<PlaywrightPage>;
  readonly attachedPages: WeakSet<PlaywrightPage>;
  readonly deferredContextPages: Set<PlaywrightPage>;
  readonly pendingAttachPages: Set<PlaywrightPage>;
  pendingExplicitNewTabs: number;
  guardMode: BrowserEffectGuardMode;
  actionGuard: ActionGuardState | null;
  lastActionEffects: BrowserActionEffectReport | null;
  /** URLs whose navigation must be stopped and aborted by the host boundary. */
  readonly blockedNavigationUrls: Map<string, number>;
  /**
   * External/ambiguous effects observed outside an action guard (for example a delayed timer
   * from an earlier click). They were already blocked; the next guarded action asks as unknown.
   */
  readonly pendingUnattributedEffects: Set<BrowserStructuredEffect>;
  readonly liveListeners: Set<BrowserLiveFrameListener>;
  liveStopper: (() => Promise<void>) | null;
  liveStreamActive: boolean;
  liveOpChain: Promise<void>;
  liveStreamGen: number;
  lastLiveFrame: BrowserLiveFrame | null;
  liveRefreshTimer: ReturnType<typeof setTimeout> | null;
  pressedMouseButtons: number;
  viewportSize: { readonly width: number; readonly height: number };
  navSyncTimer: ReturnType<typeof setTimeout> | null;
  lastNotifiedUrl: string;
  lastNotifiedTitle: string;
}

const MAX_ARIA_SNAPSHOT_CHARS = 24_000;
const MAX_BROWSER_TABS = 16;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const DEFAULT_SCREEN_SIZE = { width: 1920, height: 1080 } as const;
/** Minimum interval between CDP screencast frame acknowledgments (~22 FPS ceiling, ADR-0106). */
const MIN_SCREENCAST_FRAME_INTERVAL_MS = 45;
const LIVE_NAV_SYNC_DEBOUNCE_MS = 180;

function mouseButtonBitmask(button: 'left' | 'middle' | 'right'): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALL_STRUCTURED_EFFECTS: readonly BrowserStructuredEffect[] = [
  'read_only',
  'form_submit',
  'upload',
  'download',
  'unsafe_http_method',
  'unknown',
];

function classifyNavigationReason(reason: string): readonly BrowserStructuredEffect[] {
  if (reason === 'formSubmissionGet') return ['form_submit'];
  if (reason === 'formSubmissionPost') return ['form_submit', 'unsafe_http_method'];
  if (reason === 'formSubmissionUnknown') return ['form_submit', 'unknown'];
  if (
    reason === 'scriptInitiated' ||
    reason === 'metaTagRefresh' ||
    reason === 'httpHeaderRefresh' ||
    reason === 'reload' ||
    reason === 'reloadBypassingCache' ||
    reason === 'other'
  ) {
    return ['unknown'];
  }
  // anchorClick and initialFrameNavigation are ordinary read-only page loads.
  return [];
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
export const MICRO_CARD_BRIDGE_BOOTSTRAP = `<script>(function () {
  var VERIFY_STORAGE_KEY = '__ailora_verify_board_state__';
  var WINDOW_NAME_PREFIX = '__AILORA_VERIFY_STATE__:';
  var nativeLs = null;
  try {
    var candidateLs = window.localStorage;
    if (candidateLs) {
      candidateLs.setItem('__ailora_probe__', '1');
      candidateLs.removeItem('__ailora_probe__');
      nativeLs = candidateLs;
    }
  } catch (e) {
    nativeLs = null;
  }
  function loadPersistedState() {
    var raw = null;
    if (nativeLs) {
      try { raw = nativeLs.getItem(VERIFY_STORAGE_KEY); } catch (e) { raw = null; }
    }
    if (!raw) {
      try {
        if (typeof window.name === 'string' && window.name.indexOf(WINDOW_NAME_PREFIX) === 0) {
          raw = window.name.slice(WINDOW_NAME_PREFIX.length);
        }
      } catch (e) {}
    }
    if (!raw) return {};
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return {};
  }
  var stateStore = loadPersistedState();
  function persistState() {
    var serialized;
    try { serialized = JSON.stringify(stateStore); } catch (e) { return; }
    if (nativeLs) {
      try {
        nativeLs.setItem(VERIFY_STORAGE_KEY, serialized);
        try {
          if (typeof window.name === 'string' && window.name.indexOf(WINDOW_NAME_PREFIX) === 0) {
            window.name = '';
          }
        } catch (e1) {}
        return;
      } catch (e) {
        try { nativeLs.removeItem(VERIFY_STORAGE_KEY); } catch (e2) {}
      }
    }
    try { window.name = WINDOW_NAME_PREFIX + serialized; } catch (e) {}
  }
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
      if (key) {
        stateStore[key] = v;
        persistState();
      }
    },
    remove: function (k) {
      delete stateStore[String(k || '')];
      persistState();
    },
    clear: function () {
      for (var p in stateStore) {
        if (Object.prototype.hasOwnProperty.call(stateStore, p)) delete stateStore[p];
      }
      persistState();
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
  if (!nativeLs) {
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
        persistState();
      }
    },
    citeToChat: function () {}
  });
})();</script>`;

export function injectMicroCardBridge(html: string): string {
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

/**
 * Replaces Chromium's `HeadlessChrome/` UA brand token with `Chrome/` so `User-Agent`
 * stays consistent with real Google Chrome `Sec-Ch-Ua` Client Hints without hardcoding
 * any stale Chrome version string.
 */
export function sanitizeHeadlessUserAgent(rawUserAgent: string): string {
  return rawUserAgent.trim().replace(/\bHeadlessChrome\//g, 'Chrome/');
}

/**
 * Derives a Chromium Reduced User-Agent matching the actual launched browser major version
 * and host platform when CDP `Browser.getVersion` is unavailable.
 */
export function deriveCleanChromeUserAgentFromVersion(
  version: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const match = /^(\d+)\./.exec(version.trim());
  if (!match) return undefined;
  const major = match[1];
  const platformToken =
    platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function boundedDetachCdpSession(session: PlaywrightBrowserCdpSession | null): Promise<void> {
  if (!session?.detach) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const detachPromise = Promise.resolve()
    .then(() => session.detach?.())
    .catch(() => undefined);
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 500);
    timer.unref?.();
  });
  return Promise.race([detachPromise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function resolveCleanBrowserUserAgent(
  browser: PlaywrightBrowser,
  isLocalBrowser: boolean,
  platform: NodeJS.Platform = process.platform,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  if (typeof browser.newBrowserCDPSession === 'function') {
    let cdpSession: PlaywrightBrowserCdpSession | null = null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const probePromise = (async (): Promise<string | null> => {
        const session = await browser.newBrowserCDPSession!();
        if (timedOut) {
          void Promise.resolve()
            .then(() => session.detach?.())
            .catch(() => undefined);
          return null;
        }
        cdpSession = session;
        const info = (await session.send('Browser.getVersion')) as {
          readonly userAgent?: unknown;
        } | null;
        if (info && typeof info.userAgent === 'string' && info.userAgent.trim().length > 0) {
          return info.userAgent.trim();
        }
        return null;
      })().catch(() => null);
      const timeoutPromise = new Promise<undefined>((resolve) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            resolve(undefined);
          },
          Math.max(10, timeoutMs),
        );
        timer.unref?.();
      });
      const rawUa = await Promise.race([probePromise, timeoutPromise]);
      if (typeof rawUa === 'string' && rawUa.length > 0) {
        // Leave native UA and high-entropy Client Hints untouched when the browser is
        // already reporting a clean non-HeadlessChrome UA.
        return /\bHeadlessChrome\//.test(rawUa) ? sanitizeHeadlessUserAgent(rawUa) : undefined;
      }
    } catch {
      // Fall back to local browser.version() derivation when available.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await boundedDetachCdpSession(cdpSession);
    }
  }
  if (isLocalBrowser && typeof browser.version === 'function') {
    try {
      const version = browser.version();
      if (typeof version === 'string' && version.trim().length > 0) {
        return deriveCleanChromeUserAgentFromVersion(version, platform);
      }
    } catch {
      // Ignore mock/unavailable version() errors.
    }
  }
  return undefined;
}

export interface PlaywrightBrowserEngineOptions {
  readonly loadPlaywright?: PlaywrightLoader | undefined;
  readonly localDriver?: LocalBrowserDriver | undefined;
  /** Bound in ms for CDP `Browser.getVersion` UA probing (defaults to 3000ms). */
  readonly userAgentProbeTimeoutMs?: number | undefined;
}

/**
 * Playwright + Chromium engine supporting both the isolated `ailora-browser` CDP sidecar and
 * the zero-Docker on-demand local Playwright browser driver (`LocalPlaywrightBrowserDriver`,
 * ADR-0092). All downloads are validated into per-run quarantine, and outbound network egress is
 * enforced structurally by the DNS-pinned SSRF proxy plus Playwright route guards.
 */
export class PlaywrightCdpBrowserEngine implements ManagedBrowserEngine {
  private readonly sessions = new Map<string, ActivePageSession>();
  private readonly loadPlaywright?: PlaywrightLoader | undefined;
  private readonly localDriver?: LocalBrowserDriver | undefined;
  private readonly userAgentProbeTimeoutMs: number;

  constructor(loaderOrOptions?: PlaywrightLoader | PlaywrightBrowserEngineOptions) {
    if (typeof loaderOrOptions === 'function') {
      this.loadPlaywright = loaderOrOptions;
      this.userAgentProbeTimeoutMs = 3_000;
    } else if (loaderOrOptions) {
      this.loadPlaywright = loaderOrOptions.loadPlaywright;
      this.localDriver = loaderOrOptions.localDriver;
      this.userAgentProbeTimeoutMs = loaderOrOptions.userAgentProbeTimeoutMs ?? 3_000;
    } else {
      this.userAgentProbeTimeoutMs = 3_000;
    }
  }

  get supportsLocalLaunch(): boolean {
    return Boolean(this.localDriver);
  }

  isLocalBrowserAvailable(): boolean {
    return this.localDriver ? (this.localDriver.isAvailable?.() ?? true) : false;
  }

  async open(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly dataDir: string;
    readonly cdpUrl: string;
    /** Shared control token sent as `x-ailora-browser-token` to the sidecar CDP bridge. */
    readonly cdpToken?: string | undefined;
    readonly profileKey?: string | undefined;
    readonly allowedDomains?: readonly string[] | undefined;
    readonly storageState?: unknown;
    readonly locale?: string | undefined;
    readonly timezoneId?: string | undefined;
    readonly userAgent?: string | undefined;
    readonly skipUserAgentOverride?: boolean | undefined;
    readonly onDownload?: ((download: BrowserDownload) => void) | undefined;
    readonly onConnected?: (() => void) | undefined;
    readonly onNavigation?:
      ((info: { readonly url: string; readonly title: string }) => void) | undefined;
    readonly validateRequestUrl?: ((url: string) => Promise<void>) | undefined;
    readonly initialGuardMode?: BrowserEffectGuardMode | undefined;
  }): Promise<void> {
    const trimmedCdpUrl = input.cdpUrl.trim();
    const isLocalBrowser = !trimmedCdpUrl && Boolean(this.localDriver);
    let browser: PlaywrightBrowser;
    let releaseBrowser: () => Promise<void>;
    if (trimmedCdpUrl) {
      const pw = this.loadPlaywright
        ? await this.loadPlaywright()
        : ((await import('playwright-core')) as unknown as {
            readonly chromium: PlaywrightChromium;
          });
      const cdpHeaders = input.cdpToken ? { 'x-ailora-browser-token': input.cdpToken } : undefined;
      const remoteBrowser = await pw.chromium.connectOverCDP(
        trimmedCdpUrl,
        cdpHeaders ? { headers: cdpHeaders } : undefined,
      );
      browser = remoteBrowser;
      releaseBrowser = async () => {
        await remoteBrowser.close().catch(() => undefined);
      };
    } else if (this.localDriver) {
      const lease = await this.localDriver.acquire();
      browser = lease.browser as unknown as PlaywrightBrowser;
      releaseBrowser = async () => {
        lease.release();
      };
    } else {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser sidecar CDP URL is not configured',
      );
    }
    // Browser is connected/launched from here on: context/page crashes are real browser failures,
    // not sidecar/driver unavailability.
    input.onConnected?.();
    let context: PlaywrightContext | null = null;
    try {
      const resolvedUserAgent = input.skipUserAgentOverride
        ? undefined
        : input.userAgent?.trim()
          ? sanitizeHeadlessUserAgent(input.userAgent)
          : await resolveCleanBrowserUserAgent(
              browser,
              isLocalBrowser,
              process.platform,
              this.userAgentProbeTimeoutMs,
            );
      context = await browser.newContext({
        acceptDownloads: true,
        viewport: { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
        screen: { width: DEFAULT_SCREEN_SIZE.width, height: DEFAULT_SCREEN_SIZE.height },
        ...(resolvedUserAgent ? { userAgent: resolvedUserAgent } : {}),
        ...(input.locale ? { locale: input.locale } : {}),
        ...(input.timezoneId ? { timezoneId: input.timezoneId } : {}),
        ...(input.storageState ? { storageState: input.storageState } : {}),
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      let cdp: PlaywrightCdpSession | null = null;
      if (typeof context.newCDPSession === 'function') {
        try {
          const session = await context.newCDPSession(page);
          await session.send('Page.enable');
          cdp = session;
        } catch {
          cdp = null;
        }
      }
      let routeBoundaryReady = false;
      let webSocketBoundaryReady = false;
      let popupBoundaryReady = false;
      const initialGuardMode: BrowserEffectGuardMode = input.initialGuardMode ?? 'guarded';
      const usingDefaultRequestValidator =
        !input.validateRequestUrl || input.validateRequestUrl === validateBrowserRequestUrl;
      // ADR-0105: when LocalPlaywrightBrowserDriver's loopback DNS-pinned SSRF proxy enforces
      // 100% of HTTP/HTTPS/WS egress structurally at the TCP socket layer, unguarded human
      // takeover does not need CDP `Fetch.enable` (`context.route('**/*')`) intercepting every
      // subresource request. Remote CDP sidecars and custom test validators always keep routes armed.
      const canSkipFetchRouteInUnguarded = isLocalBrowser && usingDefaultRequestValidator;
      const requestValidator = input.validateRequestUrl ?? validateBrowserRequestUrl;
      const cdpByPage = new WeakMap<PlaywrightPage, PlaywrightCdpSession>();
      if (cdp) cdpByPage.set(page, cdp);
      const active: ActivePageSession = {
        sessionId: input.sessionId,
        browser,
        releaseBrowser,
        context,
        page,
        pages: [page],
        activePageIndex: 0,
        runId: input.runId,
        dataDir: input.dataDir,
        ...(input.onDownload ? { onDownload: input.onDownload } : {}),
        ...(input.onNavigation ? { onNavigation: input.onNavigation } : {}),
        cdp,
        cdpByPage,
        supportsStructuredGuards: false,
        canSkipFetchRouteInUnguarded,
        httpRouteHandler: null,
        httpRouteActive: false,
        webSocketBoundaryReady: false,
        popupBoundaryReady: false,
        routeOpChain: Promise.resolve(),
        guardMode: initialGuardMode,
        actionGuard: null,
        lastActionEffects: null,
        blockedNavigationUrls: new Map(),
        pendingUnattributedEffects: new Set(),
        knownPages: new WeakSet<PlaywrightPage>([page]),
        attachedPages: new WeakSet<PlaywrightPage>([page]),
        deferredContextPages: new Set(),
        pendingAttachPages: new Set(),
        pendingExplicitNewTabs: 0,
        liveListeners: new Set(),
        liveStopper: null,
        liveStreamActive: false,
        liveOpChain: Promise.resolve(),
        liveStreamGen: 0,
        lastLiveFrame: null,
        liveRefreshTimer: null,
        pressedMouseButtons: 0,
        viewportSize: { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
        navSyncTimer: null,
        lastNotifiedUrl: '',
        lastNotifiedTitle: '',
      };
      this.attachPageListeners(active, page, cdp);
      // Popup/new pages are an external effect channel that does not appear on the primary
      // page's CDP session or as a non-safe request. Any new page is recorded as unknown and
      // closed unless the active guard explicitly allows unknown (human takeover or fresh once).
      const onNewPage = (newPage: PlaywrightPage): void => {
        this.handlePopupPage(active, newPage, false);
      };
      try {
        if (typeof context.on === 'function') {
          context.on('page', onNewPage);
          popupBoundaryReady = true;
        }
      } catch {
        popupBoundaryReady = false;
      }
      const httpRouteHandler: PlaywrightRouteHandler = async (route) => {
        const requestUrl = route.request().url();
        try {
          await requestValidator(requestUrl);
        } catch {
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        const method = route.request().method().toUpperCase();
        if (!SAFE_HTTP_METHODS.has(method)) {
          const allowed = this.recordHostEffect(active, 'unsafe_http_method');
          if (!allowed) {
            await route.abort('blockedbyclient').catch(() => undefined);
            return;
          }
        }
        if (active.blockedNavigationUrls.has(requestUrl)) {
          active.blockedNavigationUrls.delete(requestUrl);
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        // Let Chromium execute redirects, SOP/CORS, cookies, page.url(), streaming, and
        // downloads natively via route.continue(): multi-hop redirect & DNS-rebinding SSRF
        // enforcement lives structurally in the loopback DNS-pinned SSRF proxy.
        await route.continue().catch(() => undefined);
      };
      (active as { httpRouteHandler: PlaywrightRouteHandler | null }).httpRouteHandler =
        httpRouteHandler;
      const skipInitialRoutes = initialGuardMode === 'unguarded' && canSkipFetchRouteInUnguarded;
      if (!skipInitialRoutes && typeof context.route === 'function') {
        try {
          await context.route('**/*', httpRouteHandler);
          routeBoundaryReady = true;
        } catch {
          routeBoundaryReady = false;
        }
      }
      // WebSocket handshakes are GET upgrades and never hit the non-safe HTTP method route.
      // Fail closed if the target URL is missing or violates SSRF (even in unguarded human
      // takeover mode on remote CDP sidecars so pages cannot connect to local CDP ports),
      // then apply the effect guard. Standalone local-proxy user sessions rely on the
      // structural TCP-layer SSRF proxy and cannot hand back to an agent.
      if (!skipInitialRoutes && typeof context.routeWebSocket === 'function') {
        try {
          await context.routeWebSocket('**/*', async (webSocket) => {
            const wsUrl = typeof webSocket.url === 'function' ? webSocket.url() : '';
            if (!wsUrl) {
              await webSocket
                .close({ code: 1008, reason: 'blocked by ssrf policy' })
                .catch(() => undefined);
              return;
            }
            try {
              await requestValidator(wsUrl);
            } catch {
              await webSocket
                .close({ code: 1008, reason: 'blocked by ssrf policy' })
                .catch(() => undefined);
              return;
            }
            const allowed = this.recordHostEffect(active, 'unknown');
            if (!allowed) {
              await webSocket
                .close({ code: 1008, reason: 'blocked by policy' })
                .catch(() => undefined);
              return;
            }
            try {
              webSocket.connectToServer?.();
            } catch {
              await webSocket.close().catch(() => undefined);
            }
          });
          webSocketBoundaryReady = true;
        } catch {
          webSocketBoundaryReady = false;
        }
      }
      active.httpRouteActive = routeBoundaryReady;
      active.webSocketBoundaryReady = webSocketBoundaryReady;
      active.popupBoundaryReady = popupBoundaryReady;
      active.supportsStructuredGuards =
        cdp !== null && routeBoundaryReady && webSocketBoundaryReady && popupBoundaryReady;
      this.sessions.set(input.sessionId, active);
    } catch (err) {
      await context?.close().catch(() => undefined);
      await releaseBrowser().catch(() => undefined);
      throw err;
    }
  }

  setGuardMode(sessionId: string, mode: BrowserEffectGuardMode): Promise<void> | void {
    const active = this.sessions.get(sessionId);
    if (!active) return;
    active.guardMode = mode;
    active.actionGuard = null;
    active.pressedMouseButtons = 0;
    active.blockedNavigationUrls.clear();
    if (active.liveListeners.size > 0) {
      if (mode === 'guarded') {
        void active.page.screencast
          ?.showActions?.({ cursor: 'pointer', duration: 600 })
          .catch(() => undefined);
      } else {
        void active.page.screencast?.hideActions?.().catch(() => undefined);
      }
    }
    if (!active.canSkipFetchRouteInUnguarded || !active.httpRouteHandler) {
      return;
    }
    const handler = active.httpRouteHandler;
    const nextOp = active.routeOpChain
      .catch(() => undefined)
      .then(async () => {
        if (this.sessions.get(sessionId) !== active) return;
        const desiredMode = active.guardMode;
        if (desiredMode === 'unguarded') {
          if (active.httpRouteActive && typeof active.context.unroute === 'function') {
            active.httpRouteActive = false;
            active.supportsStructuredGuards = false;
            await active.context.unroute('**/*', handler).catch(() => undefined);
          }
          return;
        }
        if (!active.httpRouteActive && typeof active.context.route === 'function') {
          try {
            await active.context.route('**/*', handler);
            if (active.guardMode === 'guarded' && this.sessions.get(sessionId) === active) {
              active.httpRouteActive = true;
              active.supportsStructuredGuards =
                active.cdp !== null &&
                active.httpRouteActive &&
                active.webSocketBoundaryReady &&
                active.popupBoundaryReady;
            } else if (typeof active.context.unroute === 'function') {
              await active.context.unroute('**/*', handler).catch(() => undefined);
            }
          } catch {
            active.httpRouteActive = false;
            active.supportsStructuredGuards = false;
          }
        }
      });
    active.routeOpChain = nextOp;
    return nextOp;
  }

  private attachPageListeners(
    active: ActivePageSession,
    page: PlaywrightPage,
    cdp: PlaywrightCdpSession | null,
  ): void {
    if (cdp) {
      cdp.on('Page.frameRequestedNavigation', (params) => {
        if (!params || typeof params !== 'object') return;
        const { reason, url } = params as { readonly reason?: unknown; readonly url?: unknown };
        if (typeof reason !== 'string') return;
        this.handleNavigationEvent(
          active,
          cdp,
          reason,
          typeof url === 'string' ? url : '',
          'requested',
        );
      });
      cdp.on('Page.frameScheduledNavigation', (params) => {
        if (!params || typeof params !== 'object') return;
        const { reason, url } = params as { readonly reason?: unknown; readonly url?: unknown };
        if (typeof reason !== 'string') return;
        this.handleNavigationEvent(
          active,
          cdp,
          reason,
          typeof url === 'string' ? url : '',
          'scheduled',
        );
      });
    }
    page.on('popup', (newPage) => {
      this.handlePopupPage(active, newPage, true);
    });
    page.on('framenavigated', (frame) => {
      if (page !== active.page) return;
      if (typeof page.mainFrame === 'function' && frame !== page.mainFrame()) return;
      this.scheduleNavigationSync(active);
    });
    page.on('load', () => {
      if (page !== active.page) return;
      this.scheduleNavigationSync(active);
    });
    page.on('filechooser', (chooser) => {
      const allowed = this.recordHostEffect(active, 'upload');
      if (!allowed) {
        void chooser.cancel().catch(() => undefined);
      }
    });
    page.on('download', (download) => {
      const allowed = this.recordHostEffect(active, 'download');
      if (!allowed) {
        void download.cancel().catch(() => undefined);
        return;
      }
      void this.handleDownload(active.sessionId, download);
    });
    page.on('close', () => {
      const idx = active.pages.indexOf(page);
      if (idx === -1) return;
      active.pages.splice(idx, 1);
      if (active.pages.length === 0) {
        void this.stopLiveStream(active);
        return;
      }
      if (page !== active.page) {
        active.activePageIndex = Math.max(0, active.pages.indexOf(active.page));
        this.scheduleNavigationSync(active, true);
        return;
      }
      const nextIndex = Math.min(active.activePageIndex, active.pages.length - 1);
      active.activePageIndex = nextIndex;
      const nextPage = active.pages[nextIndex]!;
      active.page = nextPage;
      active.cdp = active.cdpByPage.get(nextPage) ?? null;
      active.pressedMouseButtons = 0;
      void this.syncActivePageAndRestartLiveStream(active, nextPage).catch(() => undefined);
      this.scheduleNavigationSync(active, true);
    });
  }

  private async restoreDesktopScreenMetrics(
    active: ActivePageSession,
    page: PlaywrightPage,
    width: number,
    height: number,
  ): Promise<void> {
    const cdp = active.cdpByPage.get(page);
    if (!cdp || page.isClosed?.()) return;
    const screenWidth = Math.max(DEFAULT_SCREEN_SIZE.width, width);
    const screenHeight = Math.max(DEFAULT_SCREEN_SIZE.height, height);
    await cdp
      .send('Emulation.setDeviceMetricsOverride', {
        mobile: false,
        width,
        height,
        deviceScaleFactor: 1,
        screenWidth,
        screenHeight,
        screenOrientation:
          width >= height
            ? { angle: 0, type: 'landscapePrimary' }
            : { angle: 0, type: 'portraitPrimary' },
      })
      .catch(() => undefined);
  }

  private async syncPageViewport(active: ActivePageSession, page: PlaywrightPage): Promise<void> {
    if (typeof page.setViewportSize !== 'function' || page.isClosed?.()) return;
    const curSize = page.viewportSize?.();
    if (
      !curSize ||
      curSize.width !== active.viewportSize.width ||
      curSize.height !== active.viewportSize.height
    ) {
      try {
        await page.setViewportSize(active.viewportSize);
        await this.restoreDesktopScreenMetrics(
          active,
          page,
          active.viewportSize.width,
          active.viewportSize.height,
        );
      } catch {
        // Ignore transient viewport sync failures while a page is closing.
      }
    }
  }

  private async syncActivePageAndRestartLiveStream(
    active: ActivePageSession,
    targetPage: PlaywrightPage,
    options?: { readonly bringToFront?: boolean | undefined },
  ): Promise<void> {
    await this.enqueueLiveOp(active, async () => {
      if (
        !this.sessions.has(active.sessionId) ||
        active.page !== targetPage ||
        targetPage.isClosed?.()
      ) {
        return;
      }
      if (active.liveListeners.size > 0 || active.liveStopper) {
        await this.stopLiveStreamLocked(active).catch(() => undefined);
      }
      if (
        !this.sessions.has(active.sessionId) ||
        active.page !== targetPage ||
        targetPage.isClosed?.()
      ) {
        return;
      }
      await this.syncPageViewport(active, targetPage);
      if (options?.bringToFront) {
        await targetPage.bringToFront?.().catch(() => undefined);
      }
      if (
        this.sessions.has(active.sessionId) &&
        active.page === targetPage &&
        !targetPage.isClosed?.() &&
        active.liveListeners.size > 0
      ) {
        await this.startLiveStreamLocked(active).catch(() => undefined);
      }
    });
  }

  private scheduleNavigationSync(active: ActivePageSession, force = false): void {
    if (!active.onNavigation) return;
    if (active.navSyncTimer !== null) {
      if (!force) return;
      clearTimeout(active.navSyncTimer);
      active.navSyncTimer = null;
    }
    active.navSyncTimer = setTimeout(() => {
      active.navSyncTimer = null;
      if (!this.sessions.has(active.sessionId) || active.page.isClosed?.()) return;
      const page = active.page;
      void page
        .title()
        .catch(() => '')
        .then((title) => {
          if (!this.sessions.has(active.sessionId) || active.page !== page || page.isClosed?.()) {
            return;
          }
          const url = page.url();
          if (!force && url === active.lastNotifiedUrl && title === active.lastNotifiedTitle) {
            return;
          }
          active.lastNotifiedUrl = url;
          active.lastNotifiedTitle = title;
          try {
            active.onNavigation?.({ url, title });
          } catch {
            // Isolate navigation observer failures from page lifecycle.
          }
        });
    }, LIVE_NAV_SYNC_DEBOUNCE_MS);
    active.navSyncTimer.unref?.();
  }

  private async attachExtraPage(
    active: ActivePageSession,
    page: PlaywrightPage,
    activate = true,
  ): Promise<void> {
    if (typeof page.url !== 'function' || typeof page.title !== 'function' || page.isClosed?.()) {
      return;
    }
    page.setDefaultTimeout?.(15_000);
    let cdp = active.cdpByPage.get(page) ?? null;
    if (!active.attachedPages.has(page)) {
      active.attachedPages.add(page);
      if (!cdp && typeof active.context.newCDPSession === 'function') {
        try {
          const session = await active.context.newCDPSession(page);
          await session.send('Page.enable');
          cdp = session;
          active.cdpByPage.set(page, cdp);
        } catch {
          cdp = null;
        }
      }
      if (page.isClosed?.() || !this.sessions.has(active.sessionId)) {
        return;
      }
      this.attachPageListeners(active, page, cdp);
    }
    if (page.isClosed?.() || !this.sessions.has(active.sessionId)) {
      return;
    }
    if (!active.pages.includes(page)) {
      if (active.pages.filter((p) => !p.isClosed?.()).length >= MAX_BROWSER_TABS) {
        void page.close().catch(() => undefined);
        return;
      }
      active.pages.push(page);
    }
    if (activate) {
      active.activePageIndex = active.pages.indexOf(page);
      active.page = page;
      active.cdp = cdp;
      active.pressedMouseButtons = 0;
      await this.syncActivePageAndRestartLiveStream(active, page, { bringToFront: true });
    }
    this.scheduleNavigationSync(active, true);
  }

  private handlePopupPage(
    active: ActivePageSession,
    page: PlaywrightPage,
    fromPopupEvent: boolean,
  ): void {
    if (active.knownPages.has(page)) return;
    if (!fromPopupEvent && active.pendingExplicitNewTabs > 0) {
      // Explicit openTab() is awaiting context.newPage(), which emits context 'page' before
      // resolving. Buffer the page until openTab() claims its own page; any other concurrent
      // pages are replayed through popup enforcement once openTab() settles.
      active.deferredContextPages.add(page);
      return;
    }
    active.deferredContextPages.delete(page);
    active.knownPages.add(page);
    const openPages = active.pages.filter((p) => !p.isClosed?.());
    if (
      openPages.length + active.pendingAttachPages.size + active.pendingExplicitNewTabs >=
      MAX_BROWSER_TABS
    ) {
      void page.close().catch(() => undefined);
      return;
    }
    const allowed = this.recordHostEffect(active, 'unknown');
    if (!allowed) {
      void page.close().catch(() => undefined);
      return;
    }
    // Reserve the tab slot synchronously while CDP attachment runs so popup bursts cannot
    // race past MAX_BROWSER_TABS before active.pages is updated.
    active.pendingAttachPages.add(page);
    // Auto-focus popups during interactive user takeover; keep agent-controlled popups in tabs[]
    // so the current action's post-click snapshot remains deterministic on the originating page.
    void this.attachExtraPage(active, page, active.guardMode === 'unguarded')
      .catch(() => undefined)
      .finally(() => {
        active.pendingAttachPages.delete(page);
      });
  }

  private recordHostEffect(
    active: ActivePageSession,
    effect: BrowserStructuredEffect,
    url?: string,
  ): boolean {
    if (active.guardMode === 'unguarded') {
      active.actionGuard?.observed.add(effect);
      return true;
    }
    const guard = active.actionGuard;
    if (guard) {
      guard.observed.add(effect);
      const allowed = guard.allow.has(effect) || guard.allow.has('unknown');
      if (!allowed) {
        guard.blocked = true;
        return false;
      }
      if (url) active.blockedNavigationUrls.delete(url);
      return true;
    }
    // External effects outside an explicit action guard are unattributable: block them and
    // make the next guarded action fail closed as unknown instead of silently allowing them.
    active.pendingUnattributedEffects.add('unknown');
    return false;
  }

  private handleNavigationEvent(
    active: ActivePageSession,
    pageCdp: PlaywrightCdpSession,
    reason: string,
    url: string,
    phase: 'requested' | 'scheduled',
  ): void {
    const effects = classifyNavigationReason(reason);
    if (effects.length === 0) return;
    let blocked = false;
    for (const effect of effects) {
      if (!this.recordHostEffect(active, effect, url)) blocked = true;
    }
    if (blocked && active.guardMode === 'guarded') {
      if (url) active.blockedNavigationUrls.set(url, Date.now());
      if (phase === 'scheduled') {
        void pageCdp.send('Page.stopLoading').catch(() => undefined);
      }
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
    const snapshot = await this.snapshot(sessionId);
    return {
      url: snapshot.url,
      title: snapshot.title,
      status,
      snapshot,
    };
  }

  private async collectTabs(active: ActivePageSession): Promise<BrowserTabInfo[]> {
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

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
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
    const tabs = await this.collectTabs(active);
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

  consumeActionEffects(sessionId: string): BrowserActionEffectReport | null {
    const active = this.sessions.get(sessionId);
    if (!active) return null;
    const report = active.lastActionEffects;
    active.lastActionEffects = null;
    return report;
  }

  private async runGuardedAction<T>(
    sessionId: string,
    active: ActivePageSession,
    options: BrowserActionGuardOptions | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    active.lastActionEffects = null;
    active.blockedNavigationUrls.clear();
    const allowedEffects = options?.allowed_effects ?? [];
    const explicitUnguarded = options?.unguarded === true;
    const bypassUnknown = allowedEffects.includes('unknown');
    if (!explicitUnguarded && (!active.supportsStructuredGuards || active.cdp === null)) {
      active.lastActionEffects = { effects: ['unknown'], blocked: true };
      return (await this.snapshot(sessionId)) as T;
    }
    if (
      !explicitUnguarded &&
      active.guardMode === 'guarded' &&
      active.pendingUnattributedEffects.size > 0 &&
      !bypassUnknown
    ) {
      active.lastActionEffects = { effects: ['unknown'], blocked: true };
      return (await this.snapshot(sessionId)) as T;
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

  private normalizeTarget(target: string | BrowserTargetSpec | undefined): BrowserTargetSpec {
    if (!target) return {};
    if (typeof target === 'string') return { selector: target };
    return target;
  }

  private resolveTargetLocator(page: PlaywrightPage, spec: BrowserTargetSpec): PlaywrightLocator {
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

  private wrapTargetError(err: unknown, spec: BrowserTargetSpec): never {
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

  async click(
    sessionId: string,
    target: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const spec = this.normalizeTarget(target);
    return await this.runGuardedAction(sessionId, active, options, async () => {
      try {
        await this.resolveTargetLocator(active.page, spec).click({ timeout: 10_000 });
      } catch (err) {
        this.wrapTargetError(err, spec);
      }
      return this.snapshot(sessionId);
    });
  }

  async type(
    sessionId: string,
    text: string,
    target?: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions & { readonly submit?: boolean | undefined },
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const spec = this.normalizeTarget(target);
    return await this.runGuardedAction(sessionId, active, options, async () => {
      if (spec.ref || spec.selector) {
        try {
          const locator = this.resolveTargetLocator(active.page, spec);
          await locator.fill(text, { timeout: 10_000 });
        } catch (err) {
          this.wrapTargetError(err, spec);
        }
      } else {
        await active.page.keyboard.insertText(text);
      }
      if (options?.submit) {
        await active.page.keyboard.press('Enter');
      }
      return this.snapshot(sessionId);
    });
  }

  async pressKey(
    sessionId: string,
    key: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    return await this.runGuardedAction(sessionId, active, options, async () => {
      await active.page.keyboard.press(key);
      return this.snapshot(sessionId);
    });
  }

  async selectOption(
    sessionId: string,
    target: string | BrowserTargetSpec,
    value: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const spec = this.normalizeTarget(target);
    return await this.runGuardedAction(sessionId, active, options, async () => {
      const locator = this.resolveTargetLocator(active.page, spec);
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
        this.wrapTargetError(err, spec);
      }
      return this.snapshot(sessionId);
    });
  }

  async hover(sessionId: string, target: string | BrowserTargetSpec): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const spec = this.normalizeTarget(target);
    const locator = this.resolveTargetLocator(active.page, spec);
    if (typeof locator.hover !== 'function') {
      throw new AiloraError('ERR_VALIDATION', 'hover is not supported by this engine');
    }
    try {
      await locator.hover({ timeout: 10_000 });
    } catch (err) {
      this.wrapTargetError(err, spec);
    }
    return this.snapshot(sessionId);
  }

  async goBack(sessionId: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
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
    return this.snapshot(sessionId);
  }

  async goForward(sessionId: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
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
    return this.snapshot(sessionId);
  }

  async reload(sessionId: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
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
    return this.snapshot(sessionId);
  }

  async wait(sessionId: string, waitMs: number): Promise<BrowserSnapshot> {
    this.requireSession(sessionId);
    const clamped = Math.min(Math.max(Math.round(waitMs), 100), 10_000);
    await new Promise<void>((resolve) => setTimeout(resolve, clamped));
    return this.snapshot(sessionId);
  }

  async listTabs(sessionId: string): Promise<readonly BrowserTabInfo[]> {
    const active = this.requireSession(sessionId);
    return this.collectTabs(active);
  }

  async switchTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const openPages = active.pages.filter((p) => !p.isClosed?.());
    if (index < 0 || index >= openPages.length) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Tab index ${index} is out of range (0..${Math.max(0, openPages.length - 1)})`,
      );
    }
    const targetPage = openPages[index]!;
    active.activePageIndex = active.pages.indexOf(targetPage);
    active.page = targetPage;
    active.cdp = active.cdpByPage.get(targetPage) ?? null;
    active.pressedMouseButtons = 0;
    await this.syncActivePageAndRestartLiveStream(active, targetPage, { bringToFront: true });
    return this.snapshot(sessionId);
  }

  async closeTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const openPages = active.pages.filter((p) => !p.isClosed?.());
    if (openPages.length <= 1) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Cannot close the last remaining browser tab; close the session instead',
      );
    }
    if (index < 0 || index >= openPages.length) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Tab index ${index} is out of range (0..${Math.max(0, openPages.length - 1)})`,
      );
    }
    const targetPage = openPages[index]!;
    const closingActive = targetPage === active.page;
    const idxInAll = active.pages.indexOf(targetPage);
    if (idxInAll >= 0) active.pages.splice(idxInAll, 1);
    await targetPage.close().catch(() => undefined);
    const remaining = active.pages.filter((p) => !p.isClosed?.());
    if (remaining.length === 0) {
      active.activePageIndex = 0;
      await this.stopLiveStream(active).catch(() => undefined);
      throw new AiloraError('ERR_CONFLICT', 'All tabs in this browser session have closed');
    }
    if (closingActive) {
      const nextPage = remaining[Math.min(index, remaining.length - 1)]!;
      active.activePageIndex = active.pages.indexOf(nextPage);
      active.page = nextPage;
      active.cdp = active.cdpByPage.get(nextPage) ?? null;
      active.pressedMouseButtons = 0;
      await this.syncActivePageAndRestartLiveStream(active, nextPage, { bringToFront: true });
    } else {
      active.activePageIndex = Math.max(0, active.pages.indexOf(active.page));
    }
    return this.snapshot(sessionId);
  }

  async openTab(sessionId: string, url?: string): Promise<BrowserSnapshot> {
    const active = this.requireSession(sessionId);
    const openPages = active.pages.filter((p) => !p.isClosed?.());
    if (
      openPages.length + active.pendingAttachPages.size + active.pendingExplicitNewTabs >=
      MAX_BROWSER_TABS
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Cannot open more than ${MAX_BROWSER_TABS} browser tabs in one session`,
      );
    }
    active.pendingExplicitNewTabs += 1;
    let newPage: PlaywrightPage;
    try {
      newPage = await active.context.newPage();
      active.deferredContextPages.delete(newPage);
      active.knownPages.add(newPage);
      active.pendingAttachPages.add(newPage);
    } finally {
      active.pendingExplicitNewTabs = Math.max(0, active.pendingExplicitNewTabs - 1);
      if (active.pendingExplicitNewTabs === 0 && active.deferredContextPages.size > 0) {
        const remainingDeferred = [...active.deferredContextPages];
        active.deferredContextPages.clear();
        for (const deferredPage of remainingDeferred) {
          this.handlePopupPage(active, deferredPage, false);
        }
      }
    }
    try {
      await this.attachExtraPage(active, newPage);
    } finally {
      active.pendingAttachPages.delete(newPage);
    }
    if (newPage.isClosed?.() || !active.pages.includes(newPage)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Cannot open more than ${MAX_BROWSER_TABS} browser tabs in one session`,
      );
    }
    if (url) {
      const response = await newPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      if ((response?.status() ?? 200) === 429) {
        throw new AiloraError(
          'ERR_CONNECTOR_RATE_LIMITED',
          `Browser hard-stopped on HTTP 429 at ${newPage.url()}; no retry/bypass is permitted`,
          { retryable: false, httpStatus: 429, details: { status: 429, hard_stop: true } },
        );
      }
    }
    return this.snapshot(sessionId);
  }

  getViewportSize(sessionId: string): { readonly width: number; readonly height: number } {
    const active = this.sessions.get(sessionId);
    const size = active?.page.viewportSize?.();
    if (size && size.width > 0 && size.height > 0) return size;
    return (
      active?.viewportSize ?? { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
    );
  }

  async resizeViewport(
    sessionId: string,
    width: number,
    height: number,
  ): Promise<{ readonly width: number; readonly height: number }> {
    const active = this.requireSession(sessionId);
    const clampedWidth = Math.min(1600, Math.max(320, Math.round(width))) & ~1;
    const clampedHeight = Math.min(1000, Math.max(360, Math.round(height))) & ~1;
    await this.enqueueLiveOp(active, async () => {
      const targetPage = active.page;
      if (!this.sessions.has(sessionId) || targetPage.isClosed?.()) return;
      const current = this.getViewportSize(sessionId);
      if (
        Math.abs(current.width - clampedWidth) <= 4 &&
        Math.abs(current.height - clampedHeight) <= 4 &&
        Math.abs(active.viewportSize.width - clampedWidth) <= 4 &&
        Math.abs(active.viewportSize.height - clampedHeight) <= 4
      ) {
        return;
      }
      if (typeof targetPage.setViewportSize !== 'function') return;
      // Serialize viewport changes inside liveOpChain and stop any active capture/screencast
      // BEFORE mutating device metrics so Chromium's Page.captureScreenshot cannot restore
      // stale pre-resize Emulation metrics on top of the new viewport.
      if (active.liveListeners.size > 0 || active.liveStopper) {
        await this.stopLiveStreamLocked(active).catch(() => undefined);
      }
      if (!this.sessions.has(sessionId)) {
        return;
      }
      if (active.page !== targetPage) {
        // A concurrent tab switch moved active.page while stopping the old stream: persist
        // the requested viewport so the queued syncActivePageAndRestartLiveStream applies it.
        active.viewportSize = { width: clampedWidth, height: clampedHeight };
        return;
      }
      if (targetPage.isClosed?.()) {
        return;
      }
      try {
        await targetPage.setViewportSize({ width: clampedWidth, height: clampedHeight });
        await this.restoreDesktopScreenMetrics(active, targetPage, clampedWidth, clampedHeight);
        active.viewportSize = { width: clampedWidth, height: clampedHeight };
      } finally {
        // Restart live streaming even if setViewportSize threw transiently; if a concurrent
        // tab switch already moved active.page to another tab, let the queued
        // syncActivePageAndRestartLiveStream handle the newly active tab cleanly.
        if (
          this.sessions.has(sessionId) &&
          active.page === targetPage &&
          !targetPage.isClosed?.() &&
          active.liveListeners.size > 0 &&
          !active.liveStopper
        ) {
          await this.startLiveStreamLocked(active).catch(() => undefined);
        }
      }
    });
    return this.getViewportSize(sessionId);
  }

  private emitLiveFrame(active: ActivePageSession, frame: BrowserLiveFrame): void {
    active.lastLiveFrame = frame;
    for (const listener of active.liveListeners) {
      try {
        listener(frame);
      } catch {
        // Isolate misbehaving subscriber from other viewers.
      }
    }
  }

  private async captureAndEmitSingleLiveFrame(active: ActivePageSession): Promise<void> {
    if (active.liveListeners.size === 0 || active.page.isClosed?.()) return;
    const targetPage = active.page;
    try {
      let data: Buffer | null = null;
      let cdpTimedOut = false;
      const cdp = active.cdp;
      if (cdp) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Prefer unclipped CDP Page.captureScreenshot so Chromium never saves/restores
          // Emulation device metrics and avoids Playwright's slower stability-wait roundtrips.
          const res = (await Promise.race([
            cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                cdpTimedOut = true;
                reject(new Error('cdp_capture_timeout'));
              }, 4_000);
              timer.unref?.();
            }),
          ])) as { readonly data?: unknown } | null;
          if (res && typeof res.data === 'string' && res.data.length > 0) {
            const decoded = Buffer.from(res.data, 'base64');
            if (decoded.byteLength > 0) data = decoded;
          }
        } catch {
          // Fall back to Playwright page.screenshot() unless the renderer timed out.
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      if (!data && !cdpTimedOut) {
        if (
          active.liveListeners.size === 0 ||
          active.page !== targetPage ||
          targetPage.isClosed?.()
        ) {
          return;
        }
        data = await targetPage.screenshot({ type: 'jpeg', quality: 72, timeout: 4_000 });
      }
      if (
        !data ||
        data.byteLength === 0 ||
        active.liveListeners.size === 0 ||
        active.page !== targetPage ||
        targetPage.isClosed?.()
      ) {
        return;
      }
      const size = targetPage.viewportSize?.() ?? active.viewportSize;
      this.emitLiveFrame(active, {
        data,
        mimeType: 'image/jpeg',
        viewportWidth: size.width,
        viewportHeight: size.height,
        timestamp: Date.now(),
      });
    } catch {
      // Ignore transient capture errors while page is navigating.
    }
  }

  private scheduleLiveFramePulse(active: ActivePageSession): void {
    if (active.liveListeners.size === 0 || active.liveRefreshTimer !== null) return;
    active.liveRefreshTimer = setTimeout(() => {
      active.liveRefreshTimer = null;
      void this.enqueueLiveOp(active, async () => {
        if (
          !this.sessions.has(active.sessionId) ||
          active.liveStreamActive ||
          active.liveListeners.size === 0
        ) {
          return;
        }
        await this.captureAndEmitSingleLiveFrame(active);
      }).catch(() => undefined);
    }, 120);
    active.liveRefreshTimer.unref?.();
  }

  private enqueueLiveOp(active: ActivePageSession, op: () => Promise<void>): Promise<void> {
    const next = active.liveOpChain.then(op, op);
    active.liveOpChain = next.catch(() => undefined);
    return next;
  }

  private async stopLiveStreamLocked(active: ActivePageSession): Promise<void> {
    active.liveStreamGen += 1;
    active.liveStreamActive = false;
    if (active.liveRefreshTimer !== null) {
      clearTimeout(active.liveRefreshTimer);
      active.liveRefreshTimer = null;
    }
    const stopper = active.liveStopper;
    active.liveStopper = null;
    if (stopper) {
      await stopper().catch(() => undefined);
    }
  }

  private async stopLiveStream(active: ActivePageSession): Promise<void> {
    await this.enqueueLiveOp(active, () => this.stopLiveStreamLocked(active));
  }

  private async startLiveStreamLocked(active: ActivePageSession): Promise<void> {
    if (active.liveStopper || active.liveListeners.size === 0) return;
    const gen = ++active.liveStreamGen;
    const targetPage = active.page;
    const isStale = () =>
      active.liveStreamGen !== gen ||
      active.liveListeners.size === 0 ||
      active.page !== targetPage ||
      !this.sessions.has(active.sessionId) ||
      Boolean(targetPage.isClosed?.());
    const size = targetPage.viewportSize?.() ?? active.viewportSize;
    // Always push an immediate frame so static pages render instantaneously on connect.
    await this.captureAndEmitSingleLiveFrame(active);
    if (isStale()) return;

    // ADR-0106: prefer direct CDP `Page.startScreencast` (`everyNthFrame: 1`) with paced
    // `Page.screencastFrameAck` (~22 FPS ceiling) instead of Playwright's `page.screencast.start`,
    // which ignores `fps` on Chromium and floods ~60-76 FPS with 5 in-flight frames.
    const cdp = active.cdp;
    if (cdp) {
      let nextAckAt = 0;
      let ackTimer: ReturnType<typeof setTimeout> | null = null;
      const pendingAcks: Array<{ readonly ackId: number; readonly dueAt: number }> = [];
      const flushAllPendingAcks = (): void => {
        if (ackTimer !== null) {
          clearTimeout(ackTimer);
          ackTimer = null;
        }
        while (pendingAcks.length > 0) {
          const entry = pendingAcks.shift()!;
          void cdp
            .send('Page.screencastFrameAck', { sessionId: entry.ackId })
            .catch(() => undefined);
        }
      };
      const drainDueAcks = (): void => {
        ackTimer = null;
        const now = Date.now();
        while (pendingAcks.length > 0 && pendingAcks[0]!.dueAt <= now) {
          const entry = pendingAcks.shift()!;
          void cdp
            .send('Page.screencastFrameAck', { sessionId: entry.ackId })
            .catch(() => undefined);
        }
        if (pendingAcks.length > 0) {
          const waitMs = Math.max(1, pendingAcks[0]!.dueAt - Date.now());
          ackTimer = setTimeout(drainDueAcks, waitMs);
          ackTimer.unref?.();
        }
      };
      const scheduleAck = (ackId: number, dueAt: number, now: number): void => {
        if (dueAt <= now && pendingAcks.length === 0) {
          void cdp.send('Page.screencastFrameAck', { sessionId: ackId }).catch(() => undefined);
          return;
        }
        pendingAcks.push({ ackId, dueAt });
        if (ackTimer === null) {
          const waitMs = Math.max(1, pendingAcks[0]!.dueAt - now);
          ackTimer = setTimeout(drainDueAcks, waitMs);
          ackTimer.unref?.();
        }
      };
      const onFrame = (params: unknown): void => {
        if (!params || typeof params !== 'object') return;
        const p = params as {
          readonly data?: unknown;
          readonly sessionId?: unknown;
          readonly metadata?: {
            readonly deviceWidth?: unknown;
            readonly deviceHeight?: unknown;
            readonly timestamp?: unknown;
          };
        };
        const ackId = typeof p.sessionId === 'number' ? p.sessionId : null;
        if (isStale()) {
          if (ackId !== null) {
            void cdp.send('Page.screencastFrameAck', { sessionId: ackId }).catch(() => undefined);
          }
          return;
        }
        if (typeof p.data !== 'string' || !p.data) {
          if (ackId !== null) scheduleAck(ackId, Date.now(), Date.now());
          return;
        }
        const decodedBytes = Buffer.from(p.data, 'base64');
        if (decodedBytes.byteLength === 0) {
          if (ackId !== null) scheduleAck(ackId, Date.now(), Date.now());
          return;
        }
        const now = Date.now();
        nextAckAt =
          nextAckAt === 0 ? now : Math.max(now, nextAckAt + MIN_SCREENCAST_FRAME_INTERVAL_MS);
        const vw =
          typeof p.metadata?.deviceWidth === 'number' && p.metadata.deviceWidth > 0
            ? p.metadata.deviceWidth
            : size.width;
        const vh =
          typeof p.metadata?.deviceHeight === 'number' && p.metadata.deviceHeight > 0
            ? p.metadata.deviceHeight
            : size.height;
        this.emitLiveFrame(active, {
          data: decodedBytes,
          mimeType: 'image/jpeg',
          viewportWidth: vw,
          viewportHeight: vh,
          timestamp: now,
        });
        if (ackId !== null) {
          scheduleAck(ackId, nextAckAt, now);
        }
      };
      try {
        if (active.guardMode === 'guarded') {
          await targetPage.screencast
            ?.showActions?.({ cursor: 'pointer', duration: 600 })
            .catch(() => undefined);
        }
        if (isStale()) {
          await targetPage.screencast?.hideActions?.().catch(() => undefined);
          return;
        }
        cdp.on('Page.screencastFrame', onFrame);
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 68,
          maxWidth: size.width,
          maxHeight: size.height,
          everyNthFrame: 1,
        });
        const stopper = async () => {
          active.liveStreamActive = false;
          flushAllPendingAcks();
          cdp.off?.('Page.screencastFrame', onFrame);
          await cdp.send('Page.stopScreencast').catch(() => undefined);
          await targetPage.screencast?.hideActions?.().catch(() => undefined);
        };
        if (isStale()) {
          await stopper().catch(() => undefined);
          return;
        }
        active.liveStreamActive = true;
        active.liveStopper = stopper;
        return;
      } catch {
        flushAllPendingAcks();
        cdp.off?.('Page.screencastFrame', onFrame);
        await targetPage.screencast?.hideActions?.().catch(() => undefined);
        // Fall through to Playwright screencast fallback when raw CDP is unsupported.
      }
    }

    if (isStale()) return;
    if (targetPage.screencast && typeof targetPage.screencast.start === 'function') {
      try {
        if (active.guardMode === 'guarded') {
          await targetPage.screencast
            .showActions?.({ cursor: 'pointer', duration: 600 })
            .catch(() => undefined);
        }
        if (isStale()) {
          await targetPage.screencast.hideActions?.().catch(() => undefined);
          return;
        }
        let lastFallbackFrameAt = 0;
        await targetPage.screencast.start({
          quality: 68,
          fps: 15,
          size: { width: size.width, height: size.height },
          onFrame: async (frame) => {
            if (isStale() || !frame.data || frame.data.byteLength === 0) return;
            const now = Date.now();
            const delay = Math.max(
              0,
              MIN_SCREENCAST_FRAME_INTERVAL_MS - (now - lastFallbackFrameAt),
            );
            lastFallbackFrameAt = now;
            this.emitLiveFrame(active, {
              data: frame.data,
              mimeType: 'image/jpeg',
              viewportWidth: frame.viewportWidth || size.width,
              viewportHeight: frame.viewportHeight || size.height,
              timestamp: frame.timestamp || now,
            });
            if (delay > 0) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, delay);
                t.unref?.();
              });
            }
          },
        });
        const stopper = async () => {
          active.liveStreamActive = false;
          await targetPage.screencast?.hideActions?.().catch(() => undefined);
          await targetPage.screencast?.stop().catch(() => undefined);
        };
        if (isStale()) {
          await stopper().catch(() => undefined);
          return;
        }
        active.liveStreamActive = true;
        active.liveStopper = stopper;
      } catch {
        await targetPage.screencast?.hideActions?.().catch(() => undefined);
        // Keep single-shot capture fallback if screencast is unsupported (e.g. test fakes).
      }
    }
  }

  async subscribeLiveFrames(
    sessionId: string,
    listener: BrowserLiveFrameListener,
  ): Promise<() => void> {
    const active = this.requireSession(sessionId);
    active.liveListeners.add(listener);
    if (active.lastLiveFrame) {
      try {
        listener(active.lastLiveFrame);
      } catch {
        // ignore listener failure
      }
    }
    await this.enqueueLiveOp(active, () => this.startLiveStreamLocked(active));
    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      active.liveListeners.delete(listener);
      if (active.liveListeners.size === 0) {
        void this.stopLiveStream(active);
      }
    };
  }

  async releaseHeldLiveInputs(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active || active.pressedMouseButtons === 0) return;
    const held = active.pressedMouseButtons;
    active.pressedMouseButtons = 0;
    const size = this.getViewportSize(sessionId);
    const x = Math.round(size.width / 2);
    const y = Math.round(size.height / 2);
    const buttons: Array<{ readonly name: 'left' | 'right' | 'middle'; readonly bit: number }> = [
      { name: 'left', bit: 1 },
      { name: 'right', bit: 2 },
      { name: 'middle', bit: 4 },
    ];
    let remaining = held;
    for (const { name, bit } of buttons) {
      if ((held & bit) === 0) continue;
      remaining &= ~bit;
      if (active.cdp) {
        await active.cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button: name,
            buttons: remaining,
            modifiers: 0,
            clickCount: 1,
          })
          .catch(() => undefined);
      } else {
        await active.page.mouse.up?.({ button: name, clickCount: 1 }).catch(() => undefined);
      }
    }
  }

  async dispatchLiveInput(sessionId: string, frame: BrowserLiveClientFrame): Promise<void> {
    const active = this.requireSession(sessionId);
    const page = active.page;
    const cdp = active.cdp;
    switch (frame.type) {
      case 'mouse': {
        const button = frame.button ?? 'left';
        const clickCount = frame.click_count ?? 1;
        const modifiers = frame.modifiers ?? 0;
        if (cdp) {
          const mask = mouseButtonBitmask(button);
          if (frame.event === 'move') {
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: frame.x,
              y: frame.y,
              button: 'none',
              buttons: active.pressedMouseButtons,
              modifiers,
            });
          } else if (frame.event === 'down') {
            const nextButtons = active.pressedMouseButtons | mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: frame.x,
              y: frame.y,
              button,
              buttons: nextButtons,
              modifiers,
              clickCount,
            });
            active.pressedMouseButtons = nextButtons;
          } else if (frame.event === 'up') {
            const nextButtons = active.pressedMouseButtons & ~mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: frame.x,
              y: frame.y,
              button,
              buttons: nextButtons,
              modifiers,
              clickCount,
            });
            active.pressedMouseButtons = nextButtons;
          } else if (frame.event === 'dblclick') {
            for (const c of [1, 2]) {
              const pressed = active.pressedMouseButtons | mask;
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: frame.x,
                y: frame.y,
                button,
                buttons: pressed,
                modifiers,
                clickCount: c,
              });
              active.pressedMouseButtons = pressed;
              const released = active.pressedMouseButtons & ~mask;
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: frame.x,
                y: frame.y,
                button,
                buttons: released,
                modifiers,
                clickCount: c,
              });
              active.pressedMouseButtons = released;
            }
          } else {
            const pressed = active.pressedMouseButtons | mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: frame.x,
              y: frame.y,
              button,
              buttons: pressed,
              modifiers,
              clickCount,
            });
            active.pressedMouseButtons = pressed;
            const released = active.pressedMouseButtons & ~mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: frame.x,
              y: frame.y,
              button,
              buttons: released,
              modifiers,
              clickCount,
            });
            active.pressedMouseButtons = released;
          }
        } else if (frame.event === 'move') {
          await page.mouse.move?.(frame.x, frame.y);
        } else if (frame.event === 'down') {
          await page.mouse.move?.(frame.x, frame.y);
          await page.mouse.down?.({ button, clickCount });
          active.pressedMouseButtons |= mouseButtonBitmask(button);
        } else if (frame.event === 'up') {
          await page.mouse.move?.(frame.x, frame.y);
          await page.mouse.up?.({ button, clickCount });
          active.pressedMouseButtons &= ~mouseButtonBitmask(button);
        } else if (frame.event === 'dblclick') {
          await page.mouse.dblclick?.(frame.x, frame.y, { button });
        } else {
          await page.mouse.click?.(frame.x, frame.y, { button, clickCount });
        }
        if (!active.liveStreamActive) this.scheduleLiveFramePulse(active);
        return;
      }
      case 'wheel': {
        if (cdp) {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: frame.x,
            y: frame.y,
            deltaX: frame.delta_x,
            deltaY: frame.delta_y,
            modifiers: frame.modifiers ?? 0,
          });
        } else {
          await page.mouse.move?.(frame.x, frame.y);
          await page.mouse.wheel(frame.delta_x, frame.delta_y);
        }
        if (!active.liveStreamActive) this.scheduleLiveFramePulse(active);
        return;
      }
      case 'key': {
        if (frame.event === 'down') {
          await page.keyboard.down?.(frame.key);
        } else if (frame.event === 'up') {
          await page.keyboard.up?.(frame.key);
        } else {
          await page.keyboard.press(frame.key);
        }
        if (!active.liveStreamActive) this.scheduleLiveFramePulse(active);
        return;
      }
      case 'insert_text': {
        // Direct CDP Input.insertText handles CJK IME composition & pasted text cleanly without Playwright wrapper overhead.
        if (cdp) {
          await cdp.send('Input.insertText', { text: frame.text });
        } else {
          await page.keyboard.insertText(frame.text);
        }
        if (!active.liveStreamActive) this.scheduleLiveFramePulse(active);
        return;
      }
      default:
        return;
    }
  }

  async exportStorageState(sessionId: string): Promise<unknown> {
    const active = this.requireSession(sessionId);
    if (typeof active.context.storageState !== 'function') {
      return { cookies: [], origins: [] };
    }
    // Return full context storageState (preserving valid non-root Path=/... cookies) and rely
    // on BrowserSessionManager.filterStorageStateForOrigin for strict RFC 6265/6454 origin scoping.
    return await active.context.storageState();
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
    const active = this.requireSession(sessionId);
    active.actionGuard = null;
    // On handback the agent re-reads the page state rather than trusting cached snapshot;
    // guardMode is restored by BrowserSessionManager only after URL policy validation succeeds.
    return this.snapshot(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active) return;
    this.sessions.delete(sessionId);
    if (active.navSyncTimer !== null) {
      clearTimeout(active.navSyncTimer);
      active.navSyncTimer = null;
    }
    active.liveListeners.clear();
    await this.stopLiveStream(active).catch(() => undefined);
    await active.context.close().catch(() => undefined);
    await active.releaseBrowser().catch(() => undefined);
  }

  async dispose(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.close(id).catch(() => undefined)));
    await this.localDriver?.dispose().catch(() => undefined);
  }

  private async withVerificationGuardMode<T>(
    active: ActivePageSession,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = active.guardMode;
    active.guardMode = 'unguarded';
    try {
      return await run();
    } finally {
      active.guardMode = previous;
    }
  }

  async verifyHtml(sessionId: string, html: string): Promise<BrowserHtmlEngineVerification> {
    const active = this.requireSession(sessionId);
    return await this.withVerificationGuardMode(active, () => this.runVerifyHtml(sessionId, html));
  }

  private async runVerifyHtml(
    sessionId: string,
    html: string,
  ): Promise<BrowserHtmlEngineVerification> {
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
    return await this.withVerificationGuardMode(active, () =>
      this.runVerifyBundle(sessionId, input),
    );
  }

  private async runVerifyBundle(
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
      const rawWebglProbe = await tolerateNonDeadline(
        () =>
          page!.evaluate(() => {
            const g = globalThis as unknown as {
              document?: {
                querySelector?: (sel: string) => unknown;
                createElement?: (tag: string) => {
                  getContext?: (kind: string) => unknown;
                };
              };
            };
            const hasCanvas = Boolean(g.document?.querySelector?.('canvas'));
            let webglAvailable = false;
            try {
              const probeCanvas = g.document?.createElement?.('canvas');
              const gl =
                probeCanvas?.getContext?.('webgl2') ??
                probeCanvas?.getContext?.('webgl') ??
                probeCanvas?.getContext?.('experimental-webgl');
              webglAvailable = Boolean(gl);
            } catch {
              webglAvailable = false;
            }
            return { hasCanvas, webglAvailable };
          }),
        undefined,
      );
      const webglProbe =
        rawWebglProbe &&
        typeof rawWebglProbe === 'object' &&
        typeof rawWebglProbe.webglAvailable === 'boolean'
          ? rawWebglProbe
          : undefined;
      if (webglProbe && !webglProbe.webglAvailable) {
        const mentionsWebgl = [...consoleErrors, ...pageErrors].some((line) => /webgl/i.test(line));
        if (webglProbe.hasCanvas || mentionsWebgl) {
          findings.push(
            'Verification browser lacks WebGL support (webgl_available=false); 3D/WebGL rendering cannot be verified in this browser environment.',
          );
        }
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
        ...(webglProbe !== undefined ? { webgl_available: webglProbe.webglAvailable } : {}),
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
