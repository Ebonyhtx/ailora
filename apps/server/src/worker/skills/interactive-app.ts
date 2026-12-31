import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AppIconSpecSchema,
  MAX_BOARD_HTML_BYTES,
  containsCspBlockedEval,
  sanitizeBoardHtml,
  type BrowserSessionPort,
} from '@ailora/protocol';
import { validateExternalHtmlResources } from '../../config/board-static.js';
import { verifyStoredBundle } from '../../config/bundle-static.js';
import { isModuleScriptOpenTag, parseScriptSyntax } from '../../config/script-syntax.js';
import { resolveSafeDataPath, seedWorkspaceFromPriorRun } from '../../config/workspace-fs.js';
import { parseJsonPreservingOverflow, withImmediateTxIfNeeded } from '../../db/index.js';
import type { ModelGateway } from '../../llm/index.js';
import { projectModelText } from '../../llm/projection.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../adapter.js';
import { hasActiveSandboxJobsForRun, terminateActiveSandboxJobsForRun } from '../sandbox-jobs.js';
import { extractBoardHtmlFromConfig, findExistingBoardForTask } from '../worker-deliverables.js';

export { containsCspBlockedEval, sanitizeBoardHtml } from '@ailora/protocol';

export function extractCleanBoardHtml(rawText: string): string | null {
  let text = projectModelText(rawText).trim();
  if (!text) return null;

  const openFenceMatch = text.match(/```(?:html|htm)?[ \t]*\r?\n?/i);
  if (openFenceMatch && openFenceMatch.index !== undefined) {
    const afterOpen = text.slice(openFenceMatch.index + openFenceMatch[0].length);
    if (/<[a-z!]/i.test(afterOpen)) {
      text = afterOpen.trim();
    }
  }

  const closingHtmlMatch = text.match(/<\/html>/i);
  if (closingHtmlMatch && closingHtmlMatch.index !== undefined) {
    text = text.slice(0, closingHtmlMatch.index + closingHtmlMatch[0].length).trim();
  } else {
    const trailingFenceMatch = text.match(/\r?\n```[ \t]*(?:\r?\n[\s\S]*)?$/);
    if (trailingFenceMatch && trailingFenceMatch.index !== undefined) {
      text = text.slice(0, trailingFenceMatch.index).trim();
    }
    text = text.replace(/```[ \t]*$/i, '').trim();
  }

  const firstHtmlIdx = text.search(
    /<!doctype\b|<html\b|<head\b|<style\b|<article\b|<section\b|<main\b|<div\b|<form\b|<table\b|<h1\b/i,
  );
  if (firstHtmlIdx > 0) {
    text = text.slice(firstHtmlIdx).trim();
  }

  if (
    text.length < 32 ||
    !text.includes('<') ||
    !/<(?:!doctype|html|style|article|section|main|div|form|table|h1|svg|script)\b/i.test(text)
  ) {
    return null;
  }

  if (/<style\b[^>]*>(?![\s\S]*<\/style>)/i.test(text)) {
    return null;
  }
  if (/<script\b[^>]*>(?![\s\S]*<\/script>)/i.test(text)) {
    return null;
  }
  if (/^(?:<!doctype|<html\b|<head\b)/i.test(text) && !/(?:<\/body>|<\/html>)/i.test(text)) {
    return null;
  }
  if (
    !/<(?:div|main|section|article|form|button|input|table|canvas|svg|h1|h2|h3|p|ul|ol|span|label)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  const headStyles = [...text.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi)].map((m) => m[0]);
  const bodyMatch = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    const bodyInner = bodyMatch[1].trim();
    const bodyHasStyles = /<style\b/i.test(bodyInner);
    const missingStyles = bodyHasStyles
      ? ''
      : headStyles.filter((s) => !bodyInner.includes(s)).join('\n');
    return `${missingStyles ? `${missingStyles}\n` : ''}${bodyInner}`.trim();
  }

  return text;
}

export interface InteractiveAppVerification {
  readonly ok: boolean;
  readonly verifiable: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly smokeTestedInBrowser: boolean;
}

/**
 * Validates interactive HTML micro-app syntax and CSP compliance statically, then (when
 * requested) runs a DOM smoke check through the orchestrator-owned `BrowserSessionPort`
 * (managed browser sidecar over CDP). Core never launches Chromium itself.
 */
export async function verifyInteractiveAppHtml(
  html: string,
  options: {
    readonly runBrowserSmoke?: boolean | undefined;
    readonly browserPort?: BrowserSessionPort | undefined;
    readonly runId?: string | undefined;
  } = {},
): Promise<InteractiveAppVerification> {
  const errors: string[] = [];
  const warnings: string[] = [];

  const sanitized = sanitizeBoardHtml(html);
  if (sanitized.length < 24) {
    errors.push('HTML deliverable is unexpectedly empty.');
  }
  const rawBytes = Buffer.byteLength(html, 'utf8');
  const sanitizedBytes = Buffer.byteLength(sanitized, 'utf8');
  if (rawBytes > MAX_BOARD_HTML_BYTES || sanitizedBytes > MAX_BOARD_HTML_BYTES) {
    errors.push(
      `HTML deliverable exceeds the 1 MiB limit (${rawBytes} bytes raw, ${sanitizedBytes} bytes sanitized).`,
    );
  }
  if (containsCspBlockedEval(sanitized)) {
    errors.push('CSP violation: eval(), Function(), or string timers are forbidden.');
  }
  errors.push(...validateExternalHtmlResources(html));

  const scripts = [...sanitized.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, idx) => {
    const code = m[2]?.trim() ?? '';
    if (!code) return;
    const module = isModuleScriptOpenTag(`<script${m[1] ?? ''}>`);
    const diagnostics = parseScriptSyntax(code, { module });
    if (diagnostics.length > 0) {
      errors.push(
        `Script block #${idx + 1} syntax error: ${diagnostics[0]?.message ?? 'invalid JS'}`,
      );
    }
  });

  const interactiveControls = (sanitized.match(/<(?:button|input|select|textarea)\b/gi) ?? [])
    .length;
  if (interactiveControls === 0) {
    warnings.push('No interactive button/input elements detected in static HTML.');
  }

  if (errors.length > 0) {
    return { ok: false, verifiable: true, errors, warnings, smokeTestedInBrowser: false };
  }
  if (!options.runBrowserSmoke) {
    return { ok: true, verifiable: true, errors, warnings, smokeTestedInBrowser: false };
  }

  // Offline static verification is the deterministic floor: when the managed browser
  // sidecar/CDP is unavailable (e.g. a minimal local deployment), a CSP-safe, parseable
  // self-contained app must still be deliverable. The boolean `smokeTestedInBrowser:false`
  // tells callers that no real browser smoke ran, and the reason is kept in warnings for
  // footprints/audits — never as a user-facing dead end.
  const staticFallback = (reason: string): InteractiveAppVerification => {
    warnings.push(
      `Managed browser sidecar unavailable; passed offline static verification instead (${reason}).`,
    );
    return {
      ok: errors.length === 0,
      verifiable: true,
      errors,
      warnings,
      smokeTestedInBrowser: false,
    };
  };

  const bridge = options.browserPort;
  if (!bridge?.verifyHtml) {
    return staticFallback('no BrowserSessionManager attached');
  }

  let result;
  try {
    result = await bridge.verifyHtml({ runId: options.runId ?? 'verify', html: sanitized });
  } catch (err) {
    // BrowserSessionManager already returns `verifiable:false` for genuine sidecar unavailability.
    // A thrown verification error therefore means the smoke check broke after being attempted:
    // fail closed instead of pretending static verification passed.
    errors.push(
      `Browser verification failed: ${
        err instanceof Error && err.message ? err.message : 'browser verification failed'
      }`,
    );
    return { ok: false, verifiable: true, errors, warnings, smokeTestedInBrowser: true };
  }

  if (!result.verifiable) {
    return staticFallback(result.errors.join('; ') || 'browser verification did not run');
  }
  errors.push(...result.errors);
  warnings.push(...result.warnings);
  return {
    ok: errors.length === 0 && result.ok,
    verifiable: true,
    errors,
    warnings,
    smokeTestedInBrowser: result.smoke_tested_in_browser,
  };
}

