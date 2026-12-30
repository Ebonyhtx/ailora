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
