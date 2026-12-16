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

function decodeEntityCodePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '\uFFFD';
  if (code >= 0xd800 && code <= 0xdfff) return '\uFFFD';
  return String.fromCodePoint(code);
}

function decodeHtmlEntitiesForSummary(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      decodeEntityCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => decodeEntityCodePoint(Number.parseInt(dec, 10)));
}

function stripHtmlForSummary(html: string): string {
  return decodeHtmlEntitiesForSummary(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(
        /<\/(?:p|div|section|article|li|h[1-6]|header|footer|main|aside|button|label|tr)>/gi,
        '\n',
      )
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function decodeJsStringLiteral(raw: string): string {
  return raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function extractScriptTextContent(scriptSource: string, maxChars = 2_400): string {
  const strings: string[] = [];
  const seen = new Set<string>();
  const pattern = /`([^`\\]*(?:\\.[^`\\]*)*)`|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(scriptSource)) !== null) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    if (!raw) continue;
    let decoded = decodeJsStringLiteral(raw).trim();
    if (!decoded) continue;
    const hasCjk = /\p{Script=Han}/u.test(decoded);
    const looksLikeCopy = decoded.length >= 18 && /[A-Za-z\u4e00-\u9fff]/u.test(decoded);
    if (!hasCjk && !looksLikeCopy) continue;
    // Drop obvious CSS/JS utility snippets so prose data dominates the evidence.
    if (
      /[{};]\s*[a-z-]+\s*:|querySelector|addEventListener|getElementById|function\s*\(/i.test(
        decoded,
      )
    ) {
      continue;
    }
    decoded = decoded.replace(/\s+/g, ' ').trim();
    if (!decoded || seen.has(decoded)) continue;
    seen.add(decoded);
    strings.push(decoded);
    if (strings.join('\n').length >= maxChars * 2) break;
  }
  if (strings.length === 0) return '';
  const joined = strings.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…[script text clipped]` : joined;
}

/**
 * Produces a complete, lossless-structure digest of an HTML deliverable for acceptance
 * judging. Raw HTML is dominated by head CSS/JS and must never be sliced from the top,
 * otherwise a judge misreads a valid document as truncated code.
 */
export function summarizeHtmlForAcceptance(html: string, maxVisibleChars = 3_000): string {
  const bytes = Buffer.byteLength(html, 'utf8');
  const sanitized = sanitizeBoardHtml(html);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
    .map((m) =>
      stripHtmlForSummary(m[2] ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean);
  const fallbackTitle = headings[0] ?? '';
  const title =
    stripHtmlForSummary(titleMatch?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim() ||
    fallbackTitle ||
    '(untitled)';
  const scripts = [...sanitized.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const scriptSource = scripts.map((m) => m[1] ?? '').join('\n');
  const scriptChars = scriptSource.length;
  const eventListeners = (scriptSource.match(/addEventListener\s*\(/g) ?? []).length;
  const domUpdates = (
    scriptSource.match(/\b(?:textContent|innerHTML|createElement|classList)\b/g) ?? []
  ).length;
  const buttons = (sanitized.match(/<button\b/gi) ?? []).length;
  const inputs = (sanitized.match(/<(?:input|select|textarea)\b/gi) ?? []).length;
  const links = (sanitized.match(/<a\b[^>]*\bhref\s*=/gi) ?? []).length;
  const mediaRules = (sanitized.match(/@media\b/gi) ?? []).length;
  const hasViewport = /<meta\b[^>]*name\s*=\s*["']viewport["']/i.test(html);
  const hasStorageBridge = /window\.ailoraBoard|ailoraBoard\./.test(sanitized);
  const externalUrls = [
    ...new Set(
      (sanitized.match(/https?:\/\/[^\s"'<>)]+/gi) ?? []).filter(
        (url) => !/^https?:\/\/www\.w3\.org\//i.test(url),
      ),
    ),
  ];
  const scriptText = extractScriptTextContent(scriptSource);
  const visible = stripHtmlForSummary(html);
  const totalVisible = visible.length;
  const clippedVisible =
    totalVisible > maxVisibleChars
      ? `${visible.slice(0, maxVisibleChars)}\n…[visible text clipped after ${maxVisibleChars} of ${totalVisible} characters; structure above is complete]`
      : visible;
  const lines = [
    `HTML app digest (${bytes} bytes; complete structural summary, not a truncated code fragment):`,
    `Title: ${title}`,
    ...(headings.length > 0
      ? [`Headings (${headings.length}): ${headings.slice(0, 24).join(' | ')}`]
      : []),
    [
      `Structure: ${buttons} button(s), ${inputs} form control(s), ${links} link(s);`,
      `${scripts.length} inline script block(s) (${scriptChars} chars total; ${eventListeners} event listener(s), ${domUpdates} DOM update(s));`,
      `responsive @media rules: ${mediaRules};`,
      `viewport meta: ${hasViewport ? 'yes' : 'no'};`,
      `persistence bridge: ${hasStorageBridge ? 'yes' : 'no'};`,
      `external URLs: ${externalUrls.length === 0 ? 'none' : externalUrls.slice(0, 6).join(', ')}`,
    ].join(' '),
    `Visible text (${totalVisible} characters total):`,
    clippedVisible,
    ...(scriptText
      ? [
          'Script-embedded text/content (extracted from inline JS data/rendering strings):',
          scriptText,
        ]
      : []),
  ];
  return lines.join('\n');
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
