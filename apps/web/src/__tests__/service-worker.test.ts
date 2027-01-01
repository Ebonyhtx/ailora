import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

interface MockResponse {
  readonly ok: boolean;
  readonly type: string;
  readonly body: string;
  clone: () => MockResponse;
}

interface RecordedRequest {
  readonly url: string;
  readonly cache: string;
  readonly init: { readonly cache?: string } | undefined;
}

function makeMockResponse(body: string, ok = true, type = 'basic'): MockResponse {
  const res: MockResponse = {
    ok,
    type,
    body,
    clone: () => makeMockResponse(body, ok, type),
  };
  return res;
}

interface SwHarnessOptions {
  readonly precacheUrls?: readonly string[];
  readonly initialCache?: ReadonlyMap<string, MockResponse>;
  readonly fetchImpl?: (
    request: { readonly url: string },
    init?: { readonly cache?: string },
  ) => Promise<MockResponse>;
}

function createSwHarness(options: SwHarnessOptions = {}) {
  let source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  if (options.precacheUrls) {
    source = source
      .replace('__AILORA_PRECACHE_VERSION__', 'test-v1')
      .replace(
        "const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];",
        `const PRECACHE_URLS = ${JSON.stringify(options.precacheUrls)};`,
      );
  }

  const listeners = new Map<string, (event: unknown) => void>();
  const cacheStore = new Map<string, MockResponse>(options.initialCache ?? []);
  const addedRequests: RecordedRequest[] = [];
  const putCalls: Array<{ readonly url: string; readonly body: string }> = [];
  let cacheOpened = 0;

  class MockRequest {
    readonly url: string;
    readonly cache: string;
    readonly init: { readonly cache?: string } | undefined;
    constructor(input: string, init?: { readonly cache?: string }) {
      this.url = input;
      this.init = init;
      this.cache = init?.cache ?? 'default';
    }
  }

  const fetchSpy = vi.fn(
    options.fetchImpl ??
      (async (request: { readonly url: string }) => makeMockResponse(`network:${request.url}`)),
  );
  const errorResponse = makeMockResponse('network-error', false, 'error');

  const cacheObj = {
    add: async (req: MockRequest) => {
      addedRequests.push({ url: req.url, cache: req.cache, init: req.init });
    },
    match: async (req: { readonly url: string } | string) => {
      const key = typeof req === 'string' ? req : req.url;
      return cacheStore.get(key);
    },
    put: async (req: { readonly url: string } | string, res: MockResponse) => {
      const key = typeof req === 'string' ? req : req.url;
      cacheStore.set(key, res);
      putCalls.push({ url: key, body: res.body });
    },
  };

  const context = {
    URL,
    Request: MockRequest,
    Response: { error: () => errorResponse },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      location: { origin: 'https://app.ailora.test' },
      skipWaiting: async () => undefined,
      clients: { claim: async () => undefined },
    },
    caches: {
      open: async () => {
        cacheOpened += 1;
        return cacheObj;
      },
      keys: async () => [],
      delete: async () => true,
    },
    fetch: fetchSpy,
  };

  runInNewContext(source, context);

  return {
    listeners,
    cacheStore,
    addedRequests,
    putCalls,
    fetchSpy,
    errorResponse,
    getCacheOpened: () => cacheOpened,
  };
}

