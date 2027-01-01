import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollectionItemLiveCover } from '../components/collection/CollectionLiveCovers.js';
import { SettingsDialog } from '../components/SettingsDialog.js';
import { SurfaceBoundary } from '../components/ui/SurfaceBoundary.js';
import { useDeskModals } from '../hooks/useDeskModals.js';
import { ailoraApi } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import {
  classifySurfaceLoadError,
  createRetryableLazy,
  importWithRetry,
  lazyWithRetry,
  scheduleIdleSurfacePrefetch,
} from '../lib/lazy-surface.js';
import type { LibraryItemRecord, ModelConfigState, UserStateRecord } from '../lib/types.js';
import {
  getActivePreviewLoadCount,
  MAX_CONCURRENT_COVER_LOADS,
  resetViewportPreviewQueue,
} from '../lib/viewport-preview-queue.js';
import { createCoalescedInvalidator } from '../queries/index.js';

interface SwMockResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly type: string;
  readonly body: string;
  readonly headers: { get: (name: string) => string | null };
  clone: () => SwMockResponse;
}

function makeSwResponse(input: {
  readonly body: string;
  readonly ok?: boolean;
  readonly status?: number;
  readonly type?: string;
  readonly contentType?: string;
}): SwMockResponse {
  const ok = input.ok ?? true;
  const status = input.status ?? (ok ? 200 : 500);
  const type = input.type ?? 'basic';
  const ct = input.contentType ?? 'application/javascript; charset=utf-8';
  const res: SwMockResponse = {
    ok,
    status,
    type,
    body: input.body,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? ct : null),
    },
    clone: () => makeSwResponse(input),
  };
  return res;
}

function createSwHardenedHarness(options: {
  readonly initialCache?: ReadonlyMap<string, SwMockResponse>;
  readonly fetchImpl: (
    request: { readonly url: string },
    init?: { readonly cache?: string; readonly signal?: AbortSignal },
  ) => Promise<SwMockResponse>;
}) {
  const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  const listeners = new Map<string, (event: unknown) => void>();
  const cacheStore = new Map<string, SwMockResponse>(options.initialCache ?? []);
  const putCalls: Array<{ readonly url: string; readonly body: string }> = [];
  const deletedKeys: string[] = [];
  const errorResponse = makeSwResponse({ body: 'sw-error', ok: false, status: 0, type: 'error' });
  const fetchSpy = vi.fn(options.fetchImpl);

  const cacheObj = {
    add: async () => undefined,
    match: async (req: { readonly url: string } | string) => {
      const key = typeof req === 'string' ? req : req.url;
      return cacheStore.get(key);
    },
    put: async (req: { readonly url: string } | string, res: SwMockResponse) => {
      const key = typeof req === 'string' ? req : req.url;
      cacheStore.set(key, res);
      putCalls.push({ url: key, body: res.body });
    },
    delete: async (req: { readonly url: string } | string) => {
      const key = typeof req === 'string' ? req : req.url;
      deletedKeys.push(key);
      return cacheStore.delete(key);
    },
  };

  const context = {
    URL,
    AbortController,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Request: class MockRequest {
      readonly url: string;
      constructor(input: string) {
        this.url = input;
      }
    },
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
      open: async () => cacheObj,
      keys: async () => [],
      delete: async () => true,
    },
    fetch: fetchSpy,
  };

  runInNewContext(source, context);
  return { listeners, cacheStore, putCalls, deletedKeys, fetchSpy, errorResponse };
}

function dispatchSwFetch(
  harness: ReturnType<typeof createSwHardenedHarness>,
  url: string,
  mode = 'cors',
): {
  readonly responsePromise: Promise<SwMockResponse>;
  readonly waitPromises: Promise<unknown>[];
} {
  const fetchHandler = harness.listeners.get('fetch');
  if (!fetchHandler) throw new Error('sw fetch handler missing');
  let responsePromise: Promise<SwMockResponse> | undefined;
  const waitPromises: Promise<unknown>[] = [];
  fetchHandler({
    request: {
      method: 'GET',
      url,
      mode,
      headers: { has: () => false },
    },
    respondWith: (p: Promise<SwMockResponse>) => {
      responsePromise = p;
    },
    waitUntil: (p: Promise<unknown>) => {
      waitPromises.push(p);
    },
  });
  if (!responsePromise) throw new Error(`sw did not intercept ${url}`);
  return { responsePromise, waitPromises };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetViewportPreviewQueue();
});

