import { describe, expect, it } from 'vitest';
import { PlaywrightCdpBrowserEngine, type PlaywrightLoader } from '../capabilities/index.js';

interface RouteRecord {
  readonly method: string;
  readonly url: string;
  outcome: 'continued' | 'aborted' | 'fulfilled' | 'unhandled';
}

type ClickHandler = () => void | Promise<void>;

function createFakeBrowserRuntime(options: { readonly withCdp?: boolean } = {}) {
  const withCdp = options.withCdp !== false;
  const listeners = new Map<string, Array<(params: unknown) => void>>();
  const sent: Array<{ readonly method: string; readonly params?: Record<string, unknown> }> = [];
  const routes: RouteRecord[] = [];
  const clicks: string[] = [];
  const evaluateCalls: number[] = [];
  const pageListeners = new Map<string, Array<(payload: unknown) => void>>();
  const clickHandlers = new Map<string, ClickHandler>();
  let routeHandler: ((route: unknown) => Promise<void> | void) | null = null;
  let webSocketHandler:
    | ((route: {
        url?(): string;
        connectToServer?(): unknown;
        close(options?: { code?: number; reason?: string }): Promise<void>;
      }) => Promise<void> | void)
    | null = null;
  const contextListeners = new Map<string, Array<(payload: unknown) => void>>();

  const cdp = {
    sent,
    async send(method: string, params?: Record<string, unknown>) {
      sent.push({ method, ...(params ? { params } : {}) });
      return {};
    },
    on(event: string, listener: (params: unknown) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit(event: string, params: Record<string, unknown>) {
      for (const listener of listeners.get(event) ?? []) listener(params);
    },
  };

  const routeRequest = async (method: string, url: string): Promise<RouteRecord> => {
    const record: RouteRecord = { method, url, outcome: 'unhandled' };
    routes.push(record);
    if (!routeHandler) return record;
    let settled = false;
    await routeHandler({
      request: () => ({ method: () => method, url: () => url }),
      async continue() {
        settled = true;
        record.outcome = 'continued';
      },
      async abort() {
        settled = true;
        record.outcome = 'aborted';
      },
      async fulfill() {
        settled = true;
        record.outcome = 'fulfilled';
      },
    });
    if (!settled) record.outcome = 'continued';
    return record;
  };

  const page = {
    url: () => 'https://example.com/start',
    title: async () => 'Example',
    content: async () => '<html><body>Example</body></html>',
    innerText: async () => 'Example page',
    locator: (selector: string) => ({
      count: async () => 0,
      first() {
        return this;
      },
      click: async () => {
        clicks.push(selector);
        const handler = clickHandlers.get(selector);
        if (handler) await handler();
      },
      fill: async () => undefined,
      type: async () => undefined,
      press: async () => undefined,
      isVisible: async () => true,
      innerText: async () => '',
      textContent: async () => null,
    }),
    keyboard: { press: async () => undefined, insertText: async () => undefined },
    mouse: { wheel: async () => undefined },
    evaluate: async () => {
      evaluateCalls.push(1);
      return undefined;
    },
    screenshot: async () => Buffer.from([1, 2, 3]),
    waitForSelector: async () => undefined,
    reload: async () => undefined,
    on(event: string, listener: (payload: unknown) => void) {
      pageListeners.set(event, [...(pageListeners.get(event) ?? []), listener]);
    },
    emit(event: string, payload: unknown) {
      for (const listener of pageListeners.get(event) ?? []) listener(payload);
    },
    setDefaultTimeout: () => undefined,
    close: async () => undefined,
    // Page scripts can pre-set global flags; host guards must never consult page state.
    __ailoraEffectProbeInstalled: true,
    __ailoraActionGuard: { allow: ['form_submit', 'unsafe_http_method', 'upload', 'download'] },
  };

  const context = {
    async newPage() {
      return page;
    },
    async close() {
      return undefined;
    },
    ...(withCdp
      ? {
          async newCDPSession() {
            return cdp;
          },
        }
      : {}),
    async route(_pattern: string, handler: (route: unknown) => Promise<void> | void) {
      routeHandler = handler;
    },
    async routeWebSocket(
      _pattern: string,
      handler: (route: {
        url?(): string;
        connectToServer?(): unknown;
        close(options?: { code?: number; reason?: string }): Promise<void>;
      }) => Promise<void> | void,
    ) {
      webSocketHandler = handler;
    },
    on(event: string, listener: (payload: unknown) => void) {
      contextListeners.set(event, [...(contextListeners.get(event) ?? []), listener]);
    },
  };

  const browser = {
    async newContext() {
      return context;
    },
    async close() {
      return undefined;
    },
  };

  const loader: PlaywrightLoader = async () => ({
    chromium: {
      connectOverCDP: async () => browser as never,
    },
  });

  return {
    engine: new PlaywrightCdpBrowserEngine(loader),
    cdp,
    page,
    routes,
    clicks,
    evaluateCalls,
    routeRequest,
    async openWebSocket(handlers: {
      readonly url?: string;
      readonly onConnect?: () => void;
      readonly onClose?: (options?: { readonly code?: number; readonly reason?: string }) => void;
    }): Promise<void> {
      if (!webSocketHandler) return;
      await webSocketHandler({
        url: () => handlers.url ?? 'wss://example.com/ws',
        connectToServer() {
          handlers.onConnect?.();
        },
        async close(options) {
          handlers.onClose?.(options);
        },
      });
    },
    emitContextPage(page: unknown) {
      for (const listener of contextListeners.get('page') ?? []) listener(page);
    },
    onClick(selector: string, handler: ClickHandler) {
      clickHandlers.set(selector, handler);
    },
    async open() {
      await this.engine.open({
        sessionId: 's1',
        runId: 'run_guard',
        dataDir: '.',
        cdpUrl: 'http://127.0.0.1:9',
      });
    },
  };
}

function emitFormSubmission(
  cdp: { emit(event: string, params: Record<string, unknown>): void },
  url: string,
  method: 'get' | 'post' = 'get',
): void {
  const reason = method === 'post' ? 'formSubmissionPost' : 'formSubmissionGet';
  cdp.emit('Page.frameRequestedNavigation', {
    frameId: 'frame-1',
    reason,
    url,
    disposition: 'currentTab',
  });
  cdp.emit('Page.frameScheduledNavigation', {
    frameId: 'frame-1',
    delay: 0,
    reason,
    url,
  });
}

describe('Phase 2 host-controlled managed browser effect guard (ADR-0083)', () => {
  it('blocks programmatic form.submit() host navigations without trusting page globals', async () => {
    const h = createFakeBrowserRuntime();
    await h.open();
    const target = 'https://example.com/search?q=secret';
    h.onClick('#js-submit', async () => {
      // Programmatic form.submit() bypasses DOM submit listeners; the host still sees the
      // renderer navigation reason and intercepts the request boundary.
      emitFormSubmission(h.cdp, target, 'get');
      await h.routeRequest('GET', target);
    });

    await h.engine.click('s1', '#js-submit', { allowed_effects: [] });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['form_submit'],
      blocked: true,
    });
    expect(h.routes.at(-1)).toMatchObject({ method: 'GET', url: target, outcome: 'aborted' });
    expect(h.cdp.sent.some((entry) => entry.method === 'Page.stopLoading')).toBe(true);
    // No page-world probe or page.evaluate was used, so forged window globals had no effect.
    expect(h.evaluateCalls).toHaveLength(0);
  });

  it('replays an approved form submission with allow-effects and still guards unsafe methods', async () => {
    const h = createFakeBrowserRuntime();
    await h.open();
    const getTarget = 'https://example.com/search?q=ok';
    const postTarget = 'https://example.com/submit';
    h.onClick('#form-post', async () => {
      emitFormSubmission(h.cdp, postTarget, 'post');
      await h.routeRequest('POST', postTarget);
    });

    await h.engine.click('s1', '#form-post', { allowed_effects: [] });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['form_submit', 'unsafe_http_method'],
      blocked: true,
    });
    expect(h.routes.at(-1)?.outcome).toBe('aborted');

    await h.engine.click('s1', '#form-post', {
      allowed_effects: ['form_submit', 'unsafe_http_method'],
    });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['form_submit', 'unsafe_http_method'],
      blocked: false,
    });
    expect(h.routes.at(-1)?.outcome).toBe('continued');

    // GET form submission replay only needs form_submit; an allowed GET proceeds.
    h.onClick('#form-get', async () => {
      emitFormSubmission(h.cdp, getTarget, 'get');
      await h.routeRequest('GET', getTarget);
    });
    await h.engine.click('s1', '#form-get', { allowed_effects: ['form_submit'] });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['form_submit'],
      blocked: false,
    });
    expect(h.routes.at(-1)?.outcome).toBe('continued');
  });

  it('persistently blocks delayed POST/form effects after an action and fails closed next time', async () => {
    const h = createFakeBrowserRuntime();
    await h.open();
    await h.engine.click('s1', '#read', { allowed_effects: [] });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['read_only'],
      blocked: false,
    });

    // A timer fires 100ms later (after the action guard cleared): the route boundary still
    // blocks the unsafe method instead of failing open.
    expect((await h.routeRequest('POST', 'https://example.com/api')).outcome).toBe('aborted');

    // The next guarded action does not execute and reports unknown so the manager asks.
    const clicksBefore = h.clicks.length;
    await h.engine.click('s1', '#next', { allowed_effects: [] });
    expect(h.clicks.length).toBe(clicksBefore);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: true,
    });

    // Explicit once approval for unknown clears the pending flag and performs the action.
    await h.engine.click('s1', '#next', { allowed_effects: ['unknown'] });
    expect(h.clicks).toContain('#next');
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: false,
    });

    // A delayed form submission after an action is stopped host-side and becomes pending unknown.
    const target = 'https://example.com/late-form';
    emitFormSubmission(h.cdp, target, 'get');
    expect((await h.routeRequest('GET', target)).outcome).toBe('aborted');
    expect(h.cdp.sent.filter((entry) => entry.method === 'Page.stopLoading').length).toBe(1);
    const beforeAgain = h.clicks.length;
    await h.engine.click('s1', '#again', { allowed_effects: [] });
    expect(h.clicks.length).toBe(beforeAgain);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: true,
    });
  });

  it('fails closed without CDP and supports explicit unguarded human/payment actions', async () => {
    const noCdp = createFakeBrowserRuntime({ withCdp: false });
    await noCdp.open();
    await noCdp.engine.click('s1', '#pay', { allowed_effects: [] });
    expect(noCdp.clicks).toEqual([]);
    expect(noCdp.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: true,
    });
    await noCdp.engine.click('s1', '#pay', { unguarded: true });
    expect(noCdp.clicks).toEqual(['#pay']);
    expect(noCdp.engine.consumeActionEffects('s1')).toEqual({
      effects: ['read_only'],
      blocked: false,
    });
    expect(noCdp.routes).toEqual([]);

    const h = createFakeBrowserRuntime();
    await h.open();
    const target = 'https://example.com/pay';
    h.onClick('#pay', async () => {
      emitFormSubmission(h.cdp, target, 'post');
      await h.routeRequest('POST', target);
    });
    // Fresh payment approval / human action runs unguarded even when the page submits POST.
    await h.engine.click('s1', '#pay', { unguarded: true });
    expect(h.clicks).toEqual(['#pay']);
    expect(h.routes.at(-1)?.outcome).toBe('continued');
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['form_submit', 'unsafe_http_method'],
      blocked: false,
    });

    // Takeover switches the session to unguarded background requests until handback resets it.
    h.engine.setGuardMode('s1', 'unguarded');
    expect((await h.routeRequest('POST', 'https://example.com/human')).outcome).toBe('continued');
    h.engine.setGuardMode('s1', 'guarded');
    expect((await h.routeRequest('POST', 'https://example.com/agent')).outcome).toBe('aborted');
  });

  it('blocks click-triggered popups and WebSockets as unknown unless explicitly allowed', async () => {
    const h = createFakeBrowserRuntime();
    await h.open();
    let popupClosed = false;
    let allowedPopupClosed = false;
    let wsClosed = false;
    let wsConnected = false;
    let allowedWsClosed = false;
    let allowedWsConnected = false;

    h.onClick('#popup', () => {
      h.page.emit('popup', {
        close: async () => {
          popupClosed = true;
        },
      });
    });
    await h.engine.click('s1', '#popup', { allowed_effects: ['form_submit'] });
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: true,
    });
    expect(popupClosed).toBe(true);

    h.onClick('#popup-ok', () => {
      h.page.emit('popup', {
        close: async () => {
          allowedPopupClosed = true;
        },
      });
    });
    await h.engine.click('s1', '#popup-ok', { allowed_effects: ['unknown'] });
    expect(allowedPopupClosed).toBe(false);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: false,
    });

    h.onClick('#ws', async () => {
      await h.openWebSocket({
        onConnect: () => {
          wsConnected = true;
        },
        onClose: () => {
          wsClosed = true;
        },
      });
    });
    await h.engine.click('s1', '#ws', { allowed_effects: ['unsafe_http_method'] });
    expect(wsClosed).toBe(true);
    expect(wsConnected).toBe(false);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: true,
    });

    h.onClick('#ws-ok', async () => {
      await h.openWebSocket({
        onConnect: () => {
          allowedWsConnected = true;
        },
        onClose: () => {
          allowedWsClosed = true;
        },
      });
    });
    await h.engine.click('s1', '#ws-ok', { allowed_effects: ['unknown'] });
    expect(allowedWsConnected).toBe(true);
    expect(allowedWsClosed).toBe(false);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['unknown'],
      blocked: false,
    });
  });

  it('fails closed when popup or WebSocket route boundaries cannot be registered', async () => {
    const h = createFakeBrowserRuntime();
    // Simulate a browser context where WebSocket routing is unavailable.
    const engine = new PlaywrightCdpBrowserEngine(async () => {
      const browser = {
        async newContext() {
          return {
            async newPage() {
              return h.page;
            },
            async close() {
              return undefined;
            },
            async newCDPSession() {
              return h.cdp;
            },
            async route() {
              return undefined;
            },
            async routeWebSocket() {
              throw new Error('unsupported');
            },
            on() {
              return undefined;
            },
          };
        },
        async close() {
          return undefined;
        },
      };
      return { chromium: { connectOverCDP: async () => browser as never } };
    });
    await engine.open({
      sessionId: 's2',
      runId: 'run_guard',
      dataDir: '.',
      cdpUrl: 'http://127.0.0.1:9',
    });
    h.onClick('#blocked', async () => {
      await h.routeRequest('POST', 'https://example.com/submit');
    });
    await engine.click('s2', '#blocked', { allowed_effects: ['unsafe_http_method'] });
    expect(engine.consumeActionEffects('s2')).toEqual({ effects: ['unknown'], blocked: true });
    expect(h.routes).toEqual([]);
  });

  it('reports host filechooser and download events as structured effects', async () => {
    const h = createFakeBrowserRuntime();
    await h.open();
    let uploadCanceled = false;
    let downloadCanceled = false;
    h.onClick('#upload', async () => {
      h.page.emit('filechooser', {
        cancel: async () => {
          uploadCanceled = true;
        },
      });
    });
    await h.engine.click('s1', '#upload', { allowed_effects: [] });
    expect(uploadCanceled).toBe(true);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['upload'],
      blocked: true,
    });

    uploadCanceled = false;
    await h.engine.click('s1', '#upload', { allowed_effects: ['upload'] });
    expect(uploadCanceled).toBe(false);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['upload'],
      blocked: false,
    });

    // A download triggered while the guard is active is canceled and reported; outside an
    // action guard it stays fail-closed too.
    h.onClick('#download', async () => {
      h.page.emit('download', {
        suggestedFilename: () => 'report.txt',
        path: async () => null,
        cancel: async () => {
          downloadCanceled = true;
        },
      });
    });
    await h.engine.click('s1', '#download', { allowed_effects: [] });
    expect(downloadCanceled).toBe(true);
    expect(h.engine.consumeActionEffects('s1')).toEqual({
      effects: ['download'],
      blocked: true,
    });
  });
});
