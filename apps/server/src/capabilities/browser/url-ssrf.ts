import { isIP } from 'node:net';
import {
  AiloraError,
  isInternalEgressHostname,
  type BrowserStructuredEffect,
} from '@ailora/protocol';
import { validateOutboundUrl } from '../../vault/index.js';
import {
  SAFE_HTTP_METHODS,
  type ActivePageSession,
  type PlaywrightBrowser,
  type PlaywrightBrowserCdpSession,
  type PlaywrightContext,
  type PlaywrightRouteHandler,
} from './types.js';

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

export async function resolveCleanBrowserUserAgent(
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

export function createHttpRouteHandler(
  active: ActivePageSession,
  requestValidator: (url: string) => Promise<void>,
  recordEffect: (effect: BrowserStructuredEffect) => boolean,
): PlaywrightRouteHandler {
  return async (route) => {
    const requestUrl = route.request().url();
    try {
      await requestValidator(requestUrl);
    } catch {
      await route.abort('blockedbyclient').catch(() => undefined);
      return;
    }
    const method = route.request().method().toUpperCase();
    if (!SAFE_HTTP_METHODS.has(method)) {
      const allowed = recordEffect('unsafe_http_method');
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
}

/**
 * WebSocket handshakes are GET upgrades and never hit the non-safe HTTP method route.
 * Fail closed if the target URL is missing or violates SSRF (even in unguarded human
 * takeover mode on remote CDP sidecars so pages cannot connect to local CDP ports),
 * then apply the effect guard. Standalone local-proxy user sessions rely on the
 * structural TCP-layer SSRF proxy and cannot hand back to an agent.
 */
export async function attachWebSocketRouteGuard(
  context: PlaywrightContext,
  requestValidator: (url: string) => Promise<void>,
  recordEffect: (effect: BrowserStructuredEffect) => boolean,
): Promise<boolean> {
  if (typeof context.routeWebSocket !== 'function') return false;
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
      const allowed = recordEffect('unknown');
      if (!allowed) {
        await webSocket.close({ code: 1008, reason: 'blocked by policy' }).catch(() => undefined);
        return;
      }
      try {
        webSocket.connectToServer?.();
      } catch {
        await webSocket.close().catch(() => undefined);
      }
    });
    return true;
  } catch {
    return false;
  }
}

export function enqueueGuardModeRouteToggle(
  sessions: ReadonlyMap<string, ActivePageSession>,
  sessionId: string,
  active: ActivePageSession,
): Promise<void> | void {
  if (!active.canSkipFetchRouteInUnguarded || !active.httpRouteHandler) {
    return;
  }
  const handler = active.httpRouteHandler;
  const nextOp = active.routeOpChain
    .catch(() => undefined)
    .then(async () => {
      if (sessions.get(sessionId) !== active) return;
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
          if (active.guardMode === 'guarded' && sessions.get(sessionId) === active) {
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