describe('ADR-0124 WS6.1: Service Worker timeout & CF Access auth-redirect cache protection', () => {
  it('aborts hung network fetches across cacheFirst, networkFirst, and staleWhileRevalidate via AbortController timeout', async () => {
    vi.useFakeTimers();
    const seenSignals: AbortSignal[] = [];
    const hangingFetch = (
      _req: { readonly url: string },
      init?: { readonly signal?: AbortSignal },
    ) =>
      new Promise<SwMockResponse>((_resolve, reject) => {
        if (init?.signal) {
          seenSignals.push(init.signal);
          init.signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }
      });

    // 1. cacheFirst (/assets/chunk-AbCd1234.js)
    const cfHarness = createSwHardenedHarness({ fetchImpl: hangingFetch });
    const cf = dispatchSwFetch(cfHarness, 'https://app.ailora.test/assets/chunk-AbCd1234.js');
    await vi.advanceTimersByTimeAsync(15_000);
    const cfRes = await cf.responsePromise;
    expect(cfRes).toBe(cfHarness.errorResponse);
    expect(seenSignals[0]?.aborted).toBe(true);

    // 2. networkFirst navigate preserves mode:'navigate' (no init object passed!) and still times out via Promise.race to cached `/`
    const cachedRoot = makeSwResponse({
      body: '<html>shell</html>',
      contentType: 'text/html; charset=utf-8',
    });
    const nfHarness = createSwHardenedHarness({
      initialCache: new Map([['/', cachedRoot]]),
      fetchImpl: hangingFetch,
    });
    const nf = dispatchSwFetch(nfHarness, 'https://app.ailora.test/', 'navigate');
    await vi.advanceTimersByTimeAsync(15_000);
    const nfRes = await nf.responsePromise;
    expect(nfRes.body).toBe('<html>shell</html>');
    expect(nfHarness.fetchSpy).toHaveBeenCalledTimes(1);
    expect(nfHarness.fetchSpy.mock.calls[0]).toHaveLength(1);
    expect(seenSignals).toHaveLength(1);

    // 2b. networkFirst non-navigate (/manifest.json) uses AbortController + { cache: 'no-cache', signal }
    const manifestHarness = createSwHardenedHarness({ fetchImpl: hangingFetch });
    const mf = dispatchSwFetch(manifestHarness, 'https://app.ailora.test/manifest.json', 'cors');
    await vi.advanceTimersByTimeAsync(15_000);
    const mfRes = await mf.responsePromise;
    expect(mfRes).toBe(manifestHarness.errorResponse);
    expect(manifestHarness.fetchSpy.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ cache: 'no-cache' }),
    );
    expect(seenSignals[1]?.aborted).toBe(true);

    // 3. staleWhileRevalidate (cold miss aborts and returns error response)
    const swrHarness = createSwHardenedHarness({ fetchImpl: hangingFetch });
    const swr = dispatchSwFetch(
      swrHarness,
      'https://app.ailora.test/assets/companion/ailora-idle-poster.jpg',
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const swrRes = await swr.responsePromise;
    await Promise.all(swr.waitPromises);
    expect(swrRes).toBe(swrHarness.errorResponse);
    expect(seenSignals[2]?.aborted).toBe(true);
  });

  it('BLOCK-2: completely bypasses /cdn-cgi/* Cloudflare Access endpoints without calling respondWith', () => {
    const harness = createSwHardenedHarness({
      fetchImpl: async () => makeSwResponse({ body: 'unexpected' }),
    });
    const fetchHandler = harness.listeners.get('fetch');
    if (!fetchHandler) throw new Error('sw fetch handler missing');

    for (const url of [
      'https://app.ailora.test/cdn-cgi/access/authorized',
      'https://app.ailora.test/cdn-cgi/access/login',
      'https://app.ailora.test/cdn-cgi/access/logout',
      'https://app.ailora.test/cdn-cgi/access/get-identity',
    ]) {
      const respondWith = vi.fn();
      const waitUntil = vi.fn();
      fetchHandler({
        request: {
          method: 'GET',
          url,
          mode: 'navigate',
          headers: { has: () => false },
        },
        respondWith,
        waitUntil,
      });
      expect(respondWith, url).not.toHaveBeenCalled();
      expect(waitUntil, url).not.toHaveBeenCalled();
    }
    expect(harness.fetchSpy).not.toHaveBeenCalled();
  });

  it('strictly refuses caching opaqueredirect, non-2xx, and text/html (CF Access login) responses for immutable assets', async () => {
    const assetUrl = 'https://app.ailora.test/assets/SettingsDialog-AbCd1234.js';

    // Case A: opaqueredirect
    const opaqueHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({ body: '', ok: false, status: 0, type: 'opaqueredirect', contentType: '' }),
    });
    const opaqueRes = await dispatchSwFetch(opaqueHarness, assetUrl).responsePromise;
    expect(opaqueRes).toBe(opaqueHarness.errorResponse);
    expect(opaqueHarness.putCalls).toHaveLength(0);
    expect(opaqueHarness.cacheStore.has(assetUrl)).toBe(false);

    // Case B: 200 OK text/html (Cloudflare Access login page returned for JS chunk!)
    const cfHtmlHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({
          body: '<!doctype html><html><title>Cloudflare Access</title></html>',
          ok: true,
          status: 200,
          type: 'basic',
          contentType: 'text/html; charset=utf-8',
        }),
    });
    const htmlRes = await dispatchSwFetch(cfHtmlHarness, assetUrl).responsePromise;
    expect(htmlRes).toBe(cfHtmlHarness.errorResponse);
    expect(cfHtmlHarness.putCalls).toHaveLength(0);
    expect(cfHtmlHarness.cacheStore.has(assetUrl)).toBe(false);

    // Case C: non-2xx (502 / 403)
    const errStatusHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({
          body: 'Forbidden',
          ok: false,
          status: 403,
          type: 'basic',
          contentType: 'text/plain',
        }),
    });
    const statusRes = await dispatchSwFetch(errStatusHarness, assetUrl).responsePromise;
    expect(statusRes).toBe(errStatusHarness.errorResponse);
    expect(errStatusHarness.putCalls).toHaveLength(0);

    // Case D: genuine 200 OK JS bundle IS cached and served cleanly
    const goodHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({
          body: 'export const ok = true;',
          ok: true,
          status: 200,
          type: 'basic',
          contentType: 'application/javascript; charset=utf-8',
        }),
    });
    const goodRes = await dispatchSwFetch(goodHarness, assetUrl).responsePromise;
    expect(goodRes.ok).toBe(true);
    expect(goodRes.body).toBe('export const ok = true;');
    expect(goodHarness.putCalls).toHaveLength(1);
    expect(goodHarness.cacheStore.has(assetUrl)).toBe(true);
  });

  it('BLOCK #1: returns opaqueredirect uncached on top-level navigations so CF Access/SSO redirects work, while strictly blocking opaqueredirect on assets', async () => {
    const cachedRoot = makeSwResponse({
      body: '<html>stale shell</html>',
      contentType: 'text/html; charset=utf-8',
    });

    // Case 1: Navigate with cached `/` still returns opaqueredirect directly (never stale cache, never cached!)
    const navCachedHarness = createSwHardenedHarness({
      initialCache: new Map([
        ['/', cachedRoot],
        ['https://app.ailora.test/', cachedRoot],
      ]),
      fetchImpl: async () =>
        makeSwResponse({ body: '', ok: false, status: 0, type: 'opaqueredirect', contentType: '' }),
    });
    const navCachedRes = await dispatchSwFetch(
      navCachedHarness,
      'https://app.ailora.test/',
      'navigate',
    ).responsePromise;
    expect(navCachedRes.type).toBe('opaqueredirect');
    expect(navCachedHarness.fetchSpy.mock.calls[0]).toHaveLength(1);
    expect(navCachedHarness.putCalls).toHaveLength(0);

    // Case 2: Navigate with empty cache returns opaqueredirect directly uncached
    const navColdHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({ body: '', ok: false, status: 0, type: 'opaqueredirect', contentType: '' }),
    });
    const navColdRes = await dispatchSwFetch(
      navColdHarness,
      'https://app.ailora.test/settings',
      'navigate',
    ).responsePromise;
    expect(navColdRes.type).toBe('opaqueredirect');
    expect(navColdHarness.putCalls).toHaveLength(0);

    // Case 3: Asset request (/manifest.json / /assets/*) still rejects opaqueredirect with Response.error()
    const manifestHarness = createSwHardenedHarness({
      fetchImpl: async () =>
        makeSwResponse({ body: '', ok: false, status: 0, type: 'opaqueredirect', contentType: '' }),
    });
    const manifestRes = await dispatchSwFetch(
      manifestHarness,
      'https://app.ailora.test/manifest.json',
      'cors',
    ).responsePromise;
    expect(manifestRes).toBe(manifestHarness.errorResponse);
    expect(manifestHarness.putCalls).toHaveLength(0);
  });
});

