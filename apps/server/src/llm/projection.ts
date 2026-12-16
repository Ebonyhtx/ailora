import type { ModelMessage } from 'ai';

/**
 * ADR-0041 §8 — the single canonical text-projection boundary for model output.
 *
 * Provider adaptation (gateway) and structured-response consumers route model text through
 * this module for stream, generate, persist, and read paths. It handles:
 * - UTF-16 surrogate boundaries and relay-emitted U+FFFD replacement noise;
 * - provider control markup (DSML tool-call fragments, raw special tokens, stray summary
 *   wrappers, XML tool/result wrappers, and leaked reasoning blocks);
 * - canonical whitespace normalization.
 *
 * Display-only timestamp formatting lives in `interaction/reply-projection.ts`; business
 * layers must not maintain their own model-control-markup stripping.
 */

const REPLACEMENT_CHAR_RE = /\uFFFD+/g;
const LONE_HIGH_SURROGATE_END_RE = /[\uD800-\uDBFF]$/;

export interface ModelTextProjectionOptions {
  readonly allowReplacementChar?: boolean | undefined;
  /**
   * When true, embedded provider XML wrappers (`<summary>`, `<tool_call>`, `<function_call>`,
   * `<invoke>`, `<parameter>`) are removed everywhere rather than only at trailing positions.
   * Used for worker-facing summaries where wrapper tags are never user prose.
   */
  readonly stripXmlTags?: boolean | undefined;
}

/**
 * Canonical single-shot transport projection: repairs lone UTF-16 surrogates and strips
 * relay-emitted U+FFFD replacement characters unless the caller is explicitly discussing them.
 */
export function projectTransportText(text: string, allowReplacementChar = false): string {
  if (!text) return '';
  let clean = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  if (!allowReplacementChar && clean.includes('\uFFFD')) {
    clean = clean.replace(REPLACEMENT_CHAR_RE, '');
  }
  return clean;
}

/**
 * Stateful transport filter holding a trailing high surrogate across chunk boundaries while
 * stripping spurious relay-emitted U+FFFD glyphs cleanly.
 */
export class TransportTextProjector {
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

    return projectTransportText(combined, this.allowReplacementChar);
  }

  flush(): string {
    if (!this.pendingHighSurrogate) return '';
    const rem = projectTransportText(this.pendingHighSurrogate, this.allowReplacementChar);
    this.pendingHighSurrogate = '';
    return rem;
  }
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

const DSML_MARKER_RE = /<\/?(?:antml:)?DSML\b|<[|｜]{1,4}\s*DSML\b|(?:[|｜]{2}\s*DSML\b)/i;
const RAW_SPECIAL_TOKEN_RE = /<[|｜][^<>\n]{0,80}[|｜]>/g;
const TRAILING_SUMMARY_TAG_RE = /(?:<\/?summary\s*>\s*)+$/i;
const INTERNAL_XML_TAGS_RE =
  /<\/?\s*(?:summary|tool_calls?|function_calls?|invoke|parameter)\b[^>]*>/gi;

/**
 * Canonical whitespace normalization shared by stream/generate/store/read projection.
 */
