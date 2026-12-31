import { buildPrimaryBundleCsp, type BrowserBundleVerificationInput } from '@ailora/protocol';
import type {
  ActivePageSession,
  BrowserHtmlEngineVerification,
  PlaywrightConsoleMessage,
} from './types.js';

/**
 * Minimal BoardBridge-compatible bootstrap for isolated micro-card verification. The live
 * preview iframe injects `window.ailoraBoard`, `window.ailoraStorage` and
 * `window.__AILORA_BOARD_STATE__` before any app script runs; the worker smoke check and
 * Clean-Room Evaluator must provide the same startup surface or legitimate bridge-using apps
 * would fail with ReferenceError only in verification.
 */
export const MICRO_CARD_BRIDGE_BOOTSTRAP = `<script>(function () {
  var VERIFY_STORAGE_KEY = '__ailora_verify_board_state__';
  var WINDOW_NAME_PREFIX = '__AILORA_VERIFY_STATE__:';
  var nativeLs = null;
  try {
    var candidateLs = window.localStorage;
    if (candidateLs) {
      candidateLs.setItem('__ailora_probe__', '1');
      candidateLs.removeItem('__ailora_probe__');
      nativeLs = candidateLs;
    }
  } catch (e) {
    nativeLs = null;
  }
  function loadPersistedState() {
    var raw = null;
    if (nativeLs) {
      try { raw = nativeLs.getItem(VERIFY_STORAGE_KEY); } catch (e) { raw = null; }
    }
    if (!raw) {
      try {
        if (typeof window.name === 'string' && window.name.indexOf(WINDOW_NAME_PREFIX) === 0) {
          raw = window.name.slice(WINDOW_NAME_PREFIX.length);
        }
      } catch (e) {}
    }
    if (!raw) return {};
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return {};
  }
  var stateStore = loadPersistedState();
  function persistState() {
    var serialized;
    try { serialized = JSON.stringify(stateStore); } catch (e) { return; }
    if (nativeLs) {
      try {
        nativeLs.setItem(VERIFY_STORAGE_KEY, serialized);
        try {
          if (typeof window.name === 'string' && window.name.indexOf(WINDOW_NAME_PREFIX) === 0) {
            window.name = '';
          }
        } catch (e1) {}
        return;
      } catch (e) {
        try { nativeLs.removeItem(VERIFY_STORAGE_KEY); } catch (e2) {}
      }
    }
    try { window.name = WINDOW_NAME_PREFIX + serialized; } catch (e) {}
  }
  function clone(o) { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return {}; } }
  var storageApi = Object.freeze({
    get: function (k, f) {
      var key = String(k || '');
      if (!key) return f === undefined ? null : f;
      return Object.prototype.hasOwnProperty.call(stateStore, key)
        ? stateStore[key]
        : (f === undefined ? null : f);
    },
    set: function (k, v) {
      var key = String(k || '').slice(0, 180);
      if (key) {
        stateStore[key] = v;
        persistState();
      }
    },
    remove: function (k) {
      delete stateStore[String(k || '')];
      persistState();
    },
    clear: function () {
      for (var p in stateStore) {
        if (Object.prototype.hasOwnProperty.call(stateStore, p)) delete stateStore[p];
      }
      persistState();
    },
    keys: function () { return Object.keys(stateStore); },
    all: function () { return clone(stateStore); }
  });
  var LS_PREFIX = '__ls:';
  var lsShim = {
    get length() {
      return Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; }).length;
    },
    key: function (index) {
      var lsKeys = Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; });
      var rawKey = lsKeys[index];
      return typeof rawKey === 'string' ? rawKey.slice(LS_PREFIX.length) : null;
    },
    getItem: function (k) {
      var key = LS_PREFIX + String(k);
      if (!Object.prototype.hasOwnProperty.call(stateStore, key)) return null;
      var val = stateStore[key];
      return val === undefined || val === null ? null : String(val);
    },
    setItem: function (k, v) { storageApi.set(LS_PREFIX + String(k), String(v)); },
    removeItem: function (k) { storageApi.remove(LS_PREFIX + String(k)); },
    clear: function () {
      var toDelete = Object.keys(stateStore).filter(function (k) { return k.indexOf(LS_PREFIX) === 0; });
      toDelete.forEach(function (k) { storageApi.remove(k); });
    }
  };
  if (!nativeLs) {
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        enumerable: true,
        get: function () { return lsShim; }
      });
    } catch (e2) {}
  }
  window.__AILORA_BOARD_STATE__ = stateStore;
  window.ailoraStorage = lsShim;
  window.ailoraBoard = Object.freeze({
    theme: 'cotton-paper',
    actions: Object.freeze([]),
    get state() { return clone(stateStore); },
    getState: function () { return clone(stateStore); },
    storage: storageApi,
    emitAction: function () {},
    triggerAction: function () { return false; },
    updateState: function (patch) {
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
        for (var pk in patch) {
          if (Object.prototype.hasOwnProperty.call(patch, pk)) stateStore[pk] = patch[pk];
        }
        persistState();
      }
    },
    citeToChat: function () {}
  });
})();</script>`;

