/**
 * Deterministic hygiene for model replies.
 *
 * Prompt history no longer carries timestamps, but small models can still imitate
 * bracketed date/time markers from earlier context. Strip them from streamed and
 * persisted replies without touching ordinary dates the user explicitly asked for.
 * Model/provider control markup (DSML tool-call fragments, stray summary tags) is
 * stripped too so malformed relays never leak into user-facing bubbles.
 */
import { stripModelControlMarkup } from '../llm/text-hygiene.js';

const LEADING_TIMESTAMP = /^(\s*)\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\]\s*/;
const INLINE_TIMESTAMP = /\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\]\s*/g;
const STREAM_TIMESTAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\]\s*/;
const STREAM_INLINE_TIMESTAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\]/;

export function stripReplyTimestamps(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let current = line;
      let match = LEADING_TIMESTAMP.exec(current);
      while (match) {
        current = `${match[1] ?? ''}${current.slice(match[0].length)}`;
        match = LEADING_TIMESTAMP.exec(current);
      }
      return current;
    })
    .join('\n')
    .replace(INLINE_TIMESTAMP, '');
}

/**
 * Full non-streaming reply sanitiser: strips leaked provider control markup and time
 * prefixes. Use for any persisted assistant text before it enters messages history.
 */
export function sanitizeReplyText(text: string): string {
  return stripReplyTimestamps(stripModelControlMarkup(text));
}

/**
 * Mirrors the final `stripModelControlMarkup` whitespace normalization so incremental
 * stream output and the persisted/sanitized reply stay byte-identical.
 */
