import { readFileSync, statSync } from 'node:fs';
import { AiloraError, type BrowserStructuredEffect } from '@ailora/protocol';
import { guessMimeType } from '../../config/workspace-fs.js';
import type { LocalBrowserDriver } from '../local-browser-driver.js';
import { saveQuarantinedDownload } from '../quarantine.js';
import { stopLiveStream, syncActivePageAndRestartLiveStream } from './cdp-input.js';
import {
  DEFAULT_SCREEN_SIZE,
  DEFAULT_VIEWPORT,
  LIVE_NAV_SYNC_DEBOUNCE_MS,
  MAX_BROWSER_TABS,
  type ActivePageSession,
  type BrowserEffectGuardMode,
  type BrowserOpenInput,
  type PlaywrightBrowser,
  type PlaywrightCdpSession,
  type PlaywrightChromium,
  type PlaywrightContext,
  type PlaywrightDownload,
  type PlaywrightLoader,
  type PlaywrightPage,
} from './types.js';
import {
  attachWebSocketRouteGuard,
  createHttpRouteHandler,
  enqueueGuardModeRouteToggle,
  resolveCleanBrowserUserAgent,
  sanitizeHeadlessUserAgent,
  validateBrowserRequestUrl,
} from './url-ssrf.js';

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

function recordHostEffect(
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

function handleNavigationEvent(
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
    if (!recordHostEffect(active, effect, url)) blocked = true;
  }
  if (blocked && active.guardMode === 'guarded') {
    if (url) active.blockedNavigationUrls.set(url, Date.now());
    if (phase === 'scheduled') {
      void pageCdp.send('Page.stopLoading').catch(() => undefined);
    }
  }
}

