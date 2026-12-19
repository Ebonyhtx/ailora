/**
 * Single-source presentation constants for interactive micro-cards (ADR-0069). Boards always
 * render as a null-origin `<iframe sandbox="allow-scripts">`; `MICRO_CARD_CSP` is consumed by
 * both the web board bridge and the server browser smoke page so the rendering policy cannot
 * drift between preview and verification. Small inline `data:`/`blob:` images are allowed;
 * external resources, frames, and dynamic evaluation remain blocked.
 */
export const MICRO_CARD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;";

export const MICRO_CARD_SANDBOX = 'allow-scripts';

/**
 * Shared board HTML sanitization contract used by both the worker publisher and the
 * read-only deterministic acceptance catalog. Boards always render inside a null-origin
 * `<iframe sandbox="allow-scripts">`, so external script references and nested frames are
 * stripped before rendering and CSP-forbidden dynamic evaluation is detected statically.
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
