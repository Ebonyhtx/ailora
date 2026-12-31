// Build-time placeholders replaced by the Vite precache plugin.
const CACHE_VERSION = '__AILORA_PRECACHE_VERSION__';
const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];
const CACHE_PREFIX = 'ailora-shell-';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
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
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    await cache.put(request, response.clone()).catch(() => undefined);
  }
  return response;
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
      if (cached) {
        void (async () => {
          try {
            const response = await fetch(request, { cache: 'no-cache' });
            if (response.ok && response.type === 'basic') {
              await cache.put(request, response.clone());
            }
          } catch {
            // Silently ignore offline / background refresh failures.
          } finally {
            resolveRefresh();
          }
        })().catch(() => {});
        return cached;
      }
      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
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

async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response.ok && response.type === 'basic') {
      await cache.put(request, response.clone()).catch(() => undefined);
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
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
      event.respondWith(networkFirst(request));
    }
    return;
  }

  event.respondWith(networkFirst(request));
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