describe('ADR-0124 WS6.2: SurfaceBoundary 1-retry, 8s timeout, Esc escape & idle prefetch', () => {
  it('retries a failed lazy import once with backoff and recovers cleanly', async () => {
    let attempts = 0;
    const result = await importWithRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('Failed to fetch dynamically imported module');
        }
        return { loaded: true };
      },
      { maxRetries: 1, baseDelayMs: 5 },
    );
    expect(result).toEqual({ loaded: true });
    expect(attempts).toBe(2);
    expect(
      classifySurfaceLoadError(new TypeError('Failed to fetch dynamically imported module')),
    ).toBe('chunk_or_auth');
    expect(classifySurfaceLoadError(new SyntaxError("Unexpected token '<'"))).toBe('chunk_or_auth');
    expect(classifySurfaceLoadError(new Error('Ordinary runtime issue'))).toBe('generic');
  });

  it('supports immediate Esc escape on overlay loading and shows Retry/Close controls after 8s soft timeout', async () => {
    vi.useFakeTimers();
    const copy = getCopy('zh-CN');
    const onClose = vi.fn();
    const NeverResolve = lazyWithRetry(() => new Promise<{ default: () => null }>(() => {}), {
      maxRetries: 0,
    });

    render(
      <SurfaceBoundary
        overlay
        loadingLabel={copy.surfaceLoadingLabel}
        slowHint={copy.surfaceLoadingSlowHint}
        errorLabel={copy.surfaceLoadFailed}
        staleErrorLabel={copy.surfaceLoadStaleFailed}
        reloadLabel={copy.surfaceReloadBtn}
        retryLabel={copy.surfaceRetryBtn}
        closeLabel={copy.closeLabel}
        onClose={onClose}
      >
        <NeverResolve />
      </SurfaceBoundary>,
    );

    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.queryByRole('button', { name: copy.surfaceRetryBtn })).toBeNull();

    // Esc key immediately escapes the overlay mask before 8s timeout
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // After 8s soft timeout, lightweight Retry and Close controls appear
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    expect(screen.getByText(copy.surfaceLoadingSlowHint)).toBeTruthy();
    expect(screen.getByRole('button', { name: copy.surfaceRetryBtn })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.closeLabel }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('distinguishes stale chunk / auth errors in SurfaceBoundary and allows Esc/Close escape', async () => {
    const copy = getCopy('en-US');
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onClose = vi.fn();
    const BrokenChunk = lazyWithRetry<() => null>(
      async () => {
        throw new TypeError('Failed to fetch dynamically imported module /assets/x.js');
      },
      { maxRetries: 1, baseDelayMs: 0 },
    );

    render(
      <SurfaceBoundary
        overlay
        loadingLabel={copy.surfaceLoadingLabel}
        slowHint={copy.surfaceLoadingSlowHint}
        errorLabel={copy.surfaceLoadFailed}
        staleErrorLabel={copy.surfaceLoadStaleFailed}
        reloadLabel={copy.surfaceReloadBtn}
        retryLabel={copy.surfaceRetryBtn}
        closeLabel={copy.closeLabel}
        onClose={onClose}
      >
        <BrokenChunk />
      </SurfaceBoundary>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-surface-error-kind')).toBe('chunk_or_auth');
    expect(screen.getByText(copy.surfaceLoadStaleFailed)).toBeTruthy();
    expect(screen.getByRole('button', { name: copy.surfaceReloadBtn })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    consoleErrSpy.mockRestore();
  });

  it('Major-6 (a): genuinely re-invokes importer on clicking 重试 after initial import failure and never remounts on parent re-renders', async () => {
    const copy = getCopy('zh-CN');
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let attempts = 0;
    let mountCount = 0;

    function RecoveredPanel({ label }: { readonly label: string }) {
      useEffect(() => {
        mountCount += 1;
      }, []);
      return <div data-testid="recovered-panel">{label}</div>;
    }

    const RetryablePanel = createRetryableLazy(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('Failed to fetch dynamically imported module /assets/panel.js');
        }
        return { default: RecoveredPanel };
      },
      { maxRetries: 0 },
    );

    function Harness() {
      const [label, setLabel] = useState('recovered-v1');
      return (
        <div>
          <button type="button" onClick={() => setLabel('recovered-v2')}>
            UpdateProp
          </button>
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
          >
            <RetryablePanel label={label} />
          </SurfaceBoundary>
        </div>
      );
    }

    render(<Harness />);

    await screen.findByRole('alert');
    expect(attempts).toBe(1);

    // Click 重试 -> genuinely re-invokes importer() and renders real content
    fireEvent.click(screen.getByRole('button', { name: copy.surfaceRetryBtn }));
    expect((await screen.findByTestId('recovered-panel')).textContent).toBe('recovered-v1');
    expect(attempts).toBe(2);
    expect(mountCount).toBe(1);

    // Normal parent re-renders MUST NOT remount or re-invoke importer()
    fireEvent.click(screen.getByRole('button', { name: 'UpdateProp' }));
    expect(screen.getByTestId('recovered-panel').textContent).toBe('recovered-v2');
    expect(attempts).toBe(2);
    expect(mountCount).toBe(1);

    consoleErrSpy.mockRestore();
  });

  it('Major-6 (b): genuinely re-invokes importer on clicking 重试 after initial import stalls past 8s timeout', async () => {
    vi.useFakeTimers();
    const copy = getCopy('zh-CN');
    let attempts = 0;

    function UnstalledPanel() {
      return <div data-testid="unstalled-panel">Loaded after stall retry</div>;
    }

    const StalledThenOk = createRetryableLazy(
      () => {
        attempts += 1;
        if (attempts === 1) {
          return new Promise<{ default: typeof UnstalledPanel }>(() => {});
        }
        return Promise.resolve({ default: UnstalledPanel });
      },
      { maxRetries: 0 },
    );

    render(
      <SurfaceBoundary
        loadingLabel={copy.surfaceLoadingLabel}
        slowHint={copy.surfaceLoadingSlowHint}
        errorLabel={copy.surfaceLoadFailed}
        staleErrorLabel={copy.surfaceLoadStaleFailed}
        reloadLabel={copy.surfaceReloadBtn}
        retryLabel={copy.surfaceRetryBtn}
      >
        <StalledThenOk />
      </SurfaceBoundary>,
    );

    expect(screen.getByRole('status')).toBeTruthy();
    expect(attempts).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    const retryBtn = screen.getByRole('button', { name: copy.surfaceRetryBtn });
    fireEvent.click(retryBtn);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(attempts).toBe(2);
    expect(screen.getByTestId('unstalled-panel').textContent).toBe('Loaded after stall retry');
  });

  it('prefetches high-frequency chunks on idle and strictly skips when navigator.connection.saveData is true', async () => {
    vi.useFakeTimers();
    const loaderA = vi.fn(async () => undefined);
    const loaderB = vi.fn(async () => undefined);

    const prevConnDesc = Object.getOwnPropertyDescriptor(navigator, 'connection');
    try {
      // 1. Data-saver enabled -> strictly zero prefetch calls
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        value: { saveData: true, effectiveType: '4g' },
      });
      const cancelSaved = scheduleIdleSurfacePrefetch([loaderA, loaderB], {
        initialDelayMs: 50,
        stepDelayMs: 20,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(loaderA).not.toHaveBeenCalled();
      expect(loaderB).not.toHaveBeenCalled();
      cancelSaved();

      // 2. Normal network -> runs gently via requestIdleCallback / timer fallback
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        value: { saveData: false, effectiveType: '4g' },
      });
      const cancelNormal = scheduleIdleSurfacePrefetch([loaderA, loaderB], {
        initialDelayMs: 50,
        stepDelayMs: 20,
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(loaderA).toHaveBeenCalledTimes(1);
      expect(loaderB).toHaveBeenCalledTimes(1);
      cancelNormal();
    } finally {
      if (prevConnDesc) {
        Object.defineProperty(navigator, 'connection', prevConnDesc);
      } else {
        delete (navigator as unknown as Record<string, unknown>)['connection'];
      }
    }
  });
});

