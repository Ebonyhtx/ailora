import type {
  BrowserActionEffectReport,
  BrowserArtifactVerificationInput,
  BrowserArtifactVerificationResult,
  BrowserBundleVerificationInput,
  BrowserDownload,
  BrowserLiveClientFrame,
  BrowserSnapshot,
  BrowserStructuredEffect,
  BrowserTabInfo,
} from '@ailora/protocol';
import type { LocalBrowserDriver } from '../local-browser-driver.js';

export type PlaywrightScreencastFrame = {
  readonly data: Buffer;
  readonly timestamp: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
};

export type PlaywrightScreencast = {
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

export interface PlaywrightLocator {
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

export type PlaywrightDownload = {
  suggestedFilename(): string;
  path(): Promise<string | null>;
  cancel(): Promise<void>;
};

export type PlaywrightConsoleMessage = {
  type(): string;
  text(): string;
};

export type PlaywrightPage = {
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

export type PlaywrightRoute = {
  request(): { url(): string; method(): string };
  fulfill(options: {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer;
  }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
};

export type PlaywrightRouteHandler = (route: PlaywrightRoute) => Promise<void> | void;

export type PlaywrightWebSocketRoute = {
  url?(): string;
  connectToServer?(): unknown;
  close(options?: { readonly code?: number; readonly reason?: string }): Promise<void>;
};

export type PlaywrightWebSocketRouteHandler = (
  route: PlaywrightWebSocketRoute,
) => Promise<void> | void;

export type PlaywrightCdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: unknown) => void): void;
  off?(event: string, listener: (params: unknown) => void): void;
  detach?(): Promise<void>;
};

export type PlaywrightContext = {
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

export type PlaywrightBrowserCdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
};

export type PlaywrightBrowser = {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
  version?(): string;
  newBrowserCDPSession?(): Promise<PlaywrightBrowserCdpSession>;
};

export type PlaywrightChromium = {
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

export interface BrowserOpenInput {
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
}

export interface BrowserHtmlEngineVerification {
  readonly ok: boolean;
  readonly errors: string[];
  readonly warnings: string[];
  readonly interactive_count: number;
}

export interface ManagedBrowserEngine {
  /** True when the engine can acquire an on-demand local headless browser without a remote CDP URL (ADR-0092). */
  readonly supportsLocalLaunch?: boolean | undefined;
  /** Pure-FS check for whether a local Chromium/Chrome binary is actually installed and ready. */
  isLocalBrowserAvailable?(): boolean;
  open(input: BrowserOpenInput): Promise<void>;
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

export interface PlaywrightBrowserEngineOptions {
  readonly loadPlaywright?: PlaywrightLoader | undefined;
  readonly localDriver?: LocalBrowserDriver | undefined;
  /** Bound in ms for CDP `Browser.getVersion` UA probing (defaults to 3000ms). */
  readonly userAgentProbeTimeoutMs?: number | undefined;
}

export interface ActionGuardState {
  readonly allow: ReadonlySet<BrowserStructuredEffect>;
  readonly observed: Set<BrowserStructuredEffect>;
  blocked: boolean;
}

export interface ActivePageSession {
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
  httpRouteHandler: PlaywrightRouteHandler | null;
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

export const MAX_ARIA_SNAPSHOT_CHARS = 24_000;
export const MAX_BROWSER_TABS = 16;
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
export const DEFAULT_SCREEN_SIZE = { width: 1920, height: 1080 } as const;
/** Minimum interval between CDP screencast frame acknowledgments (~22 FPS ceiling, ADR-0106). */
export const MIN_SCREENCAST_FRAME_INTERVAL_MS = 45;
export const LIVE_NAV_SYNC_DEBOUNCE_MS = 180;
export const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const ALL_STRUCTURED_EFFECTS: readonly BrowserStructuredEffect[] = [
  'read_only',
  'form_submit',
  'upload',
  'download',
  'unsafe_http_method',
  'unknown',
];
export const CAPTCHA_SELECTOR =
  'iframe[src*="captcha" i], .captcha, #captcha, [data-captcha], [class*="captcha" i], [id*="captcha" i]';