describe('service worker caching and bypass hygiene', () => {
  it('never intercepts or caches /bundle-preview responses', () => {
    const harness = createSwHarness();
    const fetchHandler = harness.listeners.get('fetch');
    expect(fetchHandler).toBeTypeOf('function');
    if (!fetchHandler) throw new Error('service worker fetch listener missing');

    for (const url of [
      'https://app.ailora.test/bundle-preview',
      'https://app.ailora.test/bundle-preview/abc123/index.html',
      'https://app.ailora.test/bundle-preview/abc123/assets/app.js',
    ]) {
      const event = {
        request: {
          method: 'GET',
          url,
          mode: 'navigate',
          headers: { has: () => false },
        },
        respondWith: () => {
          throw new Error(`service worker must not intercept ${url}`);
        },
        waitUntil: () => {
          throw new Error(`service worker must not waitUntil on ${url}`);
        },
      };
      expect(() => fetchHandler(event), url).not.toThrow();
    }
    expect(harness.getCacheOpened()).toBe(0);
  });

  it('bypasses Range requests under /assets/companion/ and protected operational routes completely', () => {
    const harness = createSwHarness();
    const fetchHandler = harness.listeners.get('fetch');
    if (!fetchHandler) throw new Error('service worker fetch listener missing');

    const rangeEvent = {
      request: {
        method: 'GET',
        url: 'https://app.ailora.test/assets/companion/ailora-idle.mp4',
        mode: 'no-cors',
        headers: { has: (name: string) => name.toLowerCase() === 'range' },
      },
      respondWith: () => {
        throw new Error('service worker must not intercept Range requests');
      },
      waitUntil: () => {
        throw new Error('service worker must not waitUntil on Range requests');
      },
    };
    expect(() => fetchHandler(rangeEvent)).not.toThrow();

    for (const url of [
      'https://app.ailora.test/cdn-cgi/access/authorized',
      'https://app.ailora.test/cdn-cgi/access/login',
      'https://app.ailora.test/cdn-cgi/access/logout',
      'https://app.ailora.test/cdn-cgi/access/get-identity',
      'https://app.ailora.test/api/boards',
      'https://app.ailora.test/ws',
      'https://app.ailora.test/ws/stream',
      'https://app.ailora.test/ws-worker.js',
      'https://app.ailora.test/voice-pcm-worklet.js',
      'https://app.ailora.test/sw.js',
      'https://app.ailora.test/healthz',
    ]) {
      const event = {
        request: {
          method: 'GET',
          url,
          mode: url.includes('/cdn-cgi/') ? 'navigate' : 'cors',
          headers: { has: () => false },
        },
        respondWith: () => {
          throw new Error(`service worker must not intercept ${url}`);
        },
        waitUntil: () => {
          throw new Error(`service worker must not waitUntil on ${url}`);
        },
      };
      expect(() => fetchHandler(event), url).not.toThrow();
    }

    expect(harness.getCacheOpened()).toBe(0);
    expect(harness.fetchSpy).not.toHaveBeenCalled();
  });

  it('BLOCK-2: preserves request.mode === navigate by forwarding fetch(request) with zero init object', async () => {
    const harness = createSwHarness({
      fetchImpl: async () => makeMockResponse('<html>app-shell</html>', true, 'basic'),
    });
    const fetchHandler = harness.listeners.get('fetch');
    if (!fetchHandler) throw new Error('service worker fetch listener missing');

    const navRequest = {
      method: 'GET',
      url: 'https://app.ailora.test/',
      mode: 'navigate',
      headers: { has: () => false },
    };
    const captured: { responsePromise?: Promise<MockResponse> } = {};
    fetchHandler({
      request: navRequest,
      respondWith: (promise: Promise<MockResponse>) => {
        captured.responsePromise = promise;
      },
      waitUntil: () => undefined,
    });

    const response = await captured.responsePromise;
    expect(response?.body).toBe('<html>app-shell</html>');
    expect(harness.fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.fetchSpy.mock.calls[0]).toHaveLength(1);
    expect(harness.fetchSpy.mock.calls[0]?.[0]).toBe(navRequest);
  });

  it('install precache avoids cache:reload for hashed static assets and preloaded companion poster while revalidating entry URLs', async () => {
    const precacheUrls = [
      '/',
      '/manifest.webmanifest',
      '/assets/index-DZYqpPhQ.js',
      '/assets/vendor-react-AbCd1234.js',
      '/assets/index-DMkxpsrU.css',
      '/assets/inter-latin-wght-normal-Dx4kXJAl.woff2',
      '/assets/companion/ailora-idle-poster.jpg',
      '/assets/brand/ailora-icon-64.png',
    ];
    const harness = createSwHarness({ precacheUrls });
    const installHandler = harness.listeners.get('install');
    if (!installHandler) throw new Error('service worker install listener missing');

    const waitPromises: Promise<unknown>[] = [];
    installHandler({
      waitUntil: (promise: Promise<unknown>) => {
        waitPromises.push(promise);
      },
    });
    await Promise.all(waitPromises);

    const byUrl = new Map(harness.addedRequests.map((entry) => [entry.url, entry]));
    expect(byUrl.size).toBe(precacheUrls.length);

    for (const hashedOrPreloaded of [
      '/assets/index-DZYqpPhQ.js',
      '/assets/vendor-react-AbCd1234.js',
      '/assets/index-DMkxpsrU.css',
      '/assets/inter-latin-wght-normal-Dx4kXJAl.woff2',
      '/assets/companion/ailora-idle-poster.jpg',
      '/assets/brand/ailora-icon-64.png',
    ]) {
      const req = byUrl.get(hashedOrPreloaded);
      expect(req, hashedOrPreloaded).toBeDefined();
      expect(req?.cache, hashedOrPreloaded).toBe('default');
      expect(req?.init, hashedOrPreloaded).toBeUndefined();
    }

    for (const entryUrl of ['/', '/manifest.webmanifest']) {
      const req = byUrl.get(entryUrl);
      expect(req, entryUrl).toBeDefined();
      expect(req?.cache, entryUrl).toBe('reload');
    }
  });

  it('serves cached /assets/companion/ailora-idle-poster.jpg immediately via staleWhileRevalidate and refreshes in background via waitUntil', async () => {
    const posterUrl = 'https://app.ailora.test/assets/companion/ailora-idle-poster.jpg';
    const staleCached = makeMockResponse('poster-v1');
    const freshNetwork = makeMockResponse('poster-v2');

    const networkDeferred: { resolve?: (res: MockResponse) => void } = {};
    const networkPending = new Promise<MockResponse>((resolve) => {
      networkDeferred.resolve = resolve;
    });

    const harness = createSwHarness({
      initialCache: new Map([[posterUrl, staleCached]]),
      fetchImpl: () => networkPending,
    });
    const fetchHandler = harness.listeners.get('fetch');
    if (!fetchHandler) throw new Error('service worker fetch listener missing');

    const captured: { responsePromise?: Promise<MockResponse> } = {};
    const waitPromises: Promise<unknown>[] = [];
    fetchHandler({
      request: {
        method: 'GET',
        url: posterUrl,
        mode: 'no-cors',
        headers: { has: () => false },
      },
      respondWith: (promise: Promise<MockResponse>) => {
        captured.responsePromise = promise;
      },
      waitUntil: (promise: Promise<unknown>) => {
        waitPromises.push(promise);
      },
    });

    expect(captured.responsePromise).toBeDefined();
    expect(waitPromises.length).toBe(1);

    // Must return cached response immediately without awaiting the pending network fetch.
    const immediate = await captured.responsePromise;
    expect(immediate?.body).toBe('poster-v1');
    expect(harness.fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ url: posterUrl }), {
      cache: 'no-cache',
    });
    expect(harness.putCalls).toHaveLength(0);

    // Resolve background revalidation and verify cache is updated.
    networkDeferred.resolve?.(freshNetwork);
    await Promise.all(waitPromises);
    expect(harness.putCalls).toEqual([{ url: posterUrl, body: 'poster-v2' }]);
    expect(harness.cacheStore.get(posterUrl)?.body).toBe('poster-v2');
  });

  it('populates cache on cold miss and swallows background SWR network errors without unhandled rejections', async () => {
    const posterUrl = 'https://app.ailora.test/assets/companion/ailora-idle-poster.jpg';
    const coldHarness = createSwHarness({
      fetchImpl: async () => makeMockResponse('poster-cold'),
    });
    const coldFetch = coldHarness.listeners.get('fetch');
    if (!coldFetch) throw new Error('service worker fetch listener missing');

    const coldCaptured: { responsePromise?: Promise<MockResponse> } = {};
    const coldWaits: Promise<unknown>[] = [];
    coldFetch({
      request: {
        method: 'GET',
        url: posterUrl,
        mode: 'no-cors',
        headers: { has: () => false },
      },
      respondWith: (promise: Promise<MockResponse>) => {
        coldCaptured.responsePromise = promise;
      },
      waitUntil: (promise: Promise<unknown>) => {
        coldWaits.push(promise);
      },
    });

    const coldRes = await coldCaptured.responsePromise;
    await Promise.all(coldWaits);
    expect(coldRes?.body).toBe('poster-cold');
    expect(coldHarness.cacheStore.get(posterUrl)?.body).toBe('poster-cold');

    // Offline background refresh on warm cache hit across all SWR static media folders must settle cleanly.
    const swrUrls = [
      posterUrl,
      'https://app.ailora.test/assets/brand/ailora-icon-64.png',
      'https://app.ailora.test/assets/editorial/hero.webp',
      'https://app.ailora.test/assets/app-icons/calendar.png',
      'https://app.ailora.test/assets/provider-logos/openai.svg',
    ];
    const offlineHarness = createSwHarness({
      initialCache: new Map(swrUrls.map((u) => [u, makeMockResponse(`cached:${u}`)])),
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    const offlineFetch = offlineHarness.listeners.get('fetch');
    if (!offlineFetch) throw new Error('service worker fetch listener missing');

    for (const url of swrUrls) {
      const offlineCaptured: { responsePromise?: Promise<MockResponse> } = {};
      const waits: Promise<unknown>[] = [];
      offlineFetch({
        request: {
          method: 'GET',
          url,
          mode: 'no-cors',
          headers: { has: () => false },
        },
        respondWith: (promise: Promise<MockResponse>) => {
          offlineCaptured.responsePromise = promise;
        },
        waitUntil: (promise: Promise<unknown>) => {
          waits.push(promise);
        },
      });
      const res = await offlineCaptured.responsePromise;
      expect(res?.body, url).toBe(`cached:${url}`);
      await expect(Promise.all(waits)).resolves.toBeDefined();
    }
  });
});