/**
 * Verifies a stored app bundle: full manifest/blob integrity and JavaScript syntax first,
 * then optional managed-browser smoke verification through route interception (real ESM,
 * WASM and Workers). Honest static fallback applies only when the browser sidecar is
 * genuinely unavailable; a real browser failure never silently passes.
 */
export async function verifyInteractiveAppBundle(input: {
  readonly dataDir: string;
  readonly storagePath: string;
  readonly manifestJson: string;
  readonly runBrowserSmoke?: boolean | undefined;
  readonly browserPort?: BrowserPortWithBundle | undefined;
  readonly runId?: string | undefined;
}): Promise<InteractiveAppVerification> {
  const warnings: string[] = [];
  const verified = verifyStoredBundle(input.dataDir, input.storagePath, input.manifestJson, {
    checkSyntax: true,
  });
  if (!verified.ok) {
    return {
      ok: false,
      verifiable: true,
      errors: [...verified.errors],
      warnings,
      smokeTestedInBrowser: false,
    };
  }
  if (!input.runBrowserSmoke) {
    return {
      ok: true,
      verifiable: true,
      errors: [],
      warnings,
      smokeTestedInBrowser: false,
    };
  }
  const staticFallback = (reason: string): InteractiveAppVerification => {
    warnings.push(
      `Managed browser sidecar unavailable; passed offline static bundle verification instead (${reason}).`,
    );
    return {
      ok: true,
      verifiable: true,
      errors: [],
      warnings,
      smokeTestedInBrowser: false,
    };
  };
  const bridge = input.browserPort;
  if (!bridge?.verifyBundle) {
    return staticFallback('no BrowserSessionManager bundle verification attached');
  }
  let result;
  try {
    result = await bridge.verifyBundle({
      runId: input.runId ?? 'verify',
      bundleId: verified.bundleId,
      entry: verified.manifest.entry,
      files: verified.files.map((file) => ({
        path: file.path,
        mime_type: file.mime_type,
        bytes: file.bytes,
        sha256: file.sha256,
      })),
    });
  } catch (err) {
    return {
      ok: false,
      verifiable: true,
      errors: [
        `Browser verification failed: ${
          err instanceof Error && err.message ? err.message : 'bundle verification failed'
        }`,
      ],
      warnings,
      smokeTestedInBrowser: true,
    };
  }
  if (!result.verifiable) {
    return staticFallback(result.errors.join('; ') || 'browser verification did not run');
  }
  return {
    ok: result.ok && result.errors.length === 0,
    verifiable: true,
    errors: [...result.errors],
    warnings: [...warnings, ...result.warnings],
    smokeTestedInBrowser: result.smoke_tested_in_browser,
  };
}

