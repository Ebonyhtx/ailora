import type {
  BrowserArtifactVerificationInput,
  BrowserArtifactVerificationResult,
} from '@ailora/protocol';
import type { ActivePageSession, PlaywrightContext, PlaywrightPage } from './types.js';
import { injectMicroCardBridge } from './verify-artifacts.js';

class BrowserVerificationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserVerificationTimeoutError';
  }
}

class BrowserVerificationAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserVerificationAbortedError';
  }
}

function isBrowserVerificationDeadlineError(error: unknown): boolean {
  return (
    error instanceof BrowserVerificationTimeoutError ||
    error instanceof BrowserVerificationAbortedError
  );
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * ADR-0069 Phase 3 Clean-Room Evaluator browser primitive. Opens a fresh isolated
 * BrowserContext (no user cookies/storage/extensions), serves only the frozen artifact
 * snapshot from a synthetic origin through route interception, aborts every non-synthetic
 * request (no egress), executes bounded steps and captures structured evidence.
 */
export async function runVerifyArtifact(
  active: ActivePageSession,
  input: BrowserArtifactVerificationInput,
  resolveCsp: (
    presentationSurface: 'micro_card' | 'app_bundle' | undefined,
    fileCount: number,
    verifyOrigin: string,
  ) => string,
): Promise<BrowserArtifactVerificationResult> {
  const verifyOrigin = 'http://artifact.verify.ailora.invalid';
  const filesByPath = new Map(
    input.files.map((file) => [file.path.split('/').filter(Boolean).join('/'), file] as const),
  );
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: { url: string; status?: number }[] = [];
  const screenshots: { readonly data: Uint8Array; readonly mime_type: string }[] = [];
  const findings: string[] = [];
  const stepResults: Array<{
    readonly step: number;
    readonly action: string;
    readonly ok: boolean;
    readonly detail: string;
  }> = [];
  let assertionsOk = true;
  let page: PlaywrightPage | null = null;
  let context: PlaywrightContext | null = null;
  try {
    context = await active.browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
      viewport: input.viewport ?? { width: 1280, height: 800 },
    });
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => {
      pageErrors.push((error.message || 'Uncaught page error').slice(0, 300));
    });
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300));
    });
    page.on('requestfailed', (request) => {
      failedRequests.push({ url: request.url().slice(0, 500) });
    });
    page.on('response', (response) => {
      if (response.status() >= 400) {
        failedRequests.push({ url: response.url().slice(0, 500), status: response.status() });
      }
    });
    if (typeof context.route !== 'function') {
      return {
        ok: false,
        verifiable: false,
        url: '',
        title: '',
        console_errors: [],
        page_errors: [],
        failed_requests: [],
        screenshots: [],
        findings: [],
        unavailable_reason: 'browser_unavailable',
        error: 'Artifact browser verification unavailable: route interception is unsupported',
      };
    }
    const artifactSurface =
      input.presentation_surface ?? (input.files.length === 1 ? 'micro_card' : 'app_bundle');
    const normalizedEntry = input.entry.replace(/^\/+/, '');
    const csp = resolveCsp(input.presentation_surface, input.files.length, verifyOrigin);
    await context.route('**/*', async (route) => {
      const rawUrl = route.request().url();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        await route.abort('failed');
        return;
      }
      if (parsed.origin !== verifyOrigin) {
        failedRequests.push({ url: rawUrl.slice(0, 500) });
        await route.abort('blockedbyclient');
        return;
      }
      if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
        failedRequests.push({ url: rawUrl.slice(0, 500), status: 403 });
        await route.abort('blockedbyclient');
        return;
      }
      let relPath: string;
      try {
        relPath =
          parsed.pathname === '/'
            ? normalizedEntry
            : decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      } catch {
        await route.fulfill({ status: 400, body: 'Bad Request' });
        return;
      }
      const file = filesByPath.get(relPath);
      if (!file) {
        failedRequests.push({ url: rawUrl.slice(0, 500), status: 404 });
        await route.fulfill({ status: 404, body: 'Not Found' });
        return;
      }
      const mime = file.mime_type.startsWith('text/javascript')
        ? 'text/javascript; charset=utf-8'
        : file.mime_type;
      const rawBody = Buffer.from(file.bytes);
      const body =
        artifactSurface === 'micro_card' && relPath === normalizedEntry && mime.includes('html')
          ? Buffer.from(injectMicroCardBridge(rawBody.toString('utf8')), 'utf8')
          : rawBody;
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': mime,
          'content-security-policy': csp,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
        body,
      });
    });
    const overallTimeout = Math.min(Math.max(input.timeout_ms ?? 60_000, 1000), 90_000);
    // Navigation, settling, steps, final evaluation and screenshots all share one overall
    // verification deadline; timeout accounting starts before the initial page load.
    const verificationDeadlineAt = Date.now() + overallTimeout;
    const remainingVerificationBudgetMs = (): number =>
      Math.max(1, verificationDeadlineAt - Date.now());
    const verificationAbortSignal = input.abortSignal;
    // Race every non-timeout-bounded Playwright call (evaluate/count/title/etc.) against the
    // shared deadline and the evaluator abort signal so a hung page cannot stall verification.
    // The guarded promise consumes late rejections to avoid unhandled rejections.
    const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
      if (verificationAbortSignal?.aborted) {
        throw new BrowserVerificationAbortedError('Browser verification cancelled.');
      }
      const guarded = Promise.resolve()
        .then(operation)
        .then(
          (value) => ({ kind: 'ok' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        );
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const outcome = await Promise.race([
          guarded,
          new Promise<{ readonly kind: 'timeout' } | { readonly kind: 'aborted' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), remainingVerificationBudgetMs());
            if (verificationAbortSignal) {
              onAbort = () => resolve({ kind: 'aborted' });
              if (verificationAbortSignal.aborted) onAbort();
              else verificationAbortSignal.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ]);
        if (outcome.kind === 'timeout') {
          throw new BrowserVerificationTimeoutError(
            `Browser verification exceeded its ${overallTimeout} ms deadline.`,
          );
        }
        if (outcome.kind === 'aborted') {
          throw new BrowserVerificationAbortedError('Browser verification cancelled.');
        }
        if (outcome.kind === 'error') throw outcome.error;
        return outcome.value;
      } finally {
        if (timer) clearTimeout(timer);
        if (verificationAbortSignal && onAbort) {
          verificationAbortSignal.removeEventListener('abort', onAbort);
        }
      }
    };
    const tolerateNonDeadline = async <T>(operation: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await bounded(operation);
      } catch (error) {
        if (isBrowserVerificationDeadlineError(error)) throw error;
        return fallback;
      }
    };
    page.setDefaultTimeout(Math.min(overallTimeout, 30_000));
    // Wait for CSS transitions / animated page swaps to finish so action screenshots are not
    // captured mid-transition and mistaken for layout defects. The settle wait is capped by the
    // remaining overall verification budget.
    const settleVisual = async (): Promise<void> => {
      const settleBudgetMs = remainingVerificationBudgetMs();
      const maxAnimationWaitMs = Math.min(900, Math.max(1, settleBudgetMs - 120));
      try {
        await bounded(() =>
          page!.evaluate(async (maxAnimWait: number) => {
            const g = globalThis as unknown as {
              readonly requestAnimationFrame?: (cb: () => void) => number;
              readonly document?: {
                getAnimations?: () => Array<{
                  readonly finished?: Promise<unknown>;
                }>;
              };
              readonly setTimeout: (cb: () => void, ms: number) => number;
            };
            if (typeof g.requestAnimationFrame === 'function') {
              await new Promise<void>((resolve) => g.requestAnimationFrame!(() => resolve()));
            }
            const anims = g.document?.getAnimations?.() ?? [];
            if (anims.length > 0) {
              await Promise.race([
                Promise.all(
                  anims.map((anim) => anim.finished?.catch(() => undefined) ?? Promise.resolve()),
                ),
                new Promise<void>((resolve) => g.setTimeout(resolve, maxAnimWait)),
              ]);
            }
            if (typeof g.requestAnimationFrame === 'function') {
              await new Promise<void>((resolve) => g.requestAnimationFrame!(() => resolve()));
            }
          }, maxAnimationWaitMs),
        );
      } catch (error) {
        if (isBrowserVerificationDeadlineError(error)) throw error;
        // Fall back to a bounded wall-clock settle below when evaluation is unavailable.
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(120, remainingVerificationBudgetMs())),
      );
    };
    await bounded(() =>
      page!.goto(`${verifyOrigin}/${encodeURI(normalizedEntry).replace(/#/g, '%23')}`, {
        waitUntil: 'load',
        timeout: remainingVerificationBudgetMs(),
      }),
    );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(300, remainingVerificationBudgetMs())),
    );
    const remainingStepBudgetMs = remainingVerificationBudgetMs;
    for (const [index, step] of (input.steps ?? []).entries()) {
      // Playwright treats timeout 0 as unlimited; clamp at 1 ms and cap by the remaining
      // verification budget so malformed timeout values can never hang the evaluator.
      const stepTimeout =
        step.timeout_ms !== undefined ? Math.max(1, Math.min(step.timeout_ms, 30_000)) : undefined;
      // Actions on a locally served frozen snapshot resolve immediately; cap the default wait
      // so a guessed/nonexistent selector fails fast with actionable evidence instead of
      // stalling the evaluator for the full page timeout.
      const actionTimeout = Math.min(
        stepTimeout ?? Math.min(overallTimeout, 5_000),
        remainingStepBudgetMs(),
      );
      if (step.action === 'wait_for') {
        if (!step.selector) {
          const detail = `step ${index + 1}: wait_for requires selector`;
          findings.push(detail);
          assertionsOk = false;
          stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
          continue;
        }
        const selector = step.selector;
        await bounded(() => page!.waitForSelector(selector, { timeout: actionTimeout }));
        await settleVisual();
      } else if (step.action === 'click') {
        if (!step.selector) {
          const detail = `step ${index + 1}: click requires selector`;
          findings.push(detail);
          assertionsOk = false;
          stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
          continue;
        }
        const selector = step.selector;
        await bounded(() => page!.locator(selector).first().click({ timeout: actionTimeout }));
        await settleVisual();
      } else if (step.action === 'fill') {
        if (!step.selector) {
          const detail = `step ${index + 1}: fill requires selector`;
          findings.push(detail);
          assertionsOk = false;
          stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
          continue;
        }
        const selector = step.selector;
        await bounded(() =>
          page!
            .locator(selector)
            .first()
            .fill(step.text ?? '', { timeout: actionTimeout }),
        );
        await settleVisual();
      } else if (step.action === 'press') {
        const key = step.text && step.text.length > 0 ? step.text : 'Enter';
        const selector = step.selector;
        if (selector) {
          await bounded(() =>
            page!.locator(selector).first().press(key, { timeout: actionTimeout }),
          );
        } else {
          await bounded(() => page!.keyboard.press(key));
        }
        await settleVisual();
      } else if (step.action === 'screenshot') {
        await settleVisual();
        const shot = await bounded(() =>
          page!.screenshot({
            type: 'png',
            ...(input.full_page ? { fullPage: true } : {}),
            timeout: remainingVerificationBudgetMs(),
          }),
        );
        screenshots.push({ data: shot, mime_type: 'image/png' });
      } else if (step.action === 'reload') {
        await bounded(() => page!.reload({ timeout: actionTimeout }));
        await settleVisual();
      } else if (
        step.action === 'assert_visible' ||
        step.action === 'assert_hidden' ||
        step.action === 'assert_text' ||
        step.action === 'assert_not_text'
      ) {
        if (
          (step.action === 'assert_visible' || step.action === 'assert_hidden') &&
          !step.selector
        ) {
          const detail = `step ${index + 1}: ${step.action} requires selector`;
          findings.push(detail);
          assertionsOk = false;
          stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
          continue;
        }
        if ((step.action === 'assert_text' || step.action === 'assert_not_text') && !step.text) {
          const detail = `step ${index + 1}: ${step.action} requires text`;
          findings.push(detail);
          assertionsOk = false;
          stepResults.push({ step: index + 1, action: step.action, ok: false, detail });
          continue;
        }
        // Use the same Playwright locator engine as click/fill/wait_for so CSS selectors and
        // Playwright text selectors (`:has-text(...)`, `text=...`, `role=...`) behave
        // consistently. Using `document.querySelector` here made valid Playwright selectors
        // look like missing elements and caused evaluators to loop on false failures.
        // Assertions also poll briefly for asynchronous DOM swaps (apps often update after a
        // short JS timer or transition) instead of treating the immediate pre-swap state as a
        // permanent defect; a genuinely unmet assertion still fails deterministically.
        const selector = step.selector ?? 'body';
        const assertionWaitMs = Math.min(stepTimeout ?? 800, 30_000, remainingStepBudgetMs());
        const assertionDeadline = Date.now() + assertionWaitMs;
        let state: { exists: boolean; visible: boolean; text: string } = {
          exists: false,
          visible: false,
          text: '',
        };
        let ok = false;
        let stateError: string | null = null;
        while (true) {
          stateError = null;
          try {
            const matches = page.locator(selector);
            const count = await bounded(() => matches.count());
            if (count > 0) {
              const target = matches.first();
              const visible =
                typeof target.isVisible === 'function'
                  ? await tolerateNonDeadline(() => target.isVisible!(), false)
                  : false;
              let rawText = '';
              if (typeof target.innerText === 'function') {
                rawText = await tolerateNonDeadline(() => target.innerText!(), '');
              } else if (typeof target.textContent === 'function') {
                rawText = (await tolerateNonDeadline(() => target.textContent!(), null)) ?? '';
              }
              state = {
                exists: true,
                visible,
                text: String(rawText).replace(/\s+/g, ' ').trim().slice(0, 4000),
              };
            } else {
              state = { exists: false, visible: false, text: '' };
            }
            if (step.action === 'assert_visible') ok = state.exists && state.visible;
            else if (step.action === 'assert_hidden') ok = !state.exists || !state.visible;
            else if (step.action === 'assert_text') {
              ok = state.exists && state.text.includes(step.text ?? '');
            } else {
              ok = !state.exists || !state.text.includes(step.text ?? '');
            }
          } catch (error) {
            if (isBrowserVerificationDeadlineError(error)) throw error;
            stateError = error instanceof Error ? error.message : 'invalid selector';
            ok = false;
          }
          if (ok || Date.now() >= assertionDeadline) break;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        const detail = ok
          ? 'ok'
          : stateError
            ? `${step.action} failed (selector=${selector}: ${stateError.slice(0, 160)})`
            : `${step.action} failed (selector=${selector}, exists=${state.exists}, visible=${state.visible}, text=${JSON.stringify(state.text.slice(0, 160))})`;
        stepResults.push({ step: index + 1, action: step.action, ok, detail });
        if (!ok) {
          assertionsOk = false;
          findings.push(`step ${index + 1}: ${detail}`);
        }
      }
    }
    await settleVisual();
    const layout = await tolerateNonDeadline(
      () =>
        page!.evaluate(() => {
          const g = globalThis as unknown as {
            readonly innerWidth: number;
            readonly innerHeight: number;
            readonly document: {
              readonly documentElement: {
                readonly scrollWidth: number;
                readonly scrollHeight: number;
              };
            };
          };
          const root = g.document.documentElement;
          const overflowX = Math.max(0, root.scrollWidth - g.innerWidth);
          return {
            viewport_width: Math.round(g.innerWidth),
            viewport_height: Math.round(g.innerHeight),
            scroll_width: Math.round(root.scrollWidth),
            scroll_height: Math.round(root.scrollHeight),
            horizontal_overflow: overflowX > 1,
            overflow_x: Math.round(overflowX),
          };
        }),
      undefined,
    );
    const finalShot = await bounded(() =>
      page!.screenshot({
        type: 'png',
        ...(input.full_page ? { fullPage: true } : {}),
        timeout: remainingVerificationBudgetMs(),
      }),
    );
    screenshots.push({ data: finalShot, mime_type: 'image/png' });
    const title = await tolerateNonDeadline(() => page!.title(), '');
    const pageExcerpt = (
      await tolerateNonDeadline(
        () =>
          page!.evaluate(() => {
            const g = globalThis as unknown as {
              readonly document: {
                readonly body?: { readonly innerText?: string; readonly textContent?: string };
              };
            };
            return String(g.document.body?.innerText ?? g.document.body?.textContent ?? '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 240);
          }),
        '',
      )
    ).slice(0, 240);
    const interactiveCount = await bounded(() => page!.locator('button, input, select').count());
    if (interactiveCount === 0) {
      findings.push('No interactive button/input elements detected in DOM.');
    }
    const rawWebglProbe = await tolerateNonDeadline(
      () =>
        page!.evaluate(() => {
          const g = globalThis as unknown as {
            document?: {
              querySelector?: (sel: string) => unknown;
              createElement?: (tag: string) => {
                getContext?: (kind: string) => unknown;
              };
            };
          };
          const hasCanvas = Boolean(g.document?.querySelector?.('canvas'));
          let webglAvailable = false;
          try {
            const probeCanvas = g.document?.createElement?.('canvas');
            const gl =
              probeCanvas?.getContext?.('webgl2') ??
              probeCanvas?.getContext?.('webgl') ??
              probeCanvas?.getContext?.('experimental-webgl');
            webglAvailable = Boolean(gl);
          } catch {
            webglAvailable = false;
          }
          return { hasCanvas, webglAvailable };
        }),
      undefined,
    );
    const webglProbe =
      rawWebglProbe &&
      typeof rawWebglProbe === 'object' &&
      typeof rawWebglProbe.webglAvailable === 'boolean'
        ? rawWebglProbe
        : undefined;
    if (webglProbe && !webglProbe.webglAvailable) {
      const mentionsWebgl = [...consoleErrors, ...pageErrors].some((line) => /webgl/i.test(line));
      if (webglProbe.hasCanvas || mentionsWebgl) {
        findings.push(
          'Verification browser lacks WebGL support (webgl_available=false); 3D/WebGL rendering cannot be verified in this browser environment.',
        );
      }
    }
    if (layout?.horizontal_overflow) {
      findings.push(
        `Horizontal overflow detected: scrollWidth ${layout.scroll_width}px > viewport ${layout.viewport_width}px.`,
      );
    }
    const dedupedFailed: { url: string; status?: number }[] = [];
    const seenFailed = new Set<string>();
    for (const request of failedRequests) {
      const key = `${request.url}|${request.status ?? ''}`;
      if (seenFailed.has(key)) continue;
      seenFailed.add(key);
      dedupedFailed.push(request);
    }
    return {
      ok:
        assertionsOk &&
        pageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        dedupedFailed.length === 0 &&
        !layout?.horizontal_overflow,
      verifiable: true,
      url: page.url(),
      title,
      console_errors: consoleErrors,
      page_errors: pageErrors,
      failed_requests: dedupedFailed,
      screenshots,
      findings,
      ...(webglProbe !== undefined ? { webgl_available: webglProbe.webglAvailable } : {}),
      ...(stepResults.length > 0 ? { step_results: stepResults } : {}),
      ...(pageExcerpt ? { page_excerpt: pageExcerpt } : {}),
      ...(layout ? { layout } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      verifiable: true,
      url: page ? page.url() : '',
      title: '',
      console_errors: consoleErrors,
      page_errors: [
        ...pageErrors,
        err instanceof Error && err.message ? err.message : 'artifact browser verification failed',
      ],
      failed_requests: failedRequests,
      screenshots,
      findings,
    };
  } finally {
    // A page stuck in an infinite JS loop can also stall close(); bound cleanup so timeout
    // evidence is returned promptly while context closure tears down the hung page.
    await settleWithin(page?.close().catch(() => undefined) ?? Promise.resolve(), 1_500);
    await settleWithin(context?.close().catch(() => undefined) ?? Promise.resolve(), 1_500);
  }
}
