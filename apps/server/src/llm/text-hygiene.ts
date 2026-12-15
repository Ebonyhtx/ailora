import type { ModelMessage } from 'ai';

const REPLACEMENT_CHAR_RE = /\uFFFD+/g;
const LONE_HIGH_SURROGATE_END_RE = /[\uD800-\uDBFF]$/;

/**
 * Strips spurious Unicode replacement characters introduced by upstream relay chunk decoding
 * and repairs any unmatched UTF-16 surrogates cleanly using `toWellFormed()`.
 */
export function sanitizeModelText(text: string, allowReplacementChar = false): string {
  if (!text) return '';
  let clean = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  if (!allowReplacementChar && clean.includes('\uFFFD')) {
    clean = clean.replace(REPLACEMENT_CHAR_RE, '');
  }
  return clean;
}

const DSML_MARKER_RE = /<\/?(?:antml:)?DSML\b|<[|｜]{1,4}\s*DSML\b|(?:[|｜]{2}\s*DSML\b)/i;
const RAW_SPECIAL_TOKEN_RE = /<[|｜][^<>\n]{0,80}[|｜]>/g;
const TRAILING_SUMMARY_TAG_RE = /(?:<\/?summary\s*>\s*)+$/i;
const INTERNAL_XML_TAGS_RE =
  /<\/?\s*(?:summary|tool_calls?|function_calls?|invoke|parameter)\b[^>]*>/gi;

/**
 * Strips model/provider control markup (`<｜｜DSML｜｜...`, raw special tokens, and stray
 * XML tool/result wrappers) that OpenAI-compatible relays sometimes leak into plain text.
 * DeepSeek-style models occasionally append a malformed DSML tool-call fragment to a
 * `finish.summary` or final reply; everything from the DSML marker onward is tool-call
 * control data, never user-facing prose. `stripXmlTags` removes any embedded XML wrapper
 * tags unconditionally for short prose summaries; otherwise only trailing `<summary>` tags
 * are removed so normal HTML code answers keep their tags.
 */
export function stripModelControlMarkup(
  text: string,
  options: { readonly stripXmlTags?: boolean } = {},
): string {
  if (!text) return '';
  let out = text;
  const marker = DSML_MARKER_RE.exec(out);
  if (marker && marker.index !== undefined) {
    out = out.slice(0, marker.index);
  }
  out = out.replace(RAW_SPECIAL_TOKEN_RE, '');
  if (options.stripXmlTags) {
    out = out.replace(INTERNAL_XML_TAGS_RE, '');
  } else {
    out = out.replace(TRAILING_SUMMARY_TAG_RE, '');
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Checks whether caller messages explicitly mention U+FFFD so literal discussions are preserved.
 */
export function requestMentionsReplacementChar(
  messages?: readonly ModelMessage[],
  prompt?: string,
): boolean {
  if (prompt && prompt.includes('\uFFFD')) return true;
  if (!messages) return false;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      if (m.content.includes('\uFFFD')) return true;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'text' && part.text.includes('\uFFFD')) return true;
      }
    }
  }
  return false;
}

/**
 * Truncates UTF-8 buffers strictly on valid leading-byte codepoint boundaries so multi-byte CJK or
 * emoji sequences never turn into trailing U+FFFD replacement bytes.
 */
export function safeSliceUtf8Bytes(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  let backed = 0;
  // Back off over any UTF-8 continuation bytes (`10xxxxxx`), plus 1 byte if landing mid-sequence.
  while (end > 0 && backed < 3 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
    backed += 1;
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return sliced.replace(/\uFFFD+$/g, '');
}

/**
 * Safely slices UTF-16 strings without splitting a surrogate pair across the boundary.
 */
export function safeSliceCodePoints(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || !text) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Stateful streaming helper holding a trailing high surrogate across chunk boundaries while stripping
 * spurious relay-emitted U+FFFD glyphs cleanly.
 */
export class StreamUtf16Buffer {
  private pendingHighSurrogate = '';

  constructor(private readonly allowReplacementChar = false) {}

  push(chunk: string): string {
    if (!chunk) return '';
    let combined = this.pendingHighSurrogate ? `${this.pendingHighSurrogate}${chunk}` : chunk;
    this.pendingHighSurrogate = '';

    if (LONE_HIGH_SURROGATE_END_RE.test(combined)) {
      this.pendingHighSurrogate = combined.slice(-1);
      combined = combined.slice(0, -1);
    }

    return sanitizeModelText(combined, this.allowReplacementChar);
  }

  flush(): string {
    if (!this.pendingHighSurrogate) return '';
    const rem = sanitizeModelText(this.pendingHighSurrogate, this.allowReplacementChar);
    this.pendingHighSurrogate = '';
    return rem;
  }
}