export function normalizeProjectedWhitespace(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Incremental state machine used by both the streaming and single-shot model projectors.
 * The class handles tags, raw special tokens, DSML markers, summary wrappers, reasoning
 * wrappers, and whitespace without buffering the whole response.
 */
class ModelMarkupTagFilter {
  private tagBuf = '';
  private pendingHead = '';
  private suppressed = false;
  private inThink = false;

  constructor(private readonly stripXmlTags: boolean) {}

  private isControlTag(tag: string): boolean {
    return (
      /^<\s*\/?\s*(?:antml:)?DSML\b/i.test(tag) ||
      /^<[|｜]{1,4}\s*DSML\b/i.test(tag) ||
      /^<[|｜][^<>]*[|｜]>$/.test(tag)
    );
  }

  private isSummaryTag(tag: string): boolean {
    return /^<\s*\/?\s*summary\s*>$/i.test(tag);
  }

  private isXmlWrapperTag(tag: string): boolean {
    return /^<\s*\/?\s*(?:summary|tool_calls?|function_calls?|invoke|parameter)\b[^>]*>$/i.test(
      tag,
    );
  }

  private isThinkOpenTag(tag: string): boolean {
    return /^<\s*think\b[^>]*>$/i.test(tag);
  }

  private isThinkCloseTag(tag: string): boolean {
    return /^<\s*\/\s*think\s*>$/i.test(tag);
  }

  private isThinkClosePrefix(buf: string): boolean {
    if (!buf.startsWith('<')) return false;
    const match = /^<\s*(\/?)(\s*)([a-zA-Z]*)(\s*)$/.exec(buf);
    if (!match) return false;
    if (!match[1]) return true;
    return 'think'.startsWith(match[3]!.toLowerCase());
  }

  private consumeTag(tag: string): string {
    if (this.isThinkOpenTag(tag)) {
      this.inThink = true;
      this.pendingHead = '';
      return '';
    }
    if (this.isThinkCloseTag(tag)) {
      this.inThink = false;
      this.pendingHead = '';
      return '';
    }
    if (this.isControlTag(tag)) {
      if (/^<\s*\/?\s*(?:antml:)?DSML\b/i.test(tag) || /^<[|｜]{1,4}\s*DSML\b/i.test(tag)) {
        this.suppressed = true;
      }
      this.pendingHead = '';
      return '';
    }
    if (this.stripXmlTags && this.isXmlWrapperTag(tag)) {
      this.pendingHead = '';
      return '';
    }
    if (this.isSummaryTag(tag)) {
      this.pendingHead += tag;
      return '';
    }
    const flushed = this.pendingHead + tag;
    this.pendingHead = '';
    return flushed;
  }

  private consumeChar(ch: string): string {
    if (this.inThink) {
      if (this.tagBuf.length > 0) {
        this.tagBuf += ch;
        if (this.isThinkCloseTag(this.tagBuf)) {
          this.inThink = false;
          this.tagBuf = '';
          this.pendingHead = '';
          return '';
        }
        if (!this.isThinkClosePrefix(this.tagBuf)) {
          this.tagBuf = ch === '<' ? '<' : '';
        }
        return '';
      }
      if (ch === '<') {
        this.tagBuf = '<';
      }
      return '';
    }
    if (this.tagBuf.length > 0) {
      this.tagBuf += ch;
      if (ch === '>' || ch === '\n' || this.tagBuf.length >= 160) {
        const tag = this.tagBuf;
        this.tagBuf = '';
        return this.consumeTag(tag);
      }
      return '';
    }
    if (this.suppressed) return '';
    if (ch === '<') {
      this.tagBuf = '<';
      return '';
    }
    if (this.pendingHead) {
      if (/\s/.test(ch)) {
        this.pendingHead += ch;
        return '';
      }
      const flushed = this.pendingHead + ch;
      this.pendingHead = '';
      return flushed;
    }
    return ch;
  }

  push(chunk: string): string {
    let out = '';
    for (const ch of chunk) {
      if (this.suppressed) continue;
      out += this.consumeChar(ch);
    }
    return out;
  }

  flush(): string {
    if (this.suppressed) {
      this.tagBuf = '';
      this.pendingHead = '';
      return '';
    }
    let out = '';
    if (this.inThink) {
      this.tagBuf = '';
      this.inThink = false;
      this.pendingHead = '';
      return '';
    }
    if (this.tagBuf) {
      const tag = this.tagBuf;
      this.tagBuf = '';
      if (this.isThinkOpenTag(tag)) {
        this.pendingHead = '';
        return '';
      }
      if (this.isControlTag(tag)) {
        this.pendingHead = '';
        return '';
      }
      if (!(this.stripXmlTags && this.isXmlWrapperTag(tag))) {
        out += this.pendingHead + tag;
      }
      this.pendingHead = '';
    }
    // Remaining pendingHead is only trailing summary tags + whitespace.
    this.pendingHead = '';
    return out;
  }
}

const DSML_STREAM_RE = /<\/?(?:antml:)?DSML\b|<[|｜]{1,4}\s*DSML\b|(?:[|｜]{2}\s*DSML\b)/i;
const RAW_SPECIAL_STREAM_RE = /<[|｜][^<>\n]{0,80}[|｜]>/;
const RAW_SPECIAL_STREAM_RE_GLOBAL = /<[|｜][^<>\n]{0,80}[|｜]>/g;

function isPotentialControlPrefix(suffix: string): boolean {
  if (!suffix) return false;
  if (suffix[0] === '<') {
    if (suffix.length >= 2 && (suffix[1] === '|' || suffix[1] === '｜')) {
      const afterOpeningPipe = suffix.slice(2);
      return afterOpeningPipe.length <= 81 && !/[<>\n]/.test(afterOpeningPipe);
    }
    let rest = suffix.slice(1);
    if (rest.startsWith('/')) rest = rest.slice(1);
    const lower = rest.toLowerCase();
    if ('antml:dsml'.startsWith(lower) || 'dsml'.startsWith(lower)) return true;
    const pipeMatch = /^[|｜]{1,4}/.exec(rest);
    if (pipeMatch) {
      const afterPipes = rest.slice(pipeMatch[0].length);
      let index = 0;
      while (index < afterPipes.length && /\s/.test(afterPipes[index]!)) index += 1;
      const tail = afterPipes.slice(index).toLowerCase();
      return 'dsml'.startsWith(tail);
    }
    return false;
  }
  if (suffix[0] === '|' || suffix[0] === '｜') {
    if (!/^[|｜]{2}/.test(suffix)) return suffix.length === 1;
    const afterPipes = suffix.slice(2);
    let index = 0;
    while (index < afterPipes.length && /\s/.test(afterPipes[index]!)) index += 1;
    const tail = afterPipes.slice(index).toLowerCase();
    return 'dsml'.startsWith(tail);
  }
  return false;
}

/**
 * Streaming detector for unwrapped DSML markers and raw special tokens. A DSML marker
 * truncates everything from its start (including when wrapped inside malformed tags), while
 * `<|...|>` tokens are removed in place. Potential prefixes are held until disambiguated.
 */
class ControlMarkupGuard {
  private buffer = '';
  private suppressed = false;

  push(text: string): string {
    if (this.suppressed) return '';
    if (!text) return '';
    this.buffer += text;
    return this.drain(false);
  }

  flush(): string {
    if (this.suppressed) {
      this.buffer = '';
      return '';
    }
    const out = this.drain(true);
    const rest = this.buffer;
    this.buffer = '';
    return out + rest;
  }

  private drain(final: boolean): string {
    let out = '';
    while (this.buffer.length > 0) {
      const dsml = DSML_STREAM_RE.exec(this.buffer);
      let dsmlIndex = dsml?.index ?? -1;
      if (dsml && dsmlIndex >= 0) {
        const matchEnd = dsmlIndex + dsml[0].length;
        if (!final && matchEnd === this.buffer.length) {
          // Word-boundary at end-of-buffer might be invalidated by a following word char;
          // hold from this point via the potential-suffix path below.
          dsmlIndex = -1;
        }
      }
      if (dsmlIndex >= 0) {
        const prefix = this.buffer.slice(0, dsmlIndex).replace(RAW_SPECIAL_STREAM_RE_GLOBAL, '');
        this.buffer = '';
        this.suppressed = true;
        return out + prefix;
      }
      const raw = RAW_SPECIAL_STREAM_RE.exec(this.buffer);
      if (raw && raw.index !== undefined) {
        out += this.buffer.slice(0, raw.index);
        this.buffer = this.buffer.slice(raw.index + raw[0].length);
        continue;
      }
      let holdIndex = -1;
      for (let index = 0; index < this.buffer.length; index += 1) {
        const ch = this.buffer[index]!;
        if (ch !== '<' && ch !== '|' && ch !== '｜') continue;
        if (isPotentialControlPrefix(this.buffer.slice(index))) {
          holdIndex = index;
          break;
        }
      }
      if (holdIndex < 0) {
        out += this.buffer;
        this.buffer = '';
        return out;
      }
      if (holdIndex > 0) out += this.buffer.slice(0, holdIndex);
      this.buffer = this.buffer.slice(holdIndex);
      return out;
    }
    return out;
  }
}

/**
 * Streaming whitespace/trim normalizer shared with the display reply projector.
 * Keeps trailing whitespace pending until more content arrives and trims the final output.
 */
export class ProjectedTextNormalizer {
  private pendingWhitespace = '';
  private emitted = false;

  push(raw: string): string {
    if (!raw) return '';
    let combined = this.pendingWhitespace + raw;
    this.pendingWhitespace = '';
    const trailing = /\s+$/.exec(combined);
    if (trailing) {
      this.pendingWhitespace = trailing[0];
      combined = combined.slice(0, trailing.index);
    }
    if (!combined) return '';
    combined = normalizeProjectedWhitespace(combined);
    if (!this.emitted) {
      combined = combined.replace(/^\s+/, '');
      if (combined) this.emitted = true;
    }
    return combined;
  }

  flush(): string {
    this.pendingWhitespace = '';
    this.emitted = false;
    return '';
  }
}

const SUMMARY_TAG_ONLY_RE = /^<\s*\/?\s*summary\s*>$/i;
const XML_WRAPPER_TAG_RE =
  /^<\s*\/?\s*(?:summary|tool_calls?|function_calls?|invoke|parameter)\b[^>]*>$/i;

/**
 * Final trailing-markup cleanup applied after control/timestamp filters. It holds whitespace
 * and removable wrapper tags until the next real character so trailing `</summary>` wrappers
 * exposed by later pipeline stages (for example timestamp stripping) are dropped in one pass,
 * making `project(x)` idempotent and keeping stream/final output identical.
 */
export class TrailingMarkupCleanup {
  private held = '';
  private partial = '';

  constructor(private readonly stripXmlTags: boolean) {}

  private isRemovableTag(tag: string): boolean {
    return this.stripXmlTags ? XML_WRAPPER_TAG_RE.test(tag) : SUMMARY_TAG_ONLY_RE.test(tag);
  }

  private canBeRemovablePrefix(partial: string): boolean {
    if (!partial.startsWith('<')) return false;
    if (/[\r\n]/.test(partial) || partial.length >= 160) return false;
    const gt = partial.indexOf('>');
    if (gt >= 0) return gt === partial.length - 1 && this.isRemovableTag(partial);
    let rest = partial.slice(1);
    if (rest.startsWith('/')) rest = rest.slice(1);
    rest = rest.replace(/^\s+/, '');
    if (rest.length === 0) return true;
    const lower = rest.toLowerCase();
    const namePart = /^([a-z_]*)/.exec(lower)?.[1] ?? '';
    if (!namePart) return false;
    const names = this.stripXmlTags
      ? [
          'summary',
          'tool_call',
          'tool_calls',
          'function_call',
          'function_calls',
          'invoke',
          'parameter',
        ]
      : ['summary'];
    if (!names.some((name) => name.startsWith(namePart))) return false;
    const afterName = rest.slice(namePart.length);
    if (afterName.length > 0 && !/^[\s/>]/.test(afterName)) return false;
    return !afterName.includes('<');
  }

  push(text: string): string {
    if (!text) return '';
    let out = '';
    for (const ch of text) {
      if (this.partial.length > 0) {
        this.partial += ch;
        const complete = ch === '>' || ch === '\n' || this.partial.length >= 160;
        if (complete) {
          if (this.partial.endsWith('>') && this.isRemovableTag(this.partial)) {
            this.held += this.partial;
          } else {
            out += this.held + this.partial;
            this.held = '';
          }
          this.partial = '';
        } else if (!this.canBeRemovablePrefix(this.partial)) {
          out += this.held + this.partial;
          this.held = '';
          this.partial = '';
        }
        continue;
      }
      if (/\s/.test(ch)) {
        this.held += ch;
        continue;
      }
      if (ch === '<') {
        this.partial = '<';
        continue;
      }
      out += this.held + ch;
      this.held = '';
    }
    return out;
  }

  flush(): string {
    const out = this.partial ? this.held + this.partial : '';
    this.held = '';
    this.partial = '';
    return out;
  }
}

export class ModelTextProjector {
  private readonly transport: TransportTextProjector;
  private readonly tagFilter: ModelMarkupTagFilter;
  private readonly controlGuard = new ControlMarkupGuard();
  private readonly trailingMarkup: TrailingMarkupCleanup;
  private readonly normalizer = new ProjectedTextNormalizer();

  constructor(options: ModelTextProjectionOptions = {}) {
    this.transport = new TransportTextProjector(options.allowReplacementChar === true);
    this.tagFilter = new ModelMarkupTagFilter(options.stripXmlTags === true);
    this.trailingMarkup = new TrailingMarkupCleanup(options.stripXmlTags === true);
  }

  private projectGuarded(guarded: string): string {
    if (!guarded) return '';
    const trailing = this.trailingMarkup.push(guarded);
    if (!trailing) return '';
    return this.normalizer.push(trailing);
  }

  private projectMarked(marked: string): string {
    if (!marked) return '';
    return this.projectGuarded(this.controlGuard.push(marked));
  }

  push(chunk: string): string {
    if (!chunk) return '';
    const transported = this.transport.push(chunk);
    if (!transported) return '';
    return this.projectMarked(this.tagFilter.push(transported));
  }

  flush(): string {
    let out = '';
    const transportTail = this.transport.flush();
    if (transportTail) out += this.projectMarked(this.tagFilter.push(transportTail));
    out += this.projectMarked(this.tagFilter.flush());
    const controlTail = this.controlGuard.flush();
    if (controlTail) out += this.projectGuarded(controlTail);
    const trailingTail = this.trailingMarkup.flush();
    if (trailingTail) out += this.normalizer.push(trailingTail);
    this.normalizer.flush();
    return out;
  }
}

/**
 * Single-shot canonical projection for generated/gathered model text.
 */
export function projectModelText(text: string, options: ModelTextProjectionOptions = {}): string {
  if (!text) return '';
  const projector = new ModelTextProjector(options);
  return projector.push(text) + projector.flush();
}

export function createModelTextProjector(
  options: ModelTextProjectionOptions = {},
): ModelTextProjector {
  return new ModelTextProjector(options);
}

/**
 * Exposed for parity/edge-case tests with the historical single-shot regex helpers.
 * Production paths always use `projectModelText` / `createModelTextProjector`.
 */
export const projectionPatterns = {
  DSML_MARKER_RE,
  RAW_SPECIAL_TOKEN_RE,
  TRAILING_SUMMARY_TAG_RE,
  INTERNAL_XML_TAGS_RE,
} as const;
