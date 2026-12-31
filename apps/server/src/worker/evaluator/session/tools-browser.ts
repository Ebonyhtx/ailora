import { randomUUID } from 'node:crypto';
import { wrapUntrustedArtifact } from '@ailora/protocol';
import { guessMimeType } from '../../../config/workspace-fs.js';
import { safeReadUnderRoot, safeWriteEvidence } from './fs-guard.js';
import { resolveFrozenBrowserEntry } from './snapshot.js';
import { MAX_SNAPSHOT_READ_BYTES, wrapEvaluatorText, type EvaluatorToolContext } from './types.js';

export async function executeVerifyBrowser(
  session: EvaluatorToolContext,
  input: {
    readonly artifact_path?: string | undefined;
    readonly steps?:
      | readonly {
          readonly action:
            | 'wait_for'
            | 'click'
            | 'fill'
            | 'press'
            | 'screenshot'
            | 'reload'
            | 'assert_visible'
            | 'assert_hidden'
            | 'assert_text'
            | 'assert_not_text';
          readonly selector?: string | undefined;
          readonly text?: string | undefined;
          readonly timeout_ms?: number | undefined;
        }[]
      | undefined;
    readonly viewport?: { readonly width: number; readonly height: number } | undefined;
    readonly full_page?: boolean | undefined;
    readonly timeout_ms?: number | undefined;
  },
): Promise<Record<string, unknown>> {
  const manager = session.ctx.browserSessionManager;
  if (!manager || typeof manager.verifyArtifact !== 'function') {
    return {
      ok: false,
      unavailable: true,
      unavailable_reason: 'browser_unavailable',
      error: 'Managed browser artifact verification is unavailable on this desk.',
    };
  }
  const resolvedEntry = resolveFrozenBrowserEntry(session.snapshot, input.artifact_path);
  if (!resolvedEntry) {
    const rawPath = input.artifact_path?.trim() ?? '/';
    const requested =
      rawPath === '/' || rawPath.length === 0
        ? session.snapshot.entryPath.replace(/^\/+/, '')
        : rawPath.replace(/^\/+/, '').replace(/^artifact\//, '');
    const requestedPath = requested || 'index.html';
    return {
      ok: false,
      error_code: 'ERR_NOT_FOUND',
      error: `Artifact path ${wrapEvaluatorText(
        `artifact://${session.snapshot.snapshotId}/${requestedPath}`,
        requestedPath,
      )} is not part of the frozen artifact snapshot.`,
    };
  }
  if (session.snapshot.files.length === 0) {
    return {
      ok: false,
      error_code: 'ERR_MISSING_ARTIFACT',
      error: 'Frozen artifact snapshot has no renderable files.',
    };
  }
  const bundlePrefix = resolvedEntry.bundleRoot ? `${resolvedEntry.bundleRoot}/` : '';
  const browserFiles = session.snapshot.files
    .filter((file) => (bundlePrefix ? file.path.startsWith(bundlePrefix) : true))
    .map((file) => {
      const rel = bundlePrefix ? file.path.slice(bundlePrefix.length) : file.path;
      const bytes = safeReadUnderRoot(
        session.snapshot.artifactDirAbs,
        file.path,
        MAX_SNAPSHOT_READ_BYTES,
      );
      return {
        path: rel,
        mime_type: guessMimeType(rel),
        bytes,
        sha256: file.sha256,
      };
    });
  let result;
  try {
    result = await manager.verifyArtifact({
      runId: session.runId,
      bundleId: session.snapshot.snapshotId,
      entry: resolvedEntry.browserEntry,
      files: browserFiles,
      presentation_surface: session.snapshot.entrySurface,
      abortSignal: session.ctx.abortSignal,
      ...(input.steps ? { steps: input.steps } : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
      ...(input.full_page !== undefined ? { full_page: input.full_page } : {}),
      ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      unavailable: true,
      unavailable_reason: 'browser_unavailable',
      error: error instanceof Error ? error.message : 'Browser verification failed.',
    };
  }
  if (result.unavailable_reason || !result.verifiable) {
    return {
      ok: false,
      unavailable: true,
      unavailable_reason: result.unavailable_reason ?? 'browser_unavailable',
      error: result.error ?? 'Managed browser is unavailable for artifact verification.',
    };
  }
  const callId = `wb_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const screenshotRecords: { path: string; bytes: number }[] = [];
  for (const [index, shot] of result.screenshots.entries()) {
    const rel = `screenshots/${callId}-${index + 1}.png`;
    const buffer = Buffer.from(shot.data);
    try {
      safeWriteEvidence(session.evidenceDirAbs, rel, buffer, 0o660);
    } catch {
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Evaluator evidence screenshot path is not safe to write.',
      };
    }
    screenshotRecords.push({
      path: rel,
      bytes: buffer.byteLength,
    });
  }
  const allStepResults = result.step_results ?? [];
  const failedSteps = allStepResults.filter((item) => !item.ok);
  const browserFailureFlags = [
    ...(result.console_errors.length > 0 ? ['console_errors'] : []),
    ...(result.page_errors.length > 0 ? ['page_errors'] : []),
    ...(result.failed_requests.length > 0 ? ['failed_requests'] : []),
    ...(result.layout?.horizontal_overflow ? ['horizontal_overflow'] : []),
  ];
  const browserOk = result.ok && browserFailureFlags.length === 0;
  // Failed assertion step details are already returned once in `step_results`; the browser
  // engine mirrors them into `findings` for its own callers, so drop only the exact diagnostic
  // strings of failed steps from the evaluator tool result to keep the uncached prompt tail
  // compact on failure/retry turns. Never pattern-match `step N: ` alone: an ordinary finding
  // that happens to start with that prefix must be preserved.
  const failedStepDiagnostics = new Set(
    allStepResults.filter((item) => !item.ok).map((item) => `step ${item.step}: ${item.detail}`),
  );
  const genericFindings = result.findings.filter(
    (finding) => !failedStepDiagnostics.has(String(finding)),
  );
  const browserSource = `browser://${session.snapshot.snapshotId}/${callId}`;
  const wrapBrowserText = (suffix: string, text: string, maxChars?: number): string =>
    wrapUntrustedArtifact(
      `${browserSource}/${suffix}`,
      text,
      maxChars !== undefined ? { maxContentChars: maxChars } : undefined,
    );
  // Clean successes omit empty diagnostic arrays, synthetic-origin URL/screenshot paths and
  // settled step lists to keep the uncached evaluator tool-result tail tiny across turns.
  // Failure results retain full diagnostics (URL, errors, failed requests, findings, steps).
  const payload: Record<string, unknown> = {
    ...(browserOk ? {} : { url: wrapBrowserText('url', result.url) }),
    title: wrapBrowserText('title', result.title),
    ...(result.console_errors.length > 0
      ? {
          console_errors: [...result.console_errors]
            .slice(0, 64)
            .map((line, index) => wrapBrowserText(`console/${index}`, line)),
        }
      : {}),
    ...(result.page_errors.length > 0
      ? {
          page_errors: [...result.page_errors]
            .slice(0, 64)
            .map((line, index) => wrapBrowserText(`page-error/${index}`, line)),
        }
      : {}),
    ...(result.failed_requests.length > 0
      ? {
          failed_requests: result.failed_requests.slice(0, 64).map((item, index) => ({
            url: wrapBrowserText(`request/${index}`, item.url),
            ...(item.status !== undefined ? { status: item.status } : {}),
          })),
        }
      : {}),
    ...(!browserOk && screenshotRecords.length > 0
      ? { screenshots: screenshotRecords.map((item) => ({ path: item.path })) }
      : {}),
    ...(genericFindings.length > 0
      ? {
          findings: [...genericFindings]
            .slice(0, 32)
            .map((finding, index) => wrapBrowserText(`finding/${index}`, String(finding))),
        }
      : {}),
    // Successful per-step entries are summarized as counts to keep the cached prompt tail
    // compact; failed steps keep their full diagnostic detail.
    ...(allStepResults.length > 0
      ? {
          steps_total: allStepResults.length,
          steps_passed: allStepResults.length - failedSteps.length,
          ...(failedSteps.length > 0
            ? {
                step_results: failedSteps.map((item, index) => ({
                  step: item.step,
                  action: item.action,
                  ok: item.ok,
                  detail: wrapBrowserText(`step/${index}/detail`, item.detail),
                })),
              }
            : {}),
        }
      : {}),
    // Clean successes already have the complete frozen preview in the evaluator context; do not
    // resend a page excerpt as a fresh uncached tool-result tail on every successful browser
    // turn. Failures keep a short bounded excerpt for diagnosis.
    ...(!browserOk && result.page_excerpt
      ? { page_excerpt: wrapBrowserText('page_excerpt', result.page_excerpt, 80) }
      : {}),
    ...(result.webgl_available === false ? { webgl_available: false } : {}),
    ...(result.layout
      ? {
          layout: {
            horizontal_overflow: result.layout.horizontal_overflow,
            overflow_x: result.layout.overflow_x,
            viewport_width: result.layout.viewport_width,
            scroll_width: result.layout.scroll_width,
          },
        }
      : {}),
  };
  const entry = session.addEvidence({
    kind: 'verify_browser',
    toolName: 'verify_browser',
    result: {
      ...payload,
      ok: browserOk,
      screenshot_bytes: screenshotRecords.map((item) => item.bytes),
    },
    ...(screenshotRecords[0]
      ? { storagePath: `${session.evidenceSubdir}/${screenshotRecords[0].path}` }
      : { storagePath: `${session.evidenceSubdir}/screenshots` }),
    availability: browserOk ? 'full' : 'partial',
    ok: browserOk,
    failureFlags: browserFailureFlags,
  });
  return { ok: browserOk, ...payload, evidence_ref: entry.evidence_ref };
}
