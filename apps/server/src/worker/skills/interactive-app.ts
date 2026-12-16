import { Script } from 'node:vm';
import { MAX_BOARD_HTML_BYTES, type BrowserToolBridge } from '@ailora/protocol';
import type { ModelGateway } from '../../llm/index.js';

/**
 * Strips potentially unsafe external script references or nested frames before rendering
 * inside null-origin `<iframe sandbox="allow-scripts">`.
 */
export function sanitizeBoardHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .trim();
}

export function containsCspBlockedEval(html: string): boolean {
  return (
    /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/.test(html) ||
    /\bset(?:Timeout|Interval)\s*\(\s*['"`]/.test(html)
  );
}

export function extractCleanBoardHtml(rawText: string): string | null {
  let text = rawText.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();

  if (/^<think\b/i.test(text)) {
    const htmlStart = text.search(
      /<!doctype\b|<html\b|<style\b|<article\b|<section\b|<div\b|<main\b/i,
    );
    if (htmlStart > 0) {
      text = text.slice(htmlStart).trim();
    } else {
      return null;
    }
  }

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
 * requested) runs a DOM smoke check through the orchestrator-owned `BrowserToolBridge`
 * (managed browser sidecar over CDP). Core never launches Chromium itself.
 */
export async function verifyInteractiveAppHtml(
  html: string,
  options: {
    readonly runBrowserSmoke?: boolean | undefined;
    readonly browserBridge?: BrowserToolBridge | undefined;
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

  const scripts = [...sanitized.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, idx) => {
    const code = m[1]?.trim() ?? '';
    if (!code) return;
    try {
      // Parse JS syntax safely without executing code
      new Script(code);
    } catch (err) {
      errors.push(
        `Script block #${idx + 1} syntax error: ${err instanceof Error ? err.message : 'invalid JS'}`,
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

  const bridge = options.browserBridge;
  if (!bridge?.verifyHtml) {
    return staticFallback('no BrowserBroker attached');
  }

  let result;
  try {
    result = await bridge.verifyHtml({ runId: options.runId ?? 'verify', html: sanitized });
  } catch (err) {
    // BrowserBroker already returns `verifiable:false` for genuine sidecar unavailability.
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
    'Keep CSS clean and concise (under 40 compact CSS rules, total HTML under 220 lines) so full HTML markup and complete <script> always fit well inside output limits.',
    'Never include external CDN links, external scripts, or external URLs, and NEVER call .focus() on initial page load (sandboxed iframes block unactivated autofocus).',
    'CRITICAL CSP RULE: Sandboxed micro-apps forbid eval(), new Function(), Function(...), and string setTimeout/setInterval. ALWAYS write pure JavaScript parsers and functions directly — NEVER use eval or Function constructors.',
    'Design with calm warm paper aesthetics using injected CSS vars --surface-canvas, --surface-paper, --surface-elevated, --text-primary, --text-secondary, --text-muted, --accent-seal, --accent-indigo, --border-subtle; never hard-code a white/black palette. Keep focus-visible styles and text contrast >= 4.5:1, use inline SVG with currentColor instead of emoji UI icons, and avoid inline base64 media.',
    'Persist interactive data automatically using window.ailoraBoard.storage.get(key, fallback) / .set(key, val) / .remove(key) (or window.ailoraBoard.updateState(obj) / standard localStorage, which is transparently bridged to persistent server storage), and allow citing results into dialogue via window.ailoraBoard.citeToChat(text).',
    'Do NOT rely on native <form> submission (sandboxed iframes omit allow-forms); wire button type="button" click handlers and Enter keydown listeners directly.',
    'For calculators/evaluators, typing a fresh digit immediately after = starts a new entry cleanly rather than concatenating onto the previous result.',
    'When building fixed bottom toolbars or slide decks, give content containers overflow-y: auto and sufficient bottom padding (at least 96px) so cards never clip behind bottom controls.',
    'Build complete, genuinely usable interactive UI (real buttons, add/toggle/delete actions, keyboard & mouse responsiveness, visible empty/loaded states, clear hierarchy) — never static placeholder mockups.',
  ].join(' ');

  const userPrompt = existingHtml
    ? `Update and improve the existing interactive micro-app "${title}".\nRequested changes: ${purpose}\n\nExisting HTML:\n${existingHtml.slice(0, 16_000)}`
    : `Create a clean, fully functional, warm tactile interactive HTML micro-app titled "${title}" for: ${purpose}`;

  for (const disableReasoning of [false, true]) {
    try {
      const gen = await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'orchestrator',
        traceId,
        ...(runId !== undefined ? { runId } : {}),
        ...(disableReasoning ? { disableReasoning: true } : {}),
        system: systemPrompt,
        prompt: disableReasoning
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
      // Retry once without reasoning before falling back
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