async function handleDownload(
  sessions: ReadonlyMap<string, ActivePageSession>,
  sessionId: string,
  download: PlaywrightDownload,
): Promise<void> {
  const active = sessions.get(sessionId);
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

function scheduleNavigationSync(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  force = false,
): void {
  if (!active.onNavigation) return;
  if (active.navSyncTimer !== null) {
    if (!force) return;
    clearTimeout(active.navSyncTimer);
    active.navSyncTimer = null;
  }
  active.navSyncTimer = setTimeout(() => {
    active.navSyncTimer = null;
    if (!sessions.has(active.sessionId) || active.page.isClosed?.()) return;
    const page = active.page;
    void page
      .title()
      .catch(() => '')
      .then((title) => {
        if (!sessions.has(active.sessionId) || active.page !== page || page.isClosed?.()) {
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

function attachPageListeners(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  page: PlaywrightPage,
  cdp: PlaywrightCdpSession | null,
): void {
  if (cdp) {
    cdp.on('Page.frameRequestedNavigation', (params) => {
      if (!params || typeof params !== 'object') return;
      const { reason, url } = params as { readonly reason?: unknown; readonly url?: unknown };
      if (typeof reason !== 'string') return;
      handleNavigationEvent(active, cdp, reason, typeof url === 'string' ? url : '', 'requested');
    });
    cdp.on('Page.frameScheduledNavigation', (params) => {
      if (!params || typeof params !== 'object') return;
      const { reason, url } = params as { readonly reason?: unknown; readonly url?: unknown };
      if (typeof reason !== 'string') return;
      handleNavigationEvent(active, cdp, reason, typeof url === 'string' ? url : '', 'scheduled');
    });
  }
  page.on('popup', (newPage) => {
    handlePopupPage(sessions, active, newPage, true);
  });
  page.on('framenavigated', (frame) => {
    if (page !== active.page) return;
    if (typeof page.mainFrame === 'function' && frame !== page.mainFrame()) return;
    scheduleNavigationSync(sessions, active);
  });
  page.on('load', () => {
    if (page !== active.page) return;
    scheduleNavigationSync(sessions, active);
  });
  page.on('filechooser', (chooser) => {
    const allowed = recordHostEffect(active, 'upload');
    if (!allowed) {
      void chooser.cancel().catch(() => undefined);
    }
  });
  page.on('download', (download) => {
    const allowed = recordHostEffect(active, 'download');
    if (!allowed) {
      void download.cancel().catch(() => undefined);
      return;
    }
    void handleDownload(sessions, active.sessionId, download);
  });
  page.on('close', () => {
    const idx = active.pages.indexOf(page);
    if (idx === -1) return;
    active.pages.splice(idx, 1);
    if (active.pages.length === 0) {
      void stopLiveStream(active);
      return;
    }
    if (page !== active.page) {
      active.activePageIndex = Math.max(0, active.pages.indexOf(active.page));
      scheduleNavigationSync(sessions, active, true);
      return;
    }
    const nextIndex = Math.min(active.activePageIndex, active.pages.length - 1);
    active.activePageIndex = nextIndex;
    const nextPage = active.pages[nextIndex]!;
    active.page = nextPage;
    active.cdp = active.cdpByPage.get(nextPage) ?? null;
    active.pressedMouseButtons = 0;
    void syncActivePageAndRestartLiveStream(sessions, active, nextPage).catch(() => undefined);
    scheduleNavigationSync(sessions, active, true);
  });
}

async function attachExtraPage(
  sessions: ReadonlyMap<string, ActivePageSession>,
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
    if (page.isClosed?.() || !sessions.has(active.sessionId)) {
      return;
    }
    attachPageListeners(sessions, active, page, cdp);
  }
  if (page.isClosed?.() || !sessions.has(active.sessionId)) {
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
    await syncActivePageAndRestartLiveStream(sessions, active, page, { bringToFront: true });
  }
  scheduleNavigationSync(sessions, active, true);
}

function handlePopupPage(
  sessions: ReadonlyMap<string, ActivePageSession>,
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
  const allowed = recordHostEffect(active, 'unknown');
  if (!allowed) {
    void page.close().catch(() => undefined);
    return;
  }
  // Reserve the tab slot synchronously while CDP attachment runs so popup bursts cannot
  // race past MAX_BROWSER_TABS before active.pages is updated.
  active.pendingAttachPages.add(page);
  // Auto-focus popups during interactive user takeover; keep agent-controlled popups in tabs[]
  // so the current action's post-click snapshot remains deterministic on the originating page.
  void attachExtraPage(sessions, active, page, active.guardMode === 'unguarded')
    .catch(() => undefined)
    .finally(() => {
      active.pendingAttachPages.delete(page);
    });
}

export async function openBrowserSession(
  sessions: Map<string, ActivePageSession>,
  deps: {
    readonly loadPlaywright?: PlaywrightLoader | undefined;
    readonly localDriver?: LocalBrowserDriver | undefined;
    readonly userAgentProbeTimeoutMs: number;
  },
  input: BrowserOpenInput,
): Promise<void> {
  const trimmedCdpUrl = input.cdpUrl.trim();
  const isLocalBrowser = !trimmedCdpUrl && Boolean(deps.localDriver);
  let browser: PlaywrightBrowser;
  let releaseBrowser: () => Promise<void>;
  if (trimmedCdpUrl) {
    const pw = deps.loadPlaywright
      ? await deps.loadPlaywright()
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
  } else if (deps.localDriver) {
    const lease = await deps.localDriver.acquire();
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
            deps.userAgentProbeTimeoutMs,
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
    attachPageListeners(sessions, active, page, cdp);
    // Popup/new pages are an external effect channel that does not appear on the primary
    // page's CDP session or as a non-safe request. Any new page is recorded as unknown and
    // closed unless the active guard explicitly allows unknown (human takeover or fresh once).
    const onNewPage = (newPage: PlaywrightPage): void => {
      handlePopupPage(sessions, active, newPage, false);
    };
    try {
      if (typeof context.on === 'function') {
        context.on('page', onNewPage);
        popupBoundaryReady = true;
      }
    } catch {
      popupBoundaryReady = false;
    }
    const recordEffect = (effect: BrowserStructuredEffect): boolean =>
      recordHostEffect(active, effect);
    const httpRouteHandler = createHttpRouteHandler(active, requestValidator, recordEffect);
    active.httpRouteHandler = httpRouteHandler;
    const skipInitialRoutes = initialGuardMode === 'unguarded' && canSkipFetchRouteInUnguarded;
    if (!skipInitialRoutes && typeof context.route === 'function') {
      try {
        await context.route('**/*', httpRouteHandler);
        routeBoundaryReady = true;
      } catch {
        routeBoundaryReady = false;
      }
    }
    if (!skipInitialRoutes) {
      webSocketBoundaryReady = await attachWebSocketRouteGuard(
        context,
        requestValidator,
        recordEffect,
      );
    }
    active.httpRouteActive = routeBoundaryReady;
    active.webSocketBoundaryReady = webSocketBoundaryReady;
    active.popupBoundaryReady = popupBoundaryReady;
    active.supportsStructuredGuards =
      cdp !== null && routeBoundaryReady && webSocketBoundaryReady && popupBoundaryReady;
    sessions.set(input.sessionId, active);
  } catch (err) {
    await context?.close().catch(() => undefined);
    await releaseBrowser().catch(() => undefined);
    throw err;
  }
}

export function setSessionGuardMode(
  sessions: ReadonlyMap<string, ActivePageSession>,
  sessionId: string,
  mode: BrowserEffectGuardMode,
): Promise<void> | void {
  const active = sessions.get(sessionId);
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
  return enqueueGuardModeRouteToggle(sessions, sessionId, active);
}

export async function switchSessionTab(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  index: number,
): Promise<void> {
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
  await syncActivePageAndRestartLiveStream(sessions, active, targetPage, { bringToFront: true });
}

export async function closeSessionTab(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  index: number,
): Promise<void> {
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
    await stopLiveStream(active).catch(() => undefined);
    throw new AiloraError('ERR_CONFLICT', 'All tabs in this browser session have closed');
  }
  if (closingActive) {
    const nextPage = remaining[Math.min(index, remaining.length - 1)]!;
    active.activePageIndex = active.pages.indexOf(nextPage);
    active.page = nextPage;
    active.cdp = active.cdpByPage.get(nextPage) ?? null;
    active.pressedMouseButtons = 0;
    await syncActivePageAndRestartLiveStream(sessions, active, nextPage, { bringToFront: true });
  } else {
    active.activePageIndex = Math.max(0, active.pages.indexOf(active.page));
  }
}

export async function openSessionTab(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  url?: string,
): Promise<void> {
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
        handlePopupPage(sessions, active, deferredPage, false);
      }
    }
  }
  try {
    await attachExtraPage(sessions, active, newPage);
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
}

export async function closeBrowserSession(
  sessions: Map<string, ActivePageSession>,
  sessionId: string,
): Promise<void> {
  const active = sessions.get(sessionId);
  if (!active) return;
  sessions.delete(sessionId);
  if (active.navSyncTimer !== null) {
    clearTimeout(active.navSyncTimer);
    active.navSyncTimer = null;
  }
  active.liveListeners.clear();
  await stopLiveStream(active).catch(() => undefined);
  await active.context.close().catch(() => undefined);
  await active.releaseBrowser().catch(() => undefined);
}
