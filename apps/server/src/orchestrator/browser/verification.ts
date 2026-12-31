import { randomUUID } from 'node:crypto';
import {
  BrowserHtmlVerificationResultSchema,
  type BrowserArtifactVerificationInput,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserHtmlVerificationInput,
  type BrowserHtmlVerificationResult,
} from '@ailora/protocol';
import type { BrowserHtmlEngineVerification } from '../../capabilities/index.js';
import { sanitizeVerificationRunId } from './helpers.js';
import type { BrowserManagerContext } from './types.js';

/**
 * ADR-0069 Phase 3: runs the Clean-Room Evaluator artifact verification in an isolated
 * transient managed browser context (fresh BrowserContext, no user cookies/login/extension,
 * synthetic origin only, all non-snapshot requests aborted). Fails closed when no browser
 * is available so the evaluator reports `browser_unavailable` instead of pretending pass.
 */
export async function verifyArtifact(
  ctx: BrowserManagerContext,
  input: BrowserArtifactVerificationInput,
): Promise<BrowserArtifactVerificationResult> {
  const unavailable = (reason: string): BrowserArtifactVerificationResult => ({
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
    error: `Browser verification unavailable: ${reason}`,
  });
  if (typeof ctx.engine.verifyArtifact !== 'function') {
    return unavailable('managed browser engine does not support artifact verification.');
  }
  if (ctx.options.browserEnabled === false) {
    return unavailable('browser verification is disabled (AILORA_BROWSER_ENABLED=false).');
  }
  const cdpUrl = ctx.options.cdpUrl?.trim() ?? '';
  const useLocalDriver = !cdpUrl && ctx.engine.supportsLocalLaunch === true;
  if (!cdpUrl && !useLocalDriver) {
    return unavailable('managed browser sidecar CDP URL is not configured.');
  }
  const sessionId = `verify_${randomUUID().slice(0, 12)}`;
  const runId = sanitizeVerificationRunId(input.runId);
  let opened = false;
  let browserConnected = false;
  let leaseAcquired = false;
  const leaseOwner = `browser:${sessionId}`;
  const overall = Number.isFinite(input.timeout_ms)
    ? Math.min(Math.max(input.timeout_ms ?? 60_000, 1000), 90_000)
    : 60_000;
  try {
    if (!useLocalDriver && ctx.options.sandboxClient) {
      await ctx.options.sandboxClient.acquireBrowser(leaseOwner);
      leaseAcquired = true;
    }
    await ctx.engine.open({
      sessionId,
      runId,
      dataDir: ctx.options.dataDir,
      cdpUrl,
      ...(ctx.options.cdpToken ? { cdpToken: ctx.options.cdpToken } : {}),
      skipUserAgentOverride: true,
      onConnected: () => {
        browserConnected = true;
      },
    });
    opened = true;
    browserConnected = true;
    return await ctx.engine.verifyArtifact(sessionId, {
      ...input,
      runId,
      timeout_ms: overall,
    });
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : 'browser verification failed.';
    if (!opened && !browserConnected) {
      return unavailable(message);
    }
    return {
      ok: false,
      verifiable: true,
      url: '',
      title: '',
      console_errors: [],
      page_errors: [`Browser verification failed: ${message}`],
      failed_requests: [],
      screenshots: [],
      findings: [],
    };
  } finally {
    await ctx.engine.close(sessionId).catch(() => undefined);
    if (leaseAcquired) {
      await ctx.options.sandboxClient?.releaseBrowser(leaseOwner).catch(() => undefined);
    }
  }
}

