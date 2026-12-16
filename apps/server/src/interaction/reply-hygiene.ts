/**
 * Deterministic hygiene for model replies.
 *
 * Prompt history no longer carries timestamps, but small models can still imitate
 * bracketed date/time markers from earlier context. Strip them from streamed and
 * persisted replies without touching ordinary dates the user explicitly asked for.
 * Model/provider control markup (DSML tool-call fragments, stray summary tags) is
 * stripped too so malformed relays never leak into user-facing bubbles.
 */
const LEADING_TIMESTAMP = /^(\s*)\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\]\s*/;
const INLINE_TIMESTAMP = /\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?\]\s*/g;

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
 * Final non-streaming reply sanitiser. It runs the same incremental state machine as the
 * streaming path, so persisted and streamed replies cannot drift on edge cases.
 */
export function sanitizeReplyText(text: string): string {
  const sanitizer = createReplyStreamSanitizer();
  return sanitizer.push(text) + sanitizer.flush();
}

/**
 * Mirrors the final `stripModelControlMarkup` whitespace normalization so incremental
 * stream output and the persisted/sanitized reply stay byte-identical.
 */
export function normalizeReplyWhitespace(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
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
 * Streaming guard for provider control markup. Ordered `pendingHead` keeps multiple
 * `<summary>` tags and intervening whitespace byte-identical until following content arrives;
 * a trailing summary tail at flush is dropped like `stripModelControlMarkup`.
 */
class ModelMarkupStreamFilter {
  private tagBuf = '';
  private pendingHead = '';
  private suppressed = false;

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

  private consumeChar(ch: string): string {
    if (this.tagBuf.length > 0) {
      this.tagBuf += ch;
      if (ch === '>' || ch === '\n' || this.tagBuf.length >= 160) {
        const tag = this.tagBuf;
        this.tagBuf = '';
        if (this.isControlTag(tag)) {
          if (/^<\s*\/?\s*(?:antml:)?DSML\b/i.test(tag) || /^<[|｜]{1,4}\s*DSML\b/i.test(tag)) {
            this.suppressed = true;
          }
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
    if (this.tagBuf) {
      const tag = this.tagBuf;
      this.tagBuf = '';
      if (this.isControlTag(tag)) {
        this.pendingHead = '';
        return '';
      }
      out += this.pendingHead + tag;
      this.pendingHead = '';
    }
    // Any remaining pending head is only trailing summary tags + whitespace; final
    // `TRAILING_SUMMARY_TAG_RE` plus trim drops it.
    this.pendingHead = '';
    return out;
  }
}

type TimestampCandidateVerdict = 'partial' | 'full' | 'fail';

/**
 * Checks whether `candidate` (starting with `[`) is a prefix of / complete bracketed timestamp.
 * Line-leading candidates allow date-only timestamps; inline candidates require a time part.
 */
function inspectTimestampCandidate(
  candidate: string,
  allowDateOnly: boolean,
): TimestampCandidateVerdict {
  if (!candidate.startsWith('[')) return 'fail';
  const body = candidate.slice(1);
  const checkDigits = (start: number, count: number): TimestampCandidateVerdict => {
    for (let offset = 0; offset < count; offset += 1) {
      const index = start + offset;
      if (index >= body.length) return 'partial';
      if (body[index]! < '0' || body[index]! > '9') return 'fail';
    }
    return 'partial';
  };
  const expectChar = (index: number, allowed: string): TimestampCandidateVerdict => {
    if (index >= body.length) return 'partial';
    return allowed.includes(body[index]!) ? 'partial' : 'fail';
  };
  // We only care whether validation failed or ran out of characters; a complete shape is
  // detected explicitly below after each structural segment.
  const failOrPartial = (verdict: TimestampCandidateVerdict): TimestampCandidateVerdict =>
    verdict === 'fail' ? 'fail' : 'partial';

  let r = failOrPartial(checkDigits(0, 4));
  if (r === 'fail') return r;
  r = failOrPartial(expectChar(4, '-'));
  if (r === 'fail') return r;
  r = failOrPartial(checkDigits(5, 2));
  if (r === 'fail') return r;
  r = failOrPartial(expectChar(7, '-'));
  if (r === 'fail') return r;
  r = failOrPartial(checkDigits(8, 2));
  if (r === 'fail') return r;
  if (body.length <= 10) return 'partial';
  const separator = body[10]!;
  if (separator === ']') return allowDateOnly ? 'full' : 'fail';
  if (separator !== ' ' && separator !== 'T') return 'fail';
  r = failOrPartial(checkDigits(11, 2));
  if (r === 'fail') return r;
  r = failOrPartial(expectChar(13, ':'));
  if (r === 'fail') return r;
  r = failOrPartial(checkDigits(14, 2));
  if (r === 'fail') return r;
  if (body.length <= 16) return 'partial';
  const minuteEnd = body[16]!;
  if (minuteEnd === ']') return 'full';
  if (minuteEnd !== ':') return 'fail';
  r = failOrPartial(checkDigits(17, 2));
  if (r === 'fail') return r;
  if (body.length <= 19) return 'partial';
  return body[19] === ']' && body.length === 20 ? 'full' : 'fail';
}

/**
 * Single canonical streaming reply sanitizer used for both stream and final persistence.
 * Handles markup/DSML/summary stripping, leading/inline timestamp removal with nested bracket
 * backtracking, and whitespace/trim normalization without buffering the full reply.
 */
export class ReplyStreamSanitizer {
  private mode: 'line-start' | 'normal' | 'candidate' | 'after-line-ts' | 'after-inline-ts' =
    'line-start';
  private candidateKind: 'line' | 'repeat' | 'inline' = 'line';
  private candidate = '';
  private lineIndent = '';
  private inlineConsumedNewline = false;
  private outputPendingWhitespace = '';
  private emittedOutput = false;
  private readonly markFilter = new ModelMarkupStreamFilter();
  private readonly controlGuard = new ControlMarkupGuard();

  push(chunk: string): string {
    const filtered = this.markFilter.push(chunk);
    if (!filtered) return '';
    return this.normalizeOutput(this.controlGuard.push(this.pushTimestamp(filtered)));
  }

  private pushTimestamp(text: string): string {
    let out = '';
    const queue = Array.from(text);
    while (queue.length > 0) {
      const ch = queue.shift()!;
      if (this.mode === 'normal') {
        if (ch === '[') {
          this.mode = 'candidate';
          this.candidateKind = 'inline';
          this.candidate = '[';
          continue;
        }
        out += ch;
        if (ch === '\n') {
          this.mode = 'line-start';
          this.lineIndent = '';
        }
        continue;
      }
      if (this.mode === 'after-inline-ts') {
        if (/\s/.test(ch)) {
          if (ch === '\n') this.inlineConsumedNewline = true;
          continue;
        }
        const sawNewline = this.inlineConsumedNewline;
        this.inlineConsumedNewline = false;
        if (ch === '[') {
          this.mode = 'candidate';
          this.candidateKind = sawNewline ? 'line' : 'inline';
          this.candidate = '[';
          continue;
        }
        out += ch;
        this.mode = 'normal';
        continue;
      }
      if (this.mode === 'after-line-ts') {
        if (/\s/.test(ch) && ch !== '\n') continue;
        if (ch === '\n') {
          out += '\n';
          this.mode = 'line-start';
          this.lineIndent = '';
          continue;
        }
        if (ch === '[') {
          this.mode = 'candidate';
          this.candidateKind = 'repeat';
          this.candidate = '[';
          continue;
        }
        out += ch;
        this.mode = 'normal';
        continue;
      }
      if (this.mode === 'line-start') {
        if (ch === '\n') {
          out += this.lineIndent.replace(/[ \t]+$/, '') + '\n';
          this.lineIndent = '';
          continue;
        }
        if (/\s/.test(ch) && ch !== '\n') {
          this.lineIndent += ch;
          continue;
        }
        if (ch === '[') {
          this.mode = 'candidate';
          this.candidateKind = 'line';
          this.candidate = '[';
          continue;
        }
        out += this.lineIndent + ch;
        this.lineIndent = '';
        this.mode = 'normal';
        continue;
      }

      // Timestamp candidate (line-leading, line-leading-repeat, or inline).
      this.candidate += ch;
      const verdict = inspectTimestampCandidate(this.candidate, this.candidateKind !== 'inline');
      if (verdict === 'partial') continue;
      if (verdict === 'full') {
        if (this.candidateKind === 'line') {
          out += this.lineIndent;
          this.lineIndent = '';
        }
        const wasInline = this.candidateKind === 'inline';
        this.candidate = '';
        if (wasInline) {
          this.mode = 'after-inline-ts';
          this.inlineConsumedNewline = false;
        } else {
          this.mode = 'after-line-ts';
        }
        continue;
      }

      // Not a timestamp: emit only the first `[` (or prefix before a nested `[`) and re-scan
      // the remaining buffered characters through normal parsing/backtracking.
      if (this.lineIndent) {
        out += this.lineIndent;
        this.lineIndent = '';
      }
      const lastBracket = this.candidate.lastIndexOf('[');
      if (lastBracket > 0) {
        out += this.candidate.slice(0, lastBracket);
        this.candidate = this.candidate.slice(lastBracket);
        this.candidateKind = 'inline';
        continue;
      }
      out += '[';
      const rest = this.candidate.slice(1);
      this.candidate = '';
      this.mode = 'normal';
      if (rest) {
        for (let index = rest.length - 1; index >= 0; index -= 1) {
          queue.unshift(rest[index]!);
        }
      }
    }
    return out;
  }

  private normalizeOutput(raw: string): string {
    if (!raw) return '';
    let combined = this.outputPendingWhitespace + raw;
    this.outputPendingWhitespace = '';
    const trailing = /\s+$/.exec(combined);
    if (trailing) {
      this.outputPendingWhitespace = trailing[0];
      combined = combined.slice(0, trailing.index);
    }
    if (!combined) return '';
    combined = normalizeReplyWhitespace(combined);
    if (!this.emittedOutput) {
      combined = combined.replace(/^\s+/, '');
      if (combined) this.emittedOutput = true;
    }
    return combined;
  }

  flush(): string {
    const markRest = this.markFilter.flush();
    let raw = markRest ? this.pushTimestamp(markRest) : '';
    if (this.mode === 'candidate') {
      raw += this.lineIndent + this.candidate;
      this.candidate = '';
      this.lineIndent = '';
    }
    // Any remaining line-start indent is trailing whitespace and is trimmed below.
    this.lineIndent = '';
    this.mode = 'line-start';
    this.candidateKind = 'line';
    this.inlineConsumedNewline = false;
    const guarded = this.controlGuard.push(raw) + this.controlGuard.flush();
    const out = this.normalizeOutput(guarded);
    this.outputPendingWhitespace = '';
    this.emittedOutput = false;
    return out;
  }
}

export function createReplyStreamSanitizer(): ReplyStreamSanitizer {
  return new ReplyStreamSanitizer();
}
