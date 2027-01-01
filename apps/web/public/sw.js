// Build-time placeholders replaced by the Vite precache plugin.
const CACHE_VERSION = '__AILORA_PRECACHE_VERSION__';
const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];
const CACHE_PREFIX = 'ailora-shell-';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
// Bounded timeout for WAN fetches so hung links never freeze boot or lazy surface loads (ADR-0124).
const FETCH_TIMEOUT_MS = 14000;
// Only Vite-emitted top-level hashed assets are immutable; static media folders use
// stale-while-revalidate while unhashed entry documents revalidate on install and fetch.
const IMMUTABLE_ASSET_RE = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;
const SWR_ASSET_PREFIXES = [
  '/assets/companion/',
  '/assets/brand/',
  '/assets/editorial/',
  '/assets/app-icons/',
  '/assets/provider-logos/',
];

function isSwrAssetPath(pathname) {
  return SWR_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function getContentType(response) {
  if (!response || !response.headers || typeof response.headers.get !== 'function') {
    return '';
  }
  return String(response.headers.get('content-type') || '').toLowerCase();
}

function isHtmlResponse(response) {
  const ct = getContentType(response);
  return ct.includes('text/html') || ct.includes('application/xhtml+xml');
}

function isCacheableBasicResponse(response) {
  if (!response) return false;
  if (response.type === 'opaqueredirect') return false;
  return Boolean(response.ok && response.type === 'basic');
}

function isCacheableAssetResponse(response) {
  if (!isCacheableBasicResponse(response)) return false;
  if (isHtmlResponse(response)) return false;
  return true;
}

function fetchWithTimeout(request, init, timeoutMs = FETCH_TIMEOUT_MS) {
  if (typeof AbortController !== 'function' || typeof setTimeout !== 'function') {
    return init !== undefined ? fetch(request, init) : fetch(request);
  }
  const controller = new AbortController();
  const timerId = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      // Ignore already-aborted controllers.
    }
  }, timeoutMs);
  const fetchInit = init ? { ...init, signal: controller.signal } : { signal: controller.signal };
  return Promise.resolve()
    .then(() => fetch(request, fetchInit))
    .finally(() => {
      if (typeof clearTimeout === 'function') {
        clearTimeout(timerId);
      }
    });
}

// Per WHATWG Fetch, passing any non-empty init ({ cache } or { signal }) to fetch(request)
// downgrades request.mode from 'navigate' to 'same-origin' (Sec-Fetch-Mode: same-origin),
// which breaks Cloudflare Access 302 login detection. For top-level navigations, call
// fetch(request) with zero init arguments and apply timeout via Promise.race.
function fetchNavigateWithTimeout(request, timeoutMs = FETCH_TIMEOUT_MS) {
  if (typeof setTimeout !== 'function') {
    return fetch(request);
  }
  let timerId;
  const clearTimer = () => {
    if (timerId !== undefined && typeof clearTimeout === 'function') {
      clearTimeout(timerId);
      timerId = undefined;
    }
  };
  const fetchPromise = Promise.resolve().then(() => fetch(request));
  // Attach a no-op rejection handler so late network failures after a timeout never emit
  // unhandled rejections.
  fetchPromise.catch(() => undefined);
  const timeoutPromise = new Promise((_resolve, reject) => {
    timerId = setTimeout(() => {
      timerId = undefined;
      reject(new Error('Navigation fetch timed out'));
    }, timeoutMs);
  });
  return Promise.race([fetchPromise, timeoutPromise]).finally(clearTimer);
}

function createPrecacheRequest(url) {
  const pathname = new URL(url, self.location.origin).pathname;
  // Reuse the browser HTTP cache for content-hashed build assets and preloaded static media
  // (such as /assets/companion/ailora-idle-poster.jpg) to avoid double downloads on install.
  if (IMMUTABLE_ASSET_RE.test(pathname) || isSwrAssetPath(pathname)) {
    return new Request(url);
  }
  return new Request(url, { cache: 'reload' });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(PRECACHE_URLS.map((url) => cache.add(createPrecacheRequest(url)))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((staleKey) => caches.delete(staleKey)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached && isCacheableAssetResponse(cached)) {
    return cached;
  }
  if (cached && typeof cache.delete === 'function') {
    await cache.delete(request).catch(() => undefined);
  }
  try {
    const response = await fetchWithTimeout(request);
    // Strictly refuse caching opaque redirects, non-2xx errors, or HTML auth-redirect pages
    // (such as Cloudflare Access login redirects) for immutable JS/CSS/font bundles.
    if (
      !response ||
      response.type === 'opaqueredirect' ||
      !response.ok ||
      isHtmlResponse(response)
    ) {
      return Response.error();
    }
    if (isCacheableAssetResponse(response)) {
      await cache.put(request, response.clone()).catch(() => undefined);
    }
    return response;
  } catch {
    return Response.error();
  }
}

function staleWhileRevalidate(request, event) {
  let resolveRefresh;
  const refreshDone = new Promise((resolve) => {
    resolveRefresh = resolve;
  });
  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(refreshDone);
  }
  return (async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached && isCacheableAssetResponse(cached)) {
        void (async () => {
          try {
            const response = await fetchWithTimeout(request, { cache: 'no-cache' });
            if (isCacheableAssetResponse(response)) {
              await cache.put(request, response.clone());
            }
          } catch {
            // Silently ignore offline / timeout / background refresh failures.
          } finally {
            resolveRefresh();
          }
        })().catch(() => {});
        return cached;
      }
      try {
        const response = await fetchWithTimeout(request);
        if (!response || response.type === 'opaqueredirect' || isHtmlResponse(response)) {
          return Response.error();
        }
        if (isCacheableAssetResponse(response)) {
          await cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      } catch {
        return Response.error();
      } finally {
        resolveRefresh();
      }
    } catch {
      resolveRefresh();
      return Response.error();
    }
  })();
}

