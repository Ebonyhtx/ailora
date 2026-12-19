import { MAX_BOARD_HTML_BYTES, containsCspBlockedEval, sanitizeBoardHtml } from '@ailora/protocol';
import { isModuleScriptOpenTag, parseScriptSyntax } from './script-syntax.js';

export interface MicroCardStaticValidation {
  readonly cleanedHtml: string;
  readonly errors: readonly string[];
}

const EMBEDDED_TAGS = new Set(['iframe', 'object', 'embed']);
const MEDIA_RESOURCE_TAGS = new Set([
  'img',
  'source',
  'video',
  'audio',
  'track',
  'input',
  'image',
  'use',
]);
const URL_ATTRIBUTES = ['src', 'href', 'poster', 'data', 'background'] as const;
const SRCSET_ATTRIBUTES = ['srcset', 'imagesrcset'] as const;

interface ParsedHtmlTag {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
}

function isExternalUrlValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:data:|blob:|#)/i.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return true;
  return /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

function srcsetHasExternalValue(value: string): boolean {
  for (const candidate of value.split(',')) {
    const url = candidate.trim().split(/\s+/)[0] ?? '';
    if (isExternalUrlValue(url)) return true;
  }
  return false;
}

/**
 * Scans opening tags without a DOM parser so untrusted HTML cannot smuggle external resources
 * through unquoted/whitespace-padded attributes, CSS `url()`/`@import`, `srcset`, `<base>`, or
 * `<meta http-equiv="refresh">` (ADR-0069). Script/style raw text is skipped here; CSS is
 * scanned separately and inline script syntax is validated by the dedicated parser.
 */
function scanHtmlOpeningTags(html: string): ParsedHtmlTag[] {
  const tags: ParsedHtmlTag[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?' || html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 1);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    let j = lt + 1;
    const nameStart = j;
    while (j < html.length && /[a-zA-Z0-9:_-]/.test(html[j] ?? '')) j += 1;
    if (j === nameStart) {
      i = lt + 1;
      continue;
    }
    const name = html.slice(nameStart, j).toLowerCase();
    const attrs: Record<string, string> = {};
    while (j < html.length) {
      while (j < html.length && /\s/.test(html[j] ?? '')) j += 1;
      if (j >= html.length) break;
      if (html[j] === '>') {
        j += 1;
        break;
      }
      if (html[j] === '/' && html[j + 1] === '>') {
        j += 2;
        break;
      }
      const attrStart = j;
      while (j < html.length && !/[\s=/>]/.test(html[j] ?? '')) j += 1;
      if (j === attrStart) {
        j += 1;
        continue;
      }
      const attrName = html.slice(attrStart, j).toLowerCase();
      while (j < html.length && /\s/.test(html[j] ?? '')) j += 1;
      let value = '';
      if (html[j] === '=') {
        j += 1;
        while (j < html.length && /\s/.test(html[j] ?? '')) j += 1;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          j += 1;
          const valueStart = j;
          const close = html.indexOf(quote, j);
          if (close < 0) {
            value = html.slice(valueStart);
            j = html.length;
          } else {
            value = html.slice(valueStart, close);
            j = close + 1;
          }
        } else {
          const valueStart = j;
          while (j < html.length && !/[\s>]/.test(html[j] ?? '')) j += 1;
          value = html.slice(valueStart, j);
        }
      }
      if (!(attrName in attrs)) attrs[attrName] = value;
    }
    tags.push({ name, attrs });
    if (name === 'script' || name === 'style') {
      const lowerRest = html.slice(j).toLowerCase();
      const close = lowerRest.indexOf(`</${name}`);
      if (close < 0) {
        i = html.length;
      } else {
        const end = html.indexOf('>', j + close);
        i = end < 0 ? html.length : end + 1;
      }
    } else {
      i = j;
    }
  }
  return tags;
}