export function normalizeReplyWhitespace(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Streaming guard for provider control markup: buffers potential `<...>` tags so raw
 * DSML fragments are detected even when split across chunks. Once a DSML marker appears,
 * all remaining stream output is suppressed (it is tool-call control data). A trailing
 * `<summary>` tag is held until we know whether a DSML fragment follows.
 */
class ModelMarkupStreamFilter {
  private tagBuf = '';
  private pendingSummary = '';
  private pendingWhitespace = '';
  private suppressed = false;

  private isControlTag(tag: string): boolean {
    return (
      /^<\s*\/?\s*(?:antml:)?DSML\b/i.test(tag) ||
      /^<[|｜]{1,4}\s*DSML\b/i.test(tag) ||
      /^<[|｜][^<>]*[|｜]>$/.test(tag)
    );
  }

  private emitPending(out: string): string {
    const emitted = out + this.pendingSummary + this.pendingWhitespace;
    this.pendingSummary = '';
    this.pendingWhitespace = '';
    return emitted;
  }

  push(chunk: string): string {
    let out = '';
    for (const ch of chunk) {
      if (this.suppressed) continue;
      if (this.tagBuf.length > 0) {
        this.tagBuf += ch;
        if (ch === '>' || ch === '\n' || this.tagBuf.length >= 160) {
          out += this.resolveTag(this.tagBuf);
          this.tagBuf = '';
        }
        continue;
      }
      if (ch === '<') {
        this.tagBuf = '<';
        continue;
      }
      if (this.pendingSummary) {
        if (/\s/.test(ch)) {
          this.pendingWhitespace += ch;
          continue;
        }
        out = this.emitPending(out);
      }
      out += ch;
    }
    return out;
  }

  private resolveTag(tag: string): string {
    if (this.isControlTag(tag)) {
      if (/^<\s*\/?\s*(?:antml:)?DSML\b/i.test(tag) || /^<[|｜]{1,4}\s*DSML\b/i.test(tag)) {
        this.suppressed = true;
      }
      this.pendingSummary = '';
      this.pendingWhitespace = '';
      return '';
    }
    if (/^<\/?\s*summary\b[^>]*>$/i.test(tag)) {
      this.pendingSummary += tag;
      return '';
    }
    return this.emitPending('') + tag;
  }

  flush(): string {
    if (this.suppressed) {
      this.tagBuf = '';
      this.pendingSummary = '';
      this.pendingWhitespace = '';
      return '';
    }
    let out = '';
    if (this.tagBuf) {
      const tag = this.tagBuf;
      this.tagBuf = '';
      if (this.isControlTag(tag)) {
        this.pendingSummary = '';
        this.pendingWhitespace = '';
        return '';
      }
      out = this.emitPending(out) + tag;
    }
    if (this.pendingSummary) {
      // Any trailing summary tag/whitespace at end-of-stream is stripped to match the
      // final `stripModelControlMarkup` trailing-summary rule.
      this.pendingSummary = '';
      this.pendingWhitespace = '';
    }
    return out;
  }
}

/**
 * Streaming variant of `stripReplyTimestamps`: buffers only a line-start `[` candidate
 * long enough to decide whether it is a timestamp, so normal deltas stream immediately.
 */
export class ReplyStreamSanitizer {
  private mode: 'line-start' | 'potential' | 'potential-inline' | 'after-timestamp' | 'normal' =
    'line-start';
  private afterTimestampKind: 'line' | 'inline' = 'line';
  private inlineConsumedNewline = false;
  private pending = '';
  private readonly markFilter = new ModelMarkupStreamFilter();

  push(chunk: string): string {
    const filtered = this.markFilter.push(chunk);
    if (!filtered) return '';
    let out = '';
    for (const ch of filtered) {
      if (this.mode === 'normal') {
        if (ch === '[') {
          this.pending = ch;
          this.mode = 'potential-inline';
          continue;
        }
        out += ch;
        if (ch === '\n') this.mode = 'line-start';
        continue;
      }

      if (this.mode === 'after-timestamp') {
        if (this.afterTimestampKind === 'inline') {
          if (/\s/.test(ch)) {
            if (ch === '\n') this.inlineConsumedNewline = true;
            continue;
          }
          if (this.inlineConsumedNewline && ch === '[') {
            // Next non-whitespace begins an original line that still went through the
            // line-leading timestamp pass in the non-streaming pipeline.
            this.inlineConsumedNewline = false;
            this.pending = ch;
            this.mode = 'potential';
            continue;
          }
          this.inlineConsumedNewline = false;
          out += ch;
          this.mode = 'normal';
          continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') continue;
        if (ch === '\n') {
          out += '\n';
          this.mode = 'line-start';
          continue;
        }
        if (ch === '[') {
          this.pending = ch;
          this.mode = 'potential';
          continue;
        }
        out += ch;
        this.mode = 'normal';
        continue;
      }

      if (this.mode === 'potential-inline') {
        this.pending += ch;
        if (ch === ']' || ch === '\n' || this.pending.length >= 28) {
          const cleaned = this.pending.replace(STREAM_INLINE_TIMESTAMP_PREFIX, '');
          if (cleaned !== this.pending) {
            this.pending = '';
            this.afterTimestampKind = 'inline';
            this.inlineConsumedNewline = false;
            this.mode = 'after-timestamp';
          } else {
            out += this.pending;
            this.pending = '';
            this.mode = ch === '\n' ? 'line-start' : 'normal';
          }
        }
        continue;
      }

      if (this.mode === 'line-start') {
        if (ch === '\n') {
          // Mirror final `[ \t]+\n` normalization: drop trailing spaces/tabs before a newline,
          // while preserving CRLF whitespace content like the non-streaming regex does.
          out += this.pending.replace(/[ \t]+$/, '') + '\n';
          this.pending = '';
          continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          this.pending += ch;
          continue;
        }
        if (ch === '[') {
          this.pending += ch;
          this.mode = 'potential';
          continue;
        }
        out += this.pending + ch;
        this.pending = '';
        this.mode = 'normal';
        continue;
      }

      // potential line-start timestamp
      this.pending += ch;
      if (ch === '\n') {
        out += this.pending;
        this.pending = '';
        this.mode = 'line-start';
        continue;
      }
      if (ch === ']' || this.pending.length >= 80) {
        const trimmed = this.pending.trimStart();
        const leadingWhitespace = this.pending.slice(0, this.pending.length - trimmed.length);
        if (STREAM_TIMESTAMP_PREFIX.test(trimmed)) {
          // LEADING_TIMESTAMP preserves leading indentation while removing the marker.
          out += leadingWhitespace;
          this.pending = '';
          this.afterTimestampKind = 'line';
          this.mode = 'after-timestamp';
        } else {
          out += this.pending;
          this.pending = '';
          this.mode = 'normal';
        }
      }
    }
    return out;
  }

  flush(): string {
    const rest = this.pending + this.markFilter.flush();
    this.pending = '';
    this.mode = 'line-start';
    this.afterTimestampKind = 'line';
    this.inlineConsumedNewline = false;
    return stripReplyTimestamps(rest);
  }
}

export function createReplyStreamSanitizer(): ReplyStreamSanitizer {
  return new ReplyStreamSanitizer();
}