describe('ADR-0124 WS6.3: CollectionLiveCovers zero <video preload="metadata"> & <= 4 concurrency', () => {
  interface MockIoInstance {
    readonly elements: Element[];
    readonly callback: IntersectionObserverCallback;
  }

  let ioInstances: MockIoInstance[] = [];
  let prevIo: typeof IntersectionObserver | undefined;

  beforeEach(() => {
    resetViewportPreviewQueue();
    ioInstances = [];
    prevIo = globalThis.IntersectionObserver;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '160px 0px';
      readonly thresholds = [0.01];
      private readonly entry: MockIoInstance;
      constructor(cb: IntersectionObserverCallback) {
        this.entry = { elements: [], callback: cb };
        ioInstances.push(this.entry);
      }
      observe(el: Element) {
        this.entry.elements.push(el);
      }
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIntersectionObserver;
  });

  afterEach(() => {
    if (prevIo) globalThis.IntersectionObserver = prevIo;
  });

  function makeVideoItem(id: string): LibraryItemRecord {
    return {
      id,
      source_run_id: null,
      title: `${id}.mp4`,
      artifact_kind: 'media',
      mime_type: 'video/mp4',
      bytes: 2_400_000,
      content_hash: `hash_${id}`,
      tags_json: '["upload","media"]',
      created_at: '2027-01-01T10:00:00.000Z',
    };
  }

  it('renders video covers via lightweight <img> /poster with zero <video> elements and graceful fallback on 204/error', async () => {
    vi.useFakeTimers();
    const item = makeVideoItem('lib_vid_card');
    const { container } = render(
      <CollectionItemLiveCover
        item={item}
        kind="video"
        cardDisplayTitle="Demo Clip"
        formatBadge="MP4"
        bytesLabel="2.4 MB"
        dateLabel="2027-01-01"
        resolvedTheme="cotton-paper"
        loadingLabel="加载预览…"
        priorityIndex={0}
      />,
    );

    // Before entering viewport, no poster image is requested yet
    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('img[src*="/poster"]')).toBeNull();

    // Simulate entering near-viewport, commit useEffect, then advance past initial stagger tick
    act(() => {
      for (const inst of ioInstances) {
        inst.callback(
          inst.elements.map(
            (el) => ({ isIntersecting: true, target: el }) as IntersectionObserverEntry,
          ),
          {} as IntersectionObserver,
        );
      }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(container.querySelector('video')).toBeNull();
    const posterImg = container.querySelector(
      'img[src="/api/library/lib_vid_card/poster?v=hash_lib_vid_card"]',
    );
    expect(posterImg).toBeTruthy();
    // Major #5 / QA #1: poster image MUST be absolutely positioned (`absolute inset-0`)
    // so the centered Play icon badge overlays cleanly without horizontal displacement.
    expect(posterImg!.className).toContain('absolute');
    expect(posterImg!.className).toContain('inset-0');
    expect(posterImg!.className).toContain('pointer-events-none');
    expect(container.innerHTML).not.toContain('/raw');

    // Simulate 204 No Content -> img fires error -> falls back cleanly to editorial placeholder + Play icon
    fireEvent.error(posterImg!);
    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('img[src*="/poster"]')).toBeNull();
    expect(container.querySelector('img[src^="/assets/editorial/"]')).toBeTruthy();
    expect(getActivePreviewLoadCount()).toBe(0);

    // Major-8: omits ?v= cleanly when content_hash is empty/missing
    cleanup();
    ioInstances = [];
    const noHashItem: LibraryItemRecord = {
      ...makeVideoItem('lib_vid_nohash'),
      content_hash: '',
    };
    const noHashView = render(
      <CollectionItemLiveCover
        item={noHashItem}
        kind="video"
        cardDisplayTitle="No Hash Clip"
        formatBadge="MP4"
        bytesLabel="1.2 MB"
        dateLabel="2027-01-01"
        resolvedTheme="cotton-paper"
        loadingLabel="加载预览…"
        priorityIndex={0}
      />,
    );
    act(() => {
      for (const inst of ioInstances) {
        inst.callback(
          inst.elements.map(
            (el) => ({ isIntersecting: true, target: el }) as IntersectionObserverEntry,
          ),
          {} as IntersectionObserver,
        );
      }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(
      noHashView.container.querySelector('img[src="/api/library/lib_vid_nohash/poster"]'),
    ).toBeTruthy();
  });

  it('caps simultaneous in-flight cover loads at <= 4 across a 10-card grid and drains queued cards as active covers settle', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 10 }, (_, idx) => makeVideoItem(`lib_vid_${idx}`));
    const { container } = render(
      <div>
        {items.map((item, idx) => (
          <CollectionItemLiveCover
            key={item.id}
            item={item}
            kind="video"
            cardDisplayTitle={item.title}
            formatBadge="MP4"
            bytesLabel="2.4 MB"
            dateLabel="2027-01-01"
            resolvedTheme="cotton-paper"
            loadingLabel="加载预览…"
            priorityIndex={idx}
          />
        ))}
      </div>,
    );

    // All 10 cards intersect the viewport simultaneously; commit effects, then advance past stagger ticks (1200ms)
    act(() => {
      for (const inst of ioInstances) {
        inst.callback(
          inst.elements.map(
            (el) => ({ isIntersecting: true, target: el }) as IntersectionObserverEntry,
          ),
          {} as IntersectionObserver,
        );
      }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });

    // Strict concurrency cap: NEVER more than 4 posters loading in parallel, zero <video> tags
    expect(container.querySelectorAll('video')).toHaveLength(0);
    expect(getActivePreviewLoadCount()).toBeLessThanOrEqual(MAX_CONCURRENT_COVER_LOADS);
    expect(getActivePreviewLoadCount()).toBe(4);
    expect(container.querySelectorAll('img[src*="/poster"]')).toHaveLength(4);

    // Settle the first 2 loaded posters -> exactly 2 more queued cards start loading (6 revealed, 4 in-flight)
    const initialImgs = Array.from(container.querySelectorAll('img[src*="/poster"]'));
    await act(async () => {
      fireEvent.load(initialImgs[0]!);
      fireEvent.load(initialImgs[1]!);
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(getActivePreviewLoadCount()).toBe(4);
    expect(container.querySelectorAll('img[src*="/poster"]')).toHaveLength(6);
  });
});

describe('ADR-0124 WS6.4: Settings Dialog per-tab lazy API loading', () => {
  const HYDRATED_MODEL_CONFIG: ModelConfigState = {
    vault_unlocked: true,
    configured_handles: [],
    providers_v2: {
      version: 2,
      providers: [],
      assignments: { primaryModelRef: null },
    },
  };

  function SettingsLazyHarness({
    initialTab = 'appearance',
    initialModelConfig = HYDRATED_MODEL_CONFIG,
    initialModelConfigError = null,
  }: {
    readonly initialTab?:
      'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'plugins' | 'devices';
    readonly initialModelConfig?: ModelConfigState | null;
    readonly initialModelConfigError?: string | null;
  }) {
    const [queryClient] = useState(
      () =>
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        }),
    );
    return (
      <QueryClientProvider client={queryClient}>
        <SettingsLazyInner
          queryClient={queryClient}
          initialTab={initialTab}
          initialModelConfig={initialModelConfig}
          initialModelConfigError={initialModelConfigError}
        />
      </QueryClientProvider>
    );
  }

  function SettingsLazyInner({
    queryClient,
    initialTab,
    initialModelConfig,
    initialModelConfigError,
  }: {
    readonly queryClient: QueryClient;
    readonly initialTab:
      'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'plugins' | 'devices';
    readonly initialModelConfig: ModelConfigState | null;
    readonly initialModelConfigError: string | null;
  }) {
    const copy = getCopy('zh-CN');
    const [modelConfig, setModelConfig] = useState<ModelConfigState | null>(initialModelConfig);
    const [modelConfigError, setModelConfigError] = useState<string | null>(
      initialModelConfigError,
    );
    const [invalidator] = useState(() => createCoalescedInvalidator(queryClient));
    const userState: UserStateRecord = {
      timezone: 'Asia/Shanghai',
      locale: 'zh-CN',
      memory_paused: 0,
    };
    const modals = useDeskModals({
      showReceiptEntry: false,
      userState,
      setUserState: vi.fn(),
      liveVideoEnabled: true,
      setLiveVideoEnabled: vi.fn(),
      setAvatarConfig: vi.fn(),
      modelConfig,
      modelConfigError,
      setModelConfig,
      setModelConfigError,
      applyRunnerDevicesPayload: vi.fn(),
      setLocalHostRunnerStatus: vi.fn(),
      refreshBrowserSiteStates: vi.fn(async () => undefined),
      clearTransientNote: vi.fn(),
      invalidator,
      closeAllInspectDialogs: vi.fn(),
      resetBootstrapOnDay0: vi.fn(),
      resetMessagesOnDay0: vi.fn(),
      resetPreferencesOnDay0: vi.fn(),
      resetNavigationOnDay0: vi.fn(),
      resetBrowserOnDay0: vi.fn(),
      hydrateDeskData: vi.fn(async () => undefined),
    });

    return (
      <div>
        <button
          type="button"
          data-testid="open-settings"
          onClick={() => modals.handleOpenSettingsTab(initialTab)}
        >
          Open
        </button>
        <div data-testid="model-config-state">
          {modelConfig ? `loaded:${modelConfig.providers_v2.providers.length}` : 'missing'}|
          {modelConfigError ?? 'ok'}
        </div>
        {modals.settingsOpen ? (
          <SettingsDialog
            open={modals.settingsOpen}
            initialTab={modals.settingsInitialTab}
            onActiveTabChange={modals.handleSelectSettingsTab}
            copy={copy}
            themePref="cotton-paper"
            locale="zh-CN"
            uiPrefs={{
              font_scale: 'comfortable',
              motion_intensity: 'full',
              quiet_hours_enabled: false,
              quiet_hours_start: '23:00',
              quiet_hours_end: '07:30',
              proactive_reminders_enabled: true,
              max_proactive_per_day: 3,
              heartbeat_enabled: true,
              heartbeat_checks_per_day: 3,
              auto_approve_personality_edits: true,
              show_receipt_entry: false,
            }}
            liveVideoEnabled
            memoryPaused={false}
            devices={[]}
            latestInvite={null}
            modelConfig={modelConfig}
            modelConfigError={modelConfigError}
            catalog={modals.bundledCatalog}
            personalVault={modals.personalVault}
            usageBreakdown={modals.usageBreakdown}
            usageLoading={modals.usageLoading}
            usageRange={modals.usageRange}
            backupPreview={modals.backupPreview}
            onClose={() => modals.setSettingsOpen(false)}
            onSelectTheme={vi.fn()}
            onSelectLocale={vi.fn(async () => undefined)}
            onPatchUiPrefs={vi.fn(async () => undefined)}
            onToggleLiveVideo={vi.fn(async () => undefined)}
            onToggleMemoryPaused={vi.fn(async () => undefined)}
            onCreateInvite={vi.fn(async () => undefined)}
            onRevokeDevice={vi.fn(async () => undefined)}
            onSaveModelConfig={vi.fn(async () => undefined)}
            onTestModel={vi.fn(async () => ({ ok: true }))}
            onExportBackup={vi.fn(async () => undefined)}
            onRestoreBackup={vi.fn(async () => undefined)}
          />
        ) : null}
      </div>
    );
  }

  it('fires <= 3 requests when opening Settings (0 on default Appearance tab), lazily fetches each tab on selection, and reuses cached results on revisit', async () => {
    const spies = {
      getSettingsCatalog: vi.spyOn(ailoraApi, 'getSettingsCatalog').mockResolvedValue({
        version: '1',
        providers: [],
        models: [],
      } as never),
      getVaultCredentials: vi.spyOn(ailoraApi, 'getVaultCredentials').mockResolvedValue({
        vault_unlocked: true,
        items: [],
      } as never),
      getApprovalPolicy: vi.spyOn(ailoraApi, 'getApprovalPolicy').mockResolvedValue({
        web_fetch: 'auto',
      } as never),
      listAuthorizations: vi.spyOn(ailoraApi, 'listAuthorizations').mockResolvedValue({
        items: [],
      } as never),
      listBrowserSiteStates: vi.spyOn(ailoraApi, 'listBrowserSiteStates').mockResolvedValue({
        items: [],
      } as never),
      listPersonalVault: vi.spyOn(ailoraApi, 'listPersonalVault').mockResolvedValue({
        vault_unlocked: true,
        items: [],
      } as never),
      listEmailAccounts: vi.spyOn(ailoraApi, 'listEmailAccounts').mockResolvedValue({
        vault_unlocked: true,
        items: [],
      } as never),
      getUsageBreakdown: vi.spyOn(ailoraApi, 'getUsageBreakdown').mockResolvedValue({
        range: '30d',
        total_cost_usd: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        by_model: [],
        daily: [],
      } as never),
      listPlugins: vi.spyOn(ailoraApi, 'listPlugins').mockResolvedValue({ items: [] } as never),
      listMcpServers: vi.spyOn(ailoraApi, 'listMcpServers').mockResolvedValue({
        items: [],
      } as never),
      previewBackup: vi.spyOn(ailoraApi, 'previewBackup').mockResolvedValue({
        scopes: [],
      } as never),
    };

    const totalCalls = () =>
      Object.values(spies).reduce((sum, spy) => sum + spy.mock.calls.length, 0);

    render(<SettingsLazyHarness initialTab="appearance" />);

    // 1. Opening Settings on default Appearance tab fires 0 requests (strictly <= 3)
    fireEvent.click(screen.getByTestId('open-settings'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '外观' })).toBeTruthy();
    });
    expect(totalCalls()).toBe(0);
    expect(totalCalls()).toBeLessThanOrEqual(3);

    // 2. Switching to Usage tab fires ONLY getUsageBreakdown (1 request)
    fireEvent.click(screen.getByRole('tab', { name: '用量' }));
    await waitFor(() => {
      expect(spies.getUsageBreakdown).toHaveBeenCalledTimes(1);
    });
    expect(totalCalls()).toBe(1);

    // 3. Switching away to Appearance and revisiting Usage reuses cached data (0 duplicate calls)
    fireEvent.click(screen.getByRole('tab', { name: '外观' }));
    fireEvent.click(screen.getByRole('tab', { name: '用量' }));
    expect(spies.getUsageBreakdown).toHaveBeenCalledTimes(1);
    expect(totalCalls()).toBe(1);

    // 4. Switching to Plugins tab fires ONLY listPlugins + listMcpServers (2 requests)
    fireEvent.click(screen.getByRole('tab', { name: '插件' }));
    await waitFor(() => {
      expect(spies.listPlugins).toHaveBeenCalledTimes(1);
      expect(spies.listMcpServers).toHaveBeenCalledTimes(1);
    });
    expect(totalCalls()).toBe(3);

    // 5. Switching to Models tab fires ONLY getSettingsCatalog (1 request)
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(spies.getSettingsCatalog).toHaveBeenCalledTimes(1);
    });
    expect(totalCalls()).toBe(4);
    expect(spies.previewBackup).not.toHaveBeenCalled();
    expect(spies.listPersonalVault).not.toHaveBeenCalled();

    // 6. Closing and reopening Settings clears the per-session tab throttle so newly created grants/plugins show up fresh.
    fireEvent.click(screen.getByRole('button', { name: /收合|关闭|Close/ }));
    fireEvent.click(screen.getByTestId('open-settings'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '插件' })).toBeTruthy();
    });
    expect(totalCalls()).toBe(4); // Reopening on Appearance still fires 0 extra requests!
    fireEvent.click(screen.getByRole('tab', { name: '插件' }));
    await waitFor(() => {
      expect(spies.listPlugins).toHaveBeenCalledTimes(2);
      expect(spies.listMcpServers).toHaveBeenCalledTimes(2);
    });
  });

  it('Major #2 & Minor #8b: keeps hidden visited tabs mounted without redundant voice/context refetches on other tabs and clears throttle on error retry', async () => {
    const getVoiceStatusSpy = vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue({
      config: {
        enabled: false,
        provider: 'local',
        trigger_mode: 'hold',
        proofread_enabled: false,
        hotwords: [],
        mirror_source: 'official',
      },
      local: {
        installed: false,
        downloading: false,
        model_id: 'sensevoice-small',
        bytes_on_disk: 0,
      },
      cloud: {
        volcengine_asr: { configured: false, resource_id: 'volc.seedasr.sauc.duration' },
        dashscope_asr: { configured: false, model: 'qwen3-asr-flash-realtime' },
      },
    } as never);
    const getContextStatusSpy = vi.spyOn(ailoraApi, 'getThreadContextStatus').mockResolvedValue({
      thread_id: 'thread_main',
      level: 'plenty',
      estimated_tokens: 1_200,
      context_window: 200_000,
      usage_ratio: 0.006,
    } as never);
    vi.spyOn(ailoraApi, 'getApprovalPolicy').mockResolvedValue({ web_fetch: 'auto' } as never);
    vi.spyOn(ailoraApi, 'listAuthorizations').mockResolvedValue({ items: [] } as never);
    vi.spyOn(ailoraApi, 'listBrowserSiteStates').mockResolvedValue({ items: [] } as never);
    vi.spyOn(ailoraApi, 'listPersonalVault').mockResolvedValue({
      vault_unlocked: true,
      items: [],
    } as never);
    vi.spyOn(ailoraApi, 'listEmailAccounts').mockResolvedValue({
      vault_unlocked: true,
      items: [],
    } as never);
    vi.spyOn(ailoraApi, 'getVaultCredentials').mockResolvedValue({
      vault_unlocked: true,
      items: [],
    } as never);
    vi.spyOn(ailoraApi, 'getUsageBreakdown').mockResolvedValue({
      range: '30d',
      total_cost_usd: 0,
      total_input_tokens: 0,
      total_output_tokens: 0,
      by_model: [],
      daily: [],
    } as never);
    vi.spyOn(ailoraApi, 'previewBackup').mockResolvedValue({ scopes: [] } as never);

    let pluginAttempts = 0;
    const listPluginsSpy = vi.spyOn(ailoraApi, 'listPlugins').mockImplementation(async () => {
      pluginAttempts += 1;
      if (pluginAttempts === 1) throw new Error('transient network failure');
      return { items: [] } as never;
    });
    vi.spyOn(ailoraApi, 'listMcpServers').mockResolvedValue({ items: [] } as never);

    render(<SettingsLazyHarness initialTab="appearance" />);

    fireEvent.click(screen.getByTestId('open-settings'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '分寸' })).toBeTruthy();
    });
    expect(getVoiceStatusSpy).toHaveBeenCalledTimes(0);
    expect(getContextStatusSpy).toHaveBeenCalledTimes(0);

    // Visit 分寸 once -> mounts VoiceInputCard + MemoryRhythmSection (1 call each)
    fireEvent.click(screen.getByRole('tab', { name: '分寸' }));
    await waitFor(() => {
      expect(getVoiceStatusSpy).toHaveBeenCalledTimes(1);
      expect(getContextStatusSpy).toHaveBeenCalledTimes(1);
    });

    // Switch through 权限与凭据 -> 用量 -> 插件 (fails first!) -> 设备与备份 -> 外观
    // Hidden 分寸 tab MUST NOT remount or fire extra voice/context requests!
    fireEvent.click(screen.getByRole('tab', { name: '权限与凭据' }));
    fireEvent.click(screen.getByRole('tab', { name: '用量' }));
    fireEvent.click(screen.getByRole('tab', { name: '插件' }));
    await waitFor(() => {
      expect(listPluginsSpy).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole('tab', { name: '设备与备份' }));
    fireEvent.click(screen.getByRole('tab', { name: '外观' }));

    expect(getVoiceStatusSpy).toHaveBeenCalledTimes(1);
    expect(getContextStatusSpy).toHaveBeenCalledTimes(1);

    // Minor #8b: Re-selecting 插件 after the failed fetch retries cleanly (throttle cleared on error)
    fireEvent.click(screen.getByRole('tab', { name: '插件' }));
    await waitFor(() => {
      expect(listPluginsSpy).toHaveBeenCalledTimes(2);
    });

    // Major #6: ModelsSection keeps visible UI text >= 12px (zero text-[11px])
    const modelsSrc = readFileSync(
      resolve(process.cwd(), 'src/components/settings/ModelsSection.tsx'),
      'utf8',
    );
    expect(modelsSrc).not.toContain('text-[11px]');
  });

  it('Major-10: retries getModelConfig() alongside getSettingsCatalog() when opening 设置 → 模型 after an initial failure', async () => {
    const getSettingsCatalogSpy = vi.spyOn(ailoraApi, 'getSettingsCatalog').mockResolvedValue({
      version: 1,
      revision: 1,
      templates: [],
      models: [],
    } as never);
    let modelConfigAttempts = 0;
    const recoveredConfig: ModelConfigState = {
      vault_unlocked: true,
      configured_handles: ['cred://openai'],
      providers_v2: {
        version: 2,
        providers: [
          {
            id: 'prv_1',
            name: 'OpenAI',
            providerKind: 'openai',
            apiProtocol: 'openai_responses',
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [],
          },
        ],
        assignments: { primaryModelRef: null },
      },
    };
    const getModelConfigSpy = vi.spyOn(ailoraApi, 'getModelConfig').mockImplementation(async () => {
      modelConfigAttempts += 1;
      if (modelConfigAttempts === 1) {
        throw new Error('transient network error');
      }
      return recoveredConfig;
    });

    render(
      <SettingsLazyHarness
        initialTab="appearance"
        initialModelConfig={null}
        initialModelConfigError="ERR_MODEL_CONFIG_CORRUPT"
      />,
    );

    fireEvent.click(screen.getByTestId('open-settings'));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '模型' })).toBeTruthy();
    });
    expect(getModelConfigSpy).toHaveBeenCalledTimes(0);

    // First switch to 模型 triggers getModelConfig() + getSettingsCatalog(), fails transiently -> clears throttle
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(getModelConfigSpy).toHaveBeenCalledTimes(1);
      expect(getSettingsCatalogSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('model-config-state').textContent).toBe(
      'missing|ERR_MODEL_CONFIG_CORRUPT',
    );

    // Switch away and back to 模型 -> retries getModelConfig(), succeeds, clears error & hydrates config
    fireEvent.click(screen.getByRole('tab', { name: '外观' }));
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(getModelConfigSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('model-config-state').textContent).toBe('loaded:1|ok');
    });
  });

  it('Major-9: isolates failing and 8s-stalled lazy Settings tabs inside their own panel SurfaceBoundary, keeps other tabs interactive, and recovers on clicking 重试', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const copy = getCopy('zh-CN');
    const baseSettingsProps = {
      open: true,
      initialTab: 'appearance' as const,
      copy,
      themePref: 'cotton-paper' as const,
      locale: 'zh-CN' as const,
      uiPrefs: {
        font_scale: 'comfortable' as const,
        motion_intensity: 'full' as const,
        quiet_hours_enabled: false,
        quiet_hours_start: '23:00',
        quiet_hours_end: '07:30',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 3,
        auto_approve_personality_edits: true,
        show_receipt_entry: false,
      },
      liveVideoEnabled: true,
      memoryPaused: false,
      devices: [] as const,
      latestInvite: null,
      modelConfig: HYDRATED_MODEL_CONFIG,
      onClose: vi.fn(),
      onSelectTheme: vi.fn(),
      onSelectLocale: vi.fn(async () => undefined),
      onPatchUiPrefs: vi.fn(async () => undefined),
      onToggleLiveVideo: vi.fn(async () => undefined),
      onToggleMemoryPaused: vi.fn(async () => undefined),
      onCreateInvite: vi.fn(async () => undefined),
      onRevokeDevice: vi.fn(async () => undefined),
      onSaveModelConfig: vi.fn(async () => undefined),
      onTestModel: vi.fn(async () => ({ ok: true })),
      onExportBackup: vi.fn(async () => undefined),
      onRestoreBackup: vi.fn(async () => undefined),
    };

    try {
      // Part A: Failing lazy Usage tab stays isolated, lets user switch to 外观 cleanly, and recovers on 重试
      vi.resetModules();
      let usageAttempts = 0;
      vi.doMock('../components/settings/UsageSection.js', () => {
        usageAttempts += 1;
        if (usageAttempts <= 2) {
          throw new TypeError(
            'Failed to fetch dynamically imported module /assets/UsageSection.js',
          );
        }
        return {
          UsageSection: () => <div data-testid="usage-tab-recovered">Usage Recovered</div>,
        };
      });
      const { SettingsDialog: IsolatedSettingsDialog } =
        await import('../components/SettingsDialog.js');

      render(<IsolatedSettingsDialog {...baseSettingsProps} />);

      // Select 用量 -> fails inside #settings-panel-usage without unmounting SettingsDialog
      fireEvent.click(screen.getByRole('tab', { name: '用量' }));
      const usagePanel = document.getElementById('settings-panel-usage')!;
      await within(usagePanel).findByRole('alert');
      expect(screen.getByRole('dialog')).toBeTruthy();

      // Switch to 外观 cleanly -> Appearance tab stays alive and interactive
      fireEvent.click(screen.getByRole('tab', { name: '外观' }));
      const appearancePanel = document.getElementById('settings-panel-appearance')!;
      expect(appearancePanel.hidden).toBe(false);
      expect(usagePanel.hidden).toBe(true);

      // Switch back to 用量 -> click 重试 -> genuinely re-imports and renders real content
      fireEvent.click(screen.getByRole('tab', { name: '用量' }));
      fireEvent.click(within(usagePanel).getByRole('button', { name: copy.surfaceRetryBtn }));
      expect((await within(usagePanel).findByTestId('usage-tab-recovered')).textContent).toBe(
        'Usage Recovered',
      );
      expect(usageAttempts).toBeGreaterThanOrEqual(3);

      cleanup();

      // Part B: 8s-stalled lazy Plugins tab shows slowHint + 重试 inside its panel, lets user switch tabs, and recovers on 重试
      vi.useFakeTimers();
      vi.resetModules();
      let pluginsAttempts = 0;
      let rejectStalledPlugins: ((err: Error) => void) | undefined;
      vi.doMock('../components/settings/PluginsSection.js', () => {
        pluginsAttempts += 1;
        if (pluginsAttempts === 1) {
          return new Promise((_resolve, reject) => {
            rejectStalledPlugins = reject;
          });
        }
        return {
          PluginsSection: () => <div data-testid="plugins-tab-recovered">Plugins Recovered</div>,
        };
      });
      const { SettingsDialog: StalledSettingsDialog } =
        await import('../components/SettingsDialog.js');

      render(<StalledSettingsDialog {...baseSettingsProps} />);

      fireEvent.click(screen.getByRole('tab', { name: '插件' }));
      const pluginsPanel = document.getElementById('settings-panel-plugins')!;
      expect(within(pluginsPanel).getByRole('status')).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(8000);
      });
      expect(within(pluginsPanel).getByText(copy.surfaceLoadingSlowHint)).toBeTruthy();

      // Can switch away to 外观 while 插件 is stalled, then return and click 重试
      fireEvent.click(screen.getByRole('tab', { name: '外观' }));
      expect(document.getElementById('settings-panel-appearance')!.hidden).toBe(false);

      fireEvent.click(screen.getByRole('tab', { name: '插件' }));
      // Stalled request aborts (e.g. SW timeout) and clicking 重试 re-invokes the importer cleanly
      rejectStalledPlugins?.(new TypeError('Failed to fetch dynamically imported module'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      fireEvent.click(within(pluginsPanel).getByRole('button', { name: copy.surfaceRetryBtn }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });

      expect(within(pluginsPanel).getByTestId('plugins-tab-recovered').textContent).toBe(
        'Plugins Recovered',
      );
      expect(pluginsAttempts).toBeGreaterThanOrEqual(2);
    } finally {
      vi.doUnmock('../components/settings/UsageSection.js');
      vi.doUnmock('../components/settings/PluginsSection.js');
      vi.resetModules();
      consoleErrSpy.mockRestore();
    }
  });
});