function scanCssErrors(css: string, errors: Set<string>): void {
  for (const match of css.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (value && !/^(?:data:|blob:|#)/i.test(value)) {
      errors.add('External CSS URL is not self-contained');
    }
  }
  if (/@import\b/i.test(css)) {
    errors.add('External CSS @import is not self-contained');
  }
}

/**
 * Detects non-self-contained external resource tags/attributes/CSS references shared by
 * `promote-board`, interactive-app verification, and the read-only acceptance catalog.
 */
export function validateExternalHtmlResources(html: string): string[] {
  const errors = new Set<string>();
  for (const tag of scanHtmlOpeningTags(html)) {
    if (tag.name === 'script' && tag.attrs['src'] !== undefined) {
      errors.add('External or referenced <script src> is not self-contained');
    }
    if (EMBEDDED_TAGS.has(tag.name)) {
      errors.add('Embedded frames/objects are not allowed');
    }
    if (tag.name === 'base') {
      errors.add('<base> is not allowed in self-contained HTML');
    }
    if (tag.name === 'meta' && (tag.attrs['http-equiv'] ?? '').trim().toLowerCase() === 'refresh') {
      errors.add('Meta refresh navigation is not allowed');
    }
    if (tag.name === 'link') {
      if (isExternalUrlValue(tag.attrs['href'] ?? '')) {
        errors.add('External <link> resource is not self-contained');
      }
      for (const attr of SRCSET_ATTRIBUTES) {
        if (srcsetHasExternalValue(tag.attrs[attr] ?? '')) {
          errors.add('External srcset resource is not self-contained');
        }
      }
    }
    if (MEDIA_RESOURCE_TAGS.has(tag.name)) {
      for (const attr of URL_ATTRIBUTES) {
        if (isExternalUrlValue(tag.attrs[attr] ?? '')) {
          errors.add('External media resource is not self-contained');
        }
      }
      for (const attr of SRCSET_ATTRIBUTES) {
        if (srcsetHasExternalValue(tag.attrs[attr] ?? '')) {
          errors.add('External srcset resource is not self-contained');
        }
      }
    }
    const styleAttr = tag.attrs['style'];
    if (styleAttr !== undefined) scanCssErrors(styleAttr, errors);
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    scanCssErrors(match[1] ?? '', errors);
  }
  return [...errors];
}

/**
 * Shared static floor for promoting arbitrary HTML into a pinned micro-card board (ADR-0069).
 * Unlike `sanitizeBoardHtml` alone, this rejects invalid input instead of silently stripping it:
 * oversized content, external script/frame/media/CSS references, CSP-blocked dynamic evaluation,
 * and classic/module script syntax errors all produce explicit errors.
 */
export function validateMicroCardHtml(rawHtml: string): MicroCardStaticValidation {
  const errors: string[] = [...validateExternalHtmlResources(rawHtml)];
  const rawBytes = Buffer.byteLength(rawHtml, 'utf8');
  if (rawBytes > MAX_BOARD_HTML_BYTES) {
    errors.push(`HTML content exceeds the ${MAX_BOARD_HTML_BYTES}-byte limit`);
  }
  if (!rawHtml.trim()) {
    errors.push('HTML content is empty');
  }

  const cleanedHtml = sanitizeBoardHtml(rawHtml);
  if (Buffer.byteLength(cleanedHtml, 'utf8') > MAX_BOARD_HTML_BYTES) {
    errors.push(`Sanitized HTML exceeds the ${MAX_BOARD_HTML_BYTES}-byte limit`);
  }
  if (containsCspBlockedEval(cleanedHtml)) {
    errors.push('CSP violation: eval(), Function(), or string timers are forbidden');
  }

  const scripts = [...cleanedHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((match, index) => {
    const code = match[2]?.trim() ?? '';
    if (!code) return;
    const module = isModuleScriptOpenTag(`<script${match[1] ?? ''}>`);
    const diagnostics = parseScriptSyntax(code, { module });
    if (diagnostics.length > 0) {
      errors.push(
        `Script block #${index + 1} syntax error: ${diagnostics[0]?.message ?? 'invalid JavaScript'}`,
      );
    }
  });

  return { cleanedHtml: cleanedHtml.trim(), errors };
}