type BrowserPortWithBundle = {
  verifyBundle?: BrowserSessionPort['verifyBundle'];
};

export interface GenerateBoardHtmlOutcome {
  readonly html: string;
  readonly usedFallback: boolean;
  readonly ok: boolean;
  readonly error?: string | undefined;
}

export async function generateBoardHtmlDetailed(params: {
  readonly gateway: ModelGateway;
  readonly title: string;
  readonly purpose: string;
  readonly existingHtml?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
}): Promise<GenerateBoardHtmlOutcome> {
  const { gateway, title, purpose, existingHtml, traceId, runId } = params;
  const gatewayReady = gateway.isTierReady('deep') || gateway.isTierReady('balanced');

  if (!gatewayReady) {
    if (existingHtml) {
      return {
        html: sanitizeBoardHtml(existingHtml),
        usedFallback: false,
        ok: false,
        error: 'No LLM model configured to update existing app.',
      };
    }
    return {
      html: '',
      usedFallback: false,
      ok: false,
      error: 'No LLM model configured to generate interactive app HTML.',
    };
  }

  const systemPrompt = [
    'Return ONLY self-contained HTML (<style> + markup + <script>) with zero markdown fences and zero prose outside the HTML.',
    'Keep CSS concise and total HTML well under output limits; never use external CDN URLs, eval(), new Function(), Function(...), string timers, or initial .focus().',
    'Choose an intentional domain-appropriate palette, typography, and responsive full-bleed 100dvh layout (reference optional --ailora-host-* vars only if the user explicitly asks to match Ailora host styling), preserve :focus-visible and >= 4.5:1 WCAG contrast, and use inline SVG with currentColor instead of emoji icons.',
    'Use button type="button" click and keydown handlers (no native <form> submit), initialize the opening view safely with zero page errors, keep scrollable content clear of fixed bottom toolbars (>= 96px bottom padding), and persist micro-card state via window.ailoraBoard.storage.get/set/remove or window.ailoraBoard.updateState (persists across reloads in both the live bridge and isolated verification browser; cite results with window.ailoraBoard.citeToChat when useful).',
    'Build genuinely interactive UI with clear empty/loaded states — never static placeholder mockups.',
  ].join(' ');

  const userPrompt = existingHtml
    ? `Update and improve the existing interactive micro-app "${title}".\nRequested changes: ${purpose}\n\nExisting HTML:\n${existingHtml.slice(0, 16_000)}`
    : `Create a clean, fully functional interactive HTML micro-app titled "${title}" for: ${purpose}`;

  // Retry once with a stricter output prompt while keeping the same user-authoritative
  // reasoning binding; never silently disable thinking on retry.
  for (const strictPrompt of [false, true]) {
    try {
      const gen = await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'orchestrator',
        layer: 'worker',
        usageScope: 'sidecar',
        traceId,
        ...(runId !== undefined ? { runId } : {}),
        system: systemPrompt,
        prompt: strictPrompt
          ? `${userPrompt}\n\nRespond IMMEDIATELY with valid self-contained HTML only (no eval, no Function constructor).`
          : userPrompt,
        maxOutputTokens: 16_384,
      });
      const extracted = extractCleanBoardHtml(gen.text);
      if (extracted && !containsCspBlockedEval(extracted)) {
        const verified = await verifyInteractiveAppHtml(extracted);
        if (verified.ok) {
          return {
            html: sanitizeBoardHtml(extracted),
            usedFallback: false,
            ok: true,
          };
        }
      }
    } catch {
      // Retry once with the stricter prompt before falling back
    }
  }

  if (existingHtml) {
    return {
      html: sanitizeBoardHtml(existingHtml),
      usedFallback: false,
      ok: false,
      error:
        'Generated update did not produce valid CSP-safe HTML (contains dynamic eval or incomplete script).',
    };
  }
  return {
    html: '',
    usedFallback: false,
    ok: false,
    error:
      'Generated app did not produce valid CSP-safe HTML (contains dynamic eval or incomplete script).',
  };
}