export function injectMicroCardBridge(html: string): string {
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}${MICRO_CARD_BRIDGE_BOOTSTRAP}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(
      /<html\b[^>]*>/i,
      (match) => `${match}<head>${MICRO_CARD_BRIDGE_BOOTSTRAP}</head>`,
    );
  }
  if (/<!doctype[^>]*>/i.test(html)) {
    return html.replace(/<!doctype[^>]*>/i, (match) => `${match}${MICRO_CARD_BRIDGE_BOOTSTRAP}`);
  }
  return `${MICRO_CARD_BRIDGE_BOOTSTRAP}${html}`;
}

async function withVerificationGuardMode<T>(
  active: ActivePageSession,
  run: () => Promise<T>,
): Promise<T> {
  const previous = active.guardMode;
  active.guardMode = 'unguarded';
  try {
    return await run();
  } finally {
    active.guardMode = previous;
  }
}

export async function runVerifyHtml(
  active: ActivePageSession,
  html: string,
  microCardCsp: string,
): Promise<BrowserHtmlEngineVerification> {
  return await withVerificationGuardMode(active, async () => {
    const page = await active.context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const warnings: string[] = [];
    const onPageError = (error: Error): void => {
      errors.push(error.message || 'Uncaught page error');
    };
    const onConsole = (message: PlaywrightConsoleMessage): void => {
      if (message.type() === 'error') errors.push(message.text());
    };
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    try {
      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${microCardCsp}">${MICRO_CARD_BRIDGE_BOOTSTRAP}</head><body>${html}</body></html>`;
      await page.setContent(doc, { waitUntil: 'load', timeout: 15_000 });
      // Let deferred initializers and microtasks run so startup crashes (for example a
      // render() call after `cur = -1` that throws before marking the first page active) are
      // captured as real page errors instead of slipping through static-only syntax checks.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const interactiveCount = await page.locator('button, input, select').count();
      if (interactiveCount === 0) {
        warnings.push('No interactive button/input elements detected in DOM.');
      }
      return {
        ok: errors.length === 0,
        errors,
        warnings,
        interactive_count: interactiveCount,
      };
    } finally {
      await page.close().catch(() => undefined);
    }
  });
}

/**
 * Verifies a multi-file app bundle in the managed browser without exposing core filesystem
 * paths: a synthetic same-origin URL space is fulfilled by route interception so real ESM,
 * relative fetch, WASM, and Worker execution all run under the primary bundle CSP.
 */
export async function runVerifyBundle(
  active: ActivePageSession,
  input: BrowserBundleVerificationInput,
): Promise<BrowserHtmlEngineVerification> {
  return await withVerificationGuardMode(active, async () => {
    if (typeof active.context.route !== 'function') {
      return {
        ok: false,
        errors: ['Bundle browser verification unavailable: route interception is unsupported'],
        warnings: [],
        interactive_count: 0,
      };
    }
    const verifyOrigin = 'http://bundle.verify.ailora.invalid';
    const filesByPath = new Map(
      input.files.map((file) => [file.path.split('/').filter(Boolean).join('/'), file] as const),
    );
    const page = await active.context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const warnings: string[] = [];
    page.on('pageerror', (error) => {
      errors.push(error.message || 'Uncaught page error');
    });
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('requestfailed', (request) => {
      const failure = request.failure();
      errors.push(
        `Request failed: ${request.url()}${failure?.errorText ? ` (${failure.errorText})` : ''}`,
      );
    });
    const csp = buildPrimaryBundleCsp(verifyOrigin);
    await active.context.route('**/*', async (route) => {
      const rawUrl = route.request().url();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        await route.abort('failed');
        return;
      }
      if (parsed.origin !== verifyOrigin) {
        await route.abort('blockedbyclient');
        return;
      }
      if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
        await route.abort('blockedbyclient');
        return;
      }
      let relPath: string;
      try {
        relPath =
          parsed.pathname === '/' ? input.entry : decodeURIComponent(parsed.pathname.slice(1));
      } catch {
        await route.fulfill({ status: 400, body: 'Bad Request' });
        return;
      }
      const file = filesByPath.get(relPath);
      if (!file) {
        errors.push(`Missing bundle asset: /${relPath}`);
        await route.fulfill({ status: 404, body: 'Not Found' });
        return;
      }
      const mime =
        file.mime_type.startsWith('text/javascript') ||
        file.mime_type.startsWith('application/javascript')
          ? 'text/javascript; charset=utf-8'
          : file.mime_type;
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': mime,
          'content-security-policy': csp,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
        body: Buffer.from(file.bytes),
      });
    });
    try {
      await page.goto(`${verifyOrigin}/${encodeURI(input.entry).replace(/#/g, '%23')}`, {
        waitUntil: 'load',
        timeout: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const interactiveCount = await page.locator('button, input, select').count();
      if (interactiveCount === 0) {
        warnings.push('No interactive button/input elements detected in DOM.');
      }
      return {
        ok: errors.length === 0,
        errors,
        warnings,
        interactive_count: interactiveCount,
      };
    } catch (err) {
      errors.push(
        `Bundle navigation failed: ${err instanceof Error && err.message ? err.message : 'unknown error'}`,
      );
      return { ok: false, errors, warnings, interactive_count: 0 };
    } finally {
      await page.close().catch(() => undefined);
    }
  });
}