async function runTransientVerification(
  ctx: BrowserManagerContext,
  input: {
    readonly runId: string;
    readonly capability: 'html' | 'bundle';
    readonly invoke: (sessionId: string) => Promise<BrowserHtmlEngineVerification>;
  },
): Promise<BrowserHtmlVerificationResult> {
  const unavailable = (reason: string): BrowserHtmlVerificationResult => ({
    ok: false,
    verifiable: false,
    errors: [`Browser verification unavailable: ${reason}`],
    warnings: [],
    smoke_tested_in_browser: false,
  });
  if (ctx.options.browserEnabled === false) {
    return unavailable('browser verification is disabled (AILORA_BROWSER_ENABLED=false).');
  }
  const cdpUrl = ctx.options.cdpUrl?.trim() ?? '';
  const useLocalDriver = !cdpUrl && ctx.engine.supportsLocalLaunch === true;
  if (!cdpUrl && !useLocalDriver) {
    return unavailable('managed browser sidecar CDP URL is not configured.');
  }
  const sessionId = `verify_${randomUUID().slice(0, 12)}`;
  const runId = sanitizeVerificationRunId(input.runId);
  let opened = false;
  let browserConnected = false;
  let leaseAcquired = false;
  const leaseOwner = `browser:${sessionId}`;
  try {
    if (!useLocalDriver && ctx.options.sandboxClient) {
      await ctx.options.sandboxClient.acquireBrowser(leaseOwner);
      leaseAcquired = true;
    }
    await ctx.engine.open({
      sessionId,
      runId,
      dataDir: ctx.options.dataDir,
      cdpUrl,
      ...(ctx.options.cdpToken ? { cdpToken: ctx.options.cdpToken } : {}),
      skipUserAgentOverride: true,
      onConnected: () => {
        browserConnected = true;
      },
    });
    opened = true;
    browserConnected = true;
    const result = await input.invoke(sessionId);
    const parsed = BrowserHtmlVerificationResultSchema.safeParse({
      ok: result.ok && result.errors.length === 0,
      verifiable: true,
      errors: [...result.errors],
      warnings: [...result.warnings],
      smoke_tested_in_browser: true,
      interactive_count: result.interactive_count,
    });
    if (!parsed.success) {
      return {
        ok: false,
        verifiable: true,
        errors: ['Browser verification failed: invalid result returned by the browser engine.'],
        warnings: [],
        smoke_tested_in_browser: true,
      };
    }
    return parsed.data;
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : 'browser verification failed.';
    if (!opened && !browserConnected) {
      // The sidecar/CDP endpoint could not be reached at all; callers may use the static floor.
      return unavailable(message);
    }
    // The browser did start: a crash, timeout or verification exception is a real failure,
    // never a reason to treat the app as statically passing.
    return {
      ok: false,
      verifiable: true,
      errors: [`Browser verification failed: ${message}`],
      warnings: [],
      smoke_tested_in_browser: true,
    };
  } finally {
    await ctx.engine.close(sessionId).catch(() => undefined);
    if (leaseAcquired) {
      await ctx.options.sandboxClient?.releaseBrowser(leaseOwner).catch(() => undefined);
    }
  }
}

/**
 * Verifies self-contained micro-app HTML inside the managed browser sidecar over CDP.
 * Uses a transient engine session (no persisted `browser_sessions` row, no live card,
 * no network navigation and no approval) and fails closed when no browser is available.
 */
export async function verifyHtml(
  ctx: BrowserManagerContext,
  input: BrowserHtmlVerificationInput,
): Promise<BrowserHtmlVerificationResult> {
  if (typeof ctx.engine.verifyHtml !== 'function') {
    return {
      ok: false,
      verifiable: false,
      errors: [
        'Browser verification unavailable: managed browser engine does not support HTML verification.',
      ],
      warnings: [],
      smoke_tested_in_browser: false,
    };
  }
  return runTransientVerification(ctx, {
    runId: input.runId,
    capability: 'html',
    invoke: (sessionId) => ctx.engine.verifyHtml!(sessionId, input.html),
  });
}

/**
 * Verifies an app bundle (multi-file ESM/WASM/Worker) through route interception in the
 * managed browser; no core filesystem path or main-app origin is exposed to the sidecar.
 */
export async function verifyBundle(
  ctx: BrowserManagerContext,
  input: BrowserBundleVerificationInput,
): Promise<BrowserHtmlVerificationResult> {
  if (typeof ctx.engine.verifyBundle !== 'function') {
    return {
      ok: false,
      verifiable: false,
      errors: [
        'Browser verification unavailable: managed browser engine does not support bundle verification.',
      ],
      warnings: [],
      smoke_tested_in_browser: false,
    };
  }
  return runTransientVerification(ctx, {
    runId: input.runId,
    capability: 'bundle',
    invoke: (sessionId) => ctx.engine.verifyBundle!(sessionId, input),
  });
}
