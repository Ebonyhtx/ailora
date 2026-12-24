import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BrowserArtifactStepSchema } from '@ailora/protocol';
import { PlaywrightCdpBrowserEngine } from '../capabilities/browser-engine.js';

interface FakeLocator {
  readonly selector: string;
  count(): Promise<number>;
  first(): FakeLocator;
  click(options?: { readonly timeout?: number }): Promise<void>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  type(): Promise<void>;
  press(key: string, options?: { readonly timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
  innerText(): Promise<string>;
  textContent(): Promise<string | null>;
}

type TextBySelector = Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);

function createFakeLocator(
  selector: string,
  textBySelector: TextBySelector,
  onClick?: () => void,
  onTimeout?: (timeout: number | undefined) => void,
) {
  const current = () => (typeof textBySelector === 'function' ? textBySelector() : textBySelector);
  const locator: FakeLocator = {
    selector,
    async count() {
      return selector in current() ? 1 : 0;
    },
    first() {
      return locator;
    },
    async click(options) {
      onTimeout?.(options?.timeout);
      onClick?.();
    },
    async fill(_value, options) {
      onTimeout?.(options?.timeout);
    },
    async type() {},
    async press(_key, options) {
      onTimeout?.(options?.timeout);
    },
    async isVisible() {
      return selector in current();
    },
    async innerText() {
      return current()[selector] ?? '';
    },
    async textContent() {
      return current()[selector] ?? '';
    },
  };
  return locator;
}

type FakeRouteFulfill = {
  readonly body?: string | Buffer;
  readonly headers?: Record<string, string>;
};

type FakeRouteHandler = (route: {
  request(): { url(): string };
  fulfill(input: FakeRouteFulfill): Promise<void>;
  abort(reason?: string): Promise<void>;
}) => Promise<void>;

function createEngine(
  textBySelector: TextBySelector,
  options: {
    readonly onClick?: (selector: string) => void;
    readonly onTimeout?: (timeout: number | undefined) => void;
    readonly layoutOverflow?: boolean;
    readonly evaluateHangs?: boolean;
    readonly webglProbe?: { readonly hasCanvas: boolean; readonly webglAvailable: boolean };
    readonly onSetContent?: (
      html: string,
      options?: { readonly waitUntil?: string; readonly timeout?: number },
    ) => void;
    readonly onRoute?: (handler: FakeRouteHandler) => void;
  } = {},
) {
  const engine = new PlaywrightCdpBrowserEngine();
  const page = {
    async goto() {
      return { status: () => 200 };
    },
    async setContent(
      html: string,
      setContentOptions?: { readonly waitUntil?: string; readonly timeout?: number },
    ) {
      options.onSetContent?.(html, setContentOptions);
    },
    url() {
      return 'http://artifact.verify.ailora.invalid/index.html';
    },
    async title() {
      return 'Artifact';
    },
    async content() {
      return '';
    },
    async innerText() {
      return '';
    },
    locator(selector: string) {
      return createFakeLocator(
        selector,
        textBySelector,
        () => options.onClick?.(selector),
        options.onTimeout,
      );
    },
    keyboard: {
      async press() {},
      async insertText() {},
    },
    mouse: {
      async wheel() {},
    },
    async evaluate<R, Arg = undefined>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R> {
      if (options.evaluateHangs) return new Promise<R>(() => {});
      const source = String(fn);
      if (source.includes('scrollWidth')) {
        return {
          viewport_width: 800,
          viewport_height: 600,
          scroll_width: options.layoutOverflow ? 920 : 800,
          scroll_height: 1200,
          horizontal_overflow: options.layoutOverflow === true,
          overflow_x: options.layoutOverflow ? 120 : 0,
        } as R;
      }
      if (source.includes('innerText')) {
        return '可见正文'.repeat(200) as R;
      }
      if (source.includes('webgl2') && options.webglProbe) {
        return options.webglProbe as R;
      }
      void arg;
      return undefined as R;
    },
    async screenshot() {
      return Buffer.from([1, 2, 3]);
    },
    async waitForSelector() {},
    async reload() {},
    on() {},
    setDefaultTimeout() {},
    async close() {},
  };
  const context = {
    async newPage() {
      return page;
    },
    async close() {},
    async route(_pattern: string, handler: FakeRouteHandler) {
      options.onRoute?.(handler);
    },
  };
  const browser = {
    async newContext() {
      return context;
    },
    async close() {},
  };
  const sessions = (
    engine as unknown as {
      sessions: Map<string, Record<string, unknown>>;
    }
  ).sessions;
  sessions.set('s1', {
    browser,
    context,
    page,
    runId: 'run_verify_1',
    dataDir: '',
  });
  return engine;
}

const FILES = [
  {
    path: 'index.html',
    mime_type: 'text/html',
    bytes: Buffer.from('<html></html>'),
    sha256: 'a'.repeat(64),
  },
];

describe('Playwright artifact verification assertions', () => {
  it('uses Playwright locator syntax for assertions and keeps result payload bounded', async () => {
    const engine = createEngine({
      'button:has-text("留一盏灯")': '留一盏灯',
      body: '暖灯纸页 留一盏灯 冬晨的物候',
    });
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      steps: [
        { action: 'assert_visible', selector: 'button:has-text("留一盏灯")' },
        { action: 'click', selector: 'button:has-text("留一盏灯")' },
        { action: 'assert_text', selector: 'button:has-text("留一盏灯")', text: '留一盏灯' },
        { action: 'assert_hidden', selector: '[data-missing]' },
        { action: 'assert_not_text', text: '不存在的文案' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.step_results?.map((step) => step.ok)).toEqual([true, true, true, true]);
    expect(result.page_excerpt?.length).toBeLessThanOrEqual(240);
  });

  it('injects the BoardBridge bootstrap before app scripts in HTML and artifact verification', async () => {
    const htmlDocs: string[] = [];
    const htmlSetOptions: Array<
      { readonly waitUntil?: string; readonly timeout?: number } | undefined
    > = [];
    let routeHandler: FakeRouteHandler | null = null;
    const engine = createEngine(
      { body: '桥接正常' },
      {
        onSetContent: (html, options) => {
          htmlDocs.push(html);
          htmlSetOptions.push(options);
        },
        onRoute: (handler) => {
          routeHandler = handler;
        },
      },
    );
    const htmlResult = await engine.verifyHtml(
      's1',
      '<div id="app">ok</div><script>window.started = !!window.ailoraBoard;</script>',
    );
    expect(htmlResult.ok).toBe(true);
    expect(htmlSetOptions[0]?.waitUntil).toBe('load');
    expect(htmlDocs[0]).toContain('window.__AILORA_BOARD_STATE__');
    expect(htmlDocs[0]?.indexOf('window.__AILORA_BOARD_STATE__')).toBeLessThan(
      htmlDocs[0]?.indexOf('window.started = !!window.ailoraBoard;') ?? -1,
    );

    const artifactResult = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: [
        {
          ...FILES[0]!,
          bytes: Buffer.from(
            '<!doctype html><html><head><script>window.started = !!window.ailoraBoard;</script></head><body>桥接正常</body></html>',
          ),
        },
      ],
      steps: [],
    });
    expect(artifactResult.ok).toBe(true);
    expect(routeHandler).toBeTruthy();
    let fulfilledBody = '';
    await routeHandler!({
      request: () => ({ url: () => 'http://artifact.verify.ailora.invalid/index.html' }),
      fulfill: async (input) => {
        fulfilledBody = Buffer.isBuffer(input.body)
          ? input.body.toString('utf8')
          : String(input.body ?? '');
      },
      abort: async () => undefined,
    });
    expect(fulfilledBody).toContain('window.__AILORA_BOARD_STATE__');
    expect(fulfilledBody.indexOf('window.__AILORA_BOARD_STATE__')).toBeLessThan(
      fulfilledBody.indexOf('window.started = !!window.ailoraBoard;'),
    );
  });

  it('provides a localStorage-compatible BoardBridge storage shim during verification', async () => {
    const docs: string[] = [];
    const engine = createEngine(
      { body: 'shim' },
      {
        onSetContent: (html) => docs.push(html),
      },
    );
    await engine.verifyHtml('s1', '<button type="button">ok</button>');
    const script = /<script>([\s\S]*?)<\/script>/.exec(docs[0] ?? '')?.[1];
    expect(script).toBeTruthy();
    const windowLike: Record<string, unknown> = {};
    Object.defineProperty(windowLike, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('opaque origin');
      },
    });
    runInNewContext(script!, { window: windowLike });
    const storage = windowLike['ailoraStorage'] as {
      setItem(key: string, value: string): void;
      getItem(key: string): string | null;
    };
    const board = windowLike['ailoraBoard'] as {
      storage: {
        get(key: string, fallback: unknown): unknown;
        set(key: string, value: unknown): void;
      };
    };
    storage.setItem('tab', '2');
    expect(storage.getItem('tab')).toBe('2');
    expect(
      (windowLike['localStorage'] as { getItem(key: string): string | null }).getItem('tab'),
    ).toBe('2');
    board.storage.set('count', 3);
    expect(board.storage.get('count', 0)).toBe(3);
  });

  it('reports a failed assertion as a finding with selector context', async () => {
    const engine = createEngine({
      'button:has-text("留一盏灯")': '留一盏灯',
      body: '暖灯纸页',
    });
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      steps: [
        {
          action: 'assert_text',
          selector: 'button:has-text("留一盏灯")',
          text: '不匹配',
          timeout_ms: 50,
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.step_results?.[0]?.ok).toBe(false);
    expect(result.findings[0]).toContain('assert_text failed');
    expect(result.findings[0]).toContain('留一盏灯');
  });

  it('rejects zero step timeouts in the shared schema and clamps direct engine calls', async () => {
    expect(
      BrowserArtifactStepSchema.safeParse({ action: 'click', selector: '#go', timeout_ms: 0 })
        .success,
    ).toBe(false);
    const observedTimeouts: Array<number | undefined> = [];
    const engine = createEngine(
      { '#go': '去' },
      { onTimeout: (timeout) => observedTimeouts.push(timeout) },
    );
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      steps: [{ action: 'click', selector: '#go', timeout_ms: 0 }],
    });
    expect(result.ok).toBe(true);
    expect(observedTimeouts[0]).toBe(1);
  });

  it('fails malformed action steps instead of reporting ok', async () => {
    const engine = createEngine({ body: '暖灯纸页' });
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      steps: [
        { action: 'wait_for' },
        { action: 'click' },
        { action: 'fill' },
        { action: 'assert_visible' },
        { action: 'assert_hidden' },
        { action: 'assert_text', selector: '#body' },
        { action: 'assert_not_text', selector: '#body' },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.step_results).toHaveLength(7);
    expect(result.step_results?.every((step) => step.ok === false)).toBe(true);
    const findings = result.findings.join(' ');
    expect(findings).toContain('wait_for requires selector');
    expect(findings).toContain('click requires selector');
    expect(findings).toContain('fill requires selector');
    expect(findings).toContain('assert_visible requires selector');
    expect(findings).toContain('assert_hidden requires selector');
    expect(findings).toContain('assert_text requires text');
    expect(findings).toContain('assert_not_text requires text');
  });

  it('polls brief asynchronous DOM swaps instead of failing pre-transition assertions', async () => {
    let textMap: Record<string, string> = {
      '#article': '旧篇目',
    };
    const engine = createEngine(() => textMap, {
      onClick: (selector) => {
        if (selector !== '#tab2') return;
        setTimeout(() => {
          textMap = { '#article': '新篇目全文' };
        }, 250);
      },
    });
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      steps: [
        { action: 'click', selector: '#tab2' },
        { action: 'assert_text', selector: '#article', text: '新篇目', timeout_ms: 1000 },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.step_results?.find((step) => step.action === 'assert_text')?.ok).toBe(true);
  });

  it('fails verification when deterministic layout reports horizontal overflow', async () => {
    const engine = createEngine({ body: '暖灯纸页' }, { layoutOverflow: true });
    const result = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
    });
    expect(result.ok).toBe(false);
    expect(result.layout?.horizontal_overflow).toBe(true);
    expect(result.layout?.overflow_x).toBe(120);
    expect(result.findings.join(' ')).toContain('Horizontal overflow detected');
  });

  it('declares playwright-core as a production dependency so pruned deploys can verify artifacts', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
    };
    expect(pkg.dependencies?.['playwright-core']).toBeTruthy();
    expect(pkg.devDependencies?.['playwright-core']).toBeUndefined();
  });

  it('bounds hung page evaluations by the verification deadline and abort signal', async () => {
    const engine = createEngine({ body: '暖灯纸页' }, { evaluateHangs: true });
    const startedAt = Date.now();
    const deadlineResult = await engine.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      timeout_ms: 1000,
    });
    expect(Date.now() - startedAt).toBeLessThan(4500);
    expect(deadlineResult.ok).toBe(false);
    expect(deadlineResult.page_errors.join(' ')).toMatch(/deadline/i);

    const engine2 = createEngine({ body: '暖灯纸页' }, { evaluateHangs: true });
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 50);
    const abortStartedAt = Date.now();
    const abortResult = await engine2.verifyArtifact('s1', {
      runId: 'run_verify_1',
      bundleId: 'bundle_1',
      entry: 'index.html',
      files: FILES,
      timeout_ms: 60_000,
      abortSignal: controller.signal,
    });
    clearTimeout(abortTimer);
    expect(Date.now() - abortStartedAt).toBeLessThan(1500);
    expect(abortResult.ok).toBe(false);
    expect(abortResult.page_errors.join(' ')).toMatch(/cancelled/i);
  });

  it('reports webgl_available accurately and adds an explicit finding when a canvas app cannot obtain WebGL (ADR-0086)', async () => {
    const noWebglEngine = createEngine(
      { body: '3D 场景' },
      { webglProbe: { hasCanvas: true, webglAvailable: false } },
    );
    const missingRes = await noWebglEngine.verifyArtifact('s1', {
      runId: 'run_webgl_1',
      bundleId: 'bundle_webgl_1',
      entry: 'index.html',
      files: FILES,
    });
    expect(missingRes.webgl_available).toBe(false);
    expect(missingRes.findings.join(' ')).toContain('webgl_available=false');

    const webglEngine = createEngine(
      { body: '3D 场景' },
      { webglProbe: { hasCanvas: true, webglAvailable: true } },
    );
    const okRes = await webglEngine.verifyArtifact('s1', {
      runId: 'run_webgl_2',
      bundleId: 'bundle_webgl_2',
      entry: 'index.html',
      files: FILES,
    });
    expect(okRes.webgl_available).toBe(true);
    expect(okRes.findings.join(' ')).not.toContain('webgl_available=false');
  });
});
