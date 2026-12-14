/**
 * Deterministic hygiene for model replies.
 *
 * Prompt history no longer carries timestamps, but small models can still imitate
 * bracketed date/time markers from earlier context. Strip them from streamed and
 * persisted replies without touching ordinary dates the user explicitly asked for.
 */

const LEADING_TIMESTAMP = /^(\s*)\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\]\s*/;
const INLINE_TIMESTAMP = /\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\]\s*/g;
const STREAM_TIMESTAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\]\s*/;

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
 * Streaming variant of `stripReplyTimestamps`: buffers only a line-start `[` candidate
 * long enough to decide whether it is a timestamp, so normal deltas stream immediately.
 */
export class ReplyStreamSanitizer {
  private mode: 'line-start' | 'potential' | 'potential-inline' | 'after-timestamp' | 'normal' =
    'line-start';
  private pending = '';

  push(chunk: string): string {
    let out = '';
    for (const ch of chunk) {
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
        if (ch === ' ' || ch === '\t' || ch === '\r') continue;
        if (ch === '\n') {
          out += '\n';
          this.mode = 'line-start';
          continue;
        }
        out += ch;
        this.mode = 'normal';
        continue;
      }

      if (this.mode === 'potential-inline') {
        this.pending += ch;
        if (ch === ']' || ch === '\n' || this.pending.length >= 28) {
          const cleaned = this.pending.replace(STREAM_TIMESTAMP_PREFIX, '');
          if (cleaned !== this.pending) {
            this.pending = '';
            this.mode = ch === '\n' ? 'line-start' : 'after-timestamp';
            if (ch === '\n') out += '\n';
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
          out += ch;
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
      if (ch === ']' || this.pending.length >= 30) {
        const trimmed = this.pending.trimStart();
        if (STREAM_TIMESTAMP_PREFIX.test(trimmed)) {
          this.pending = '';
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
    const rest = this.pending;
    this.pending = '';
    this.mode = 'line-start';
    return stripReplyTimestamps(rest);
  }
}

export function createReplyStreamSanitizer(): ReplyStreamSanitizer {
  return new ReplyStreamSanitizer();
}