export function looksLikeInteractiveAppIntent(spec: WorkerTaskSpec): boolean {
  if (spec.metadata?.['task_kind'] === 'interactive_app') return true;
  if (spec.metadata?.['task_kind'] && spec.metadata['task_kind'] !== 'general') return false;
  if (typeof spec.metadata?.['board_id'] === 'string' && spec.metadata['board_id'].trim()) {
    return true;
  }
  if (spec.inputRefs.some((ref) => /^brd_[a-z0-9_-]{4,48}$/i.test(ref))) {
    return true;
  }
  return false;
}

/**
 * Hydrates an existing Interactive App / Board for secondary editing: seeds prior-run
 * dependency trees when safe and writes sanitized HTML into `apps/existing/index.html`
 * alongside existing board metadata (`existing_board_id`, `existing_app_icon`, `existing_html_path`).
 */
export async function hydrateExistingInteractiveAppWorkspace(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
): Promise<WorkerTaskSpec> {
  const existingBoard = findExistingBoardForTask(ctx.db, spec);
  if (!existingBoard) return spec;

  const hasAcceptanceFeedback = Boolean(
    ctx.db
      .prepare(
        "SELECT 1 AS present FROM run_context WHERE run_id = ? AND key = 'acceptance_feedback'",
      )
      .get(spec.runId),
  );
  const resumedConversation = (ctx.resumedCheckpoints?.length ?? 0) > 0 || hasAcceptanceFeedback;
  const ownRunResume = existingBoard.source_run_id === spec.runId && resumedConversation;
  let existingHtmlPath: string | undefined;

  if (!ownRunResume && existingBoard.source_run_id && existingBoard.source_run_id !== spec.runId) {
    try {
      const alreadySeeded = ctx.db
        .prepare("SELECT 1 AS present FROM run_context WHERE run_id = ? AND key = 'workspace_seed'")
        .get(spec.runId);
      const sourceStatusRow = ctx.db
        .prepare('SELECT status FROM runs WHERE id = ?')
        .get(existingBoard.source_run_id) as { status: string } | undefined;
      if (
        !alreadySeeded &&
        sourceStatusRow &&
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(sourceStatusRow.status)
      ) {
        let sourceHasActiveJobs = hasActiveSandboxJobsForRun(ctx.db, existingBoard.source_run_id);
        if (sourceHasActiveJobs && ctx.sandboxClient) {
          await terminateActiveSandboxJobsForRun({
            db: ctx.db,
            runId: existingBoard.source_run_id,
            sandboxClient: ctx.sandboxClient,
            signal: AbortSignal.timeout(5_000),
          });
          sourceHasActiveJobs = hasActiveSandboxJobsForRun(ctx.db, existingBoard.source_run_id);
        }
        const depSeed = seedWorkspaceFromPriorRun({
          dataDir: ctx.dataDir,
          sourceRunId: existingBoard.source_run_id,
          targetRunId: spec.runId,
          mode: 'dependencies_only',
          sourceHasActiveJobs,
        });
        if (depSeed.seeded) {
          withImmediateTxIfNeeded(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'workspace_seed', ?, ?)
                 ON CONFLICT(run_id, key) DO NOTHING`,
              )
              .run(
                spec.runId,
                JSON.stringify({
                  source_run_id: existingBoard.source_run_id,
                  ...depSeed,
                  seeded_at: new Date().toISOString(),
                }),
                new Date().toISOString(),
              );
          });
        }
      }
    } catch {
      // Best-effort dependency-tree reuse across app iterations.
    }
  }

  const existingHtml = ownRunResume
    ? undefined
    : extractBoardHtmlFromConfig(existingBoard.config_json);
  if (existingHtml) {
    const htmlAbs = resolveSafeDataPath(
      ctx.dataDir,
      `${spec.workspaceSubdir}/apps/existing/index.html`,
    ).absPath;
    mkdirSync(dirname(htmlAbs), { recursive: true });
    writeFileSync(htmlAbs, sanitizeBoardHtml(existingHtml), 'utf8');
    existingHtmlPath = 'apps/existing/index.html';
  }

  let existingAppIcon: string | undefined;
  const parsedCfg = parseJsonPreservingOverflow(existingBoard.config_json || '{}');
  if (
    parsedCfg.ok &&
    parsedCfg.value &&
    typeof parsedCfg.value === 'object' &&
    !Array.isArray(parsedCfg.value)
  ) {
    const parsedIcon = AppIconSpecSchema.safeParse(
      (parsedCfg.value as Record<string, unknown>)['app_icon'],
    );
    if (parsedIcon.success) existingAppIcon = JSON.stringify(parsedIcon.data);
  }

  return {
    ...spec,
    metadata: {
      ...(spec.metadata ?? {}),
      existing_board_id: existingBoard.id,
      existing_board_title: existingBoard.title,
      ...(existingAppIcon ? { existing_app_icon: existingAppIcon } : {}),
      ...(existingHtmlPath ? { existing_html_path: existingHtmlPath } : {}),
    },
  };
}