async function networkFirst(request, fallbackUrl, options) {
  const rejectHtmlAsset = Boolean(options && options.rejectHtmlAsset);
  const cache = await caches.open(CACHE_NAME);
  try {
    const response =
      request && request.mode === 'navigate'
        ? await fetchNavigateWithTimeout(request)
        : await fetchWithTimeout(request, { cache: 'no-cache' });
    if (!response) {
      const cached = await cache.match(request);
      if (cached && (!rejectHtmlAsset || isCacheableAssetResponse(cached))) {
        return cached;
      }
      return Response.error();
    }
    // ADR-0124 BLOCK #1: Never cache opaqueredirect (CF Access / SSO 302).
    // For asset requests (rejectHtmlAsset), reject opaqueredirect with Response.error()
    // (or verified cache hit) to prevent cache poisoning. For top-level navigations
    // (!rejectHtmlAsset), return the opaqueredirect response uncached so the browser
    // follows the 302 authentication redirect cleanly.
    if (response.type === 'opaqueredirect') {
      if (!rejectHtmlAsset && request.mode === 'navigate') {
        return response;
      }
      const cached = await cache.match(request);
      if (cached && isCacheableAssetResponse(cached)) {
        return cached;
      }
      return Response.error();
    }
    if (rejectHtmlAsset && (!response.ok || isHtmlResponse(response))) {
      const cached = await cache.match(request);
      if (cached && isCacheableAssetResponse(cached)) {
        return cached;
      }
      return Response.error();
    }
    const cacheable = rejectHtmlAsset
      ? isCacheableAssetResponse(response)
      : isCacheableBasicResponse(response);
    if (cacheable) {
      await cache.put(request, response.clone()).catch(() => undefined);
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached && (!rejectHtmlAsset || isCacheableAssetResponse(cached))) return cached;
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  // ADR-0124 BLOCK-2: Never intercept Cloudflare Zero Trust Access endpoints (/cdn-cgi/*).
  if (url.pathname.startsWith('/cdn-cgi/')) return;
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname === '/bundle-preview' ||
    url.pathname.startsWith('/bundle-preview/') ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/ws' ||
    url.pathname.startsWith('/ws/') ||
    url.pathname === '/ws-worker.js' ||
    url.pathname === '/voice-pcm-worklet.js' ||
    url.pathname === '/sw.js' ||
    url.pathname === '/healthz' ||
    request.headers.has('range')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, '/'));
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    if (IMMUTABLE_ASSET_RE.test(url.pathname)) {
      event.respondWith(cacheFirst(request));
    } else if (isSwrAssetPath(url.pathname)) {
      event.respondWith(staleWhileRevalidate(request, event));
    } else {
      event.respondWith(networkFirst(request, undefined, { rejectHtmlAsset: true }));
    }
    return;
  }

  event.respondWith(networkFirst(request, undefined, { rejectHtmlAsset: true }));
});

const PUSH_DEFAULT_TITLE = 'Ailora';
const PUSH_DEFAULT_BODY = '桌前有一条新提醒等你查看';
const PUSH_ICON_URL = '/assets/brand/ailora-icon-256.png';
const PUSH_BADGE_URL = '/assets/brand/ailora-icon-64.png';

function sanitizePushUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '/';
  const trimmed = rawUrl.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin !== self.location.origin) return '/';
    return `${resolved.pathname}${resolved.search}${resolved.hash}` || '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    if (event.data && typeof event.data.json === 'function') {
      payload = event.data.json();
    }
  } catch {
    payload = null;
  }

  const title =
    payload && typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim().slice(0, 120)
      : PUSH_DEFAULT_TITLE;
  const body =
    payload && typeof payload.body === 'string' && payload.body.trim()
      ? payload.body.trim().slice(0, 240)
      : PUSH_DEFAULT_BODY;
  const tag =
    payload && typeof payload.tag === 'string' && payload.tag.trim()
      ? payload.tag.trim().slice(0, 80)
      : 'ailora-update';
  const url = sanitizePushUrl(payload && payload.url);

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: PUSH_ICON_URL,
      badge: PUSH_BADGE_URL,
      tag,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  if (event.notification && typeof event.notification.close === 'function') {
    event.notification.close();
  }
  const targetPath = sanitizePushUrl(
    event.notification && event.notification.data && event.notification.data.url,
  );
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const sameOriginClient = windowClients.find((client) => {
        if (!client || typeof client.url !== 'string') return false;
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      if (sameOriginClient) {
        const navPromise =
          typeof sameOriginClient.navigate === 'function'
            ? Promise.resolve(sameOriginClient.navigate(targetUrl)).catch(() => sameOriginClient)
            : Promise.resolve(sameOriginClient);
        return navPromise.then((client) => {
          const target = client || sameOriginClient;
          if (target && typeof target.focus === 'function') {
            return target.focus();
          }
          return undefined;
        });
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
