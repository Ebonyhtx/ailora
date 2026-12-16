import {
  ProjectedTextNormalizer,
  TrailingMarkupCleanup,
  createModelTextProjector,
  normalizeProjectedWhitespace,
  type ModelTextProjectionOptions,
  type ModelTextProjector,
} from '../llm/projection.js';

/**
 * Display-only reply formatting layered on the single canonical model projection in
 * `llm/projection.ts`. Model control markup is never stripped here; this module only removes
 * leaked bracketed date/time markers from prose and composes the canonical stream/final
 * projector so streamed and persisted replies stay byte-identical.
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

export function normalizeReplyWhitespace(text: string): string {
  return normalizeProjectedWhitespace(text);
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
 * Display-only streaming timestamp stripper. Keeps the same bracket backtracking as the former
 * reply sanitizer while operating strictly on already-projected model text.
 */
class TimestampStreamFilter {
  private mode: 'line-start' | 'normal' | 'candidate' | 'after-line-ts' | 'after-inline-ts' =
    'line-start';
  private candidateKind: 'line' | 'repeat' | 'inline' = 'line';
  private candidate = '';
  private lineIndent = '';
  private inlineConsumedNewline = false;

  push(text: string): string {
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

  flush(): string {
    let out = '';
    if (this.mode === 'candidate') {
      out += this.lineIndent + this.candidate;
      this.candidate = '';
      this.lineIndent = '';
    }
    this.lineIndent = '';
    this.mode = 'line-start';
    this.candidateKind = 'line';
    this.inlineConsumedNewline = false;
    return out;
  }
}

/**
 * Canonical streaming reply projector used by direct-turn streaming and final persistence.
 * Composes the single model projection filter with the separate display timestamp formatter
 * and final whitespace pass so stream and final outputs cannot drift.
 */
export class ReplyTextProjector {
  private readonly model: ModelTextProjector;
  private readonly timestamps = new TimestampStreamFilter();
  private readonly trailingMarkup: TrailingMarkupCleanup;
  private readonly normalizer = new ProjectedTextNormalizer();

  constructor(options: ModelTextProjectionOptions = {}) {
    this.model = createModelTextProjector(options);
    this.trailingMarkup = new TrailingMarkupCleanup(options.stripXmlTags === true);
  }

  private projectTimestamped(text: string): string {
    if (!text) return '';
    const timestamped = this.timestamps.push(text);
    if (!timestamped) return '';
    const cleaned = this.trailingMarkup.push(timestamped);
    if (!cleaned) return '';
    return this.normalizer.push(cleaned);
  }

  push(chunk: string): string {
    return this.projectTimestamped(this.model.push(chunk));
  }

  flush(): string {
    let out = '';
    out += this.projectTimestamped(this.model.flush());
    const timestampTail = this.timestamps.flush();
    if (timestampTail) {
      const cleaned = this.trailingMarkup.push(timestampTail);
      if (cleaned) out += this.normalizer.push(cleaned);
    }
    const trailingTail = this.trailingMarkup.flush();
    if (trailingTail) out += this.normalizer.push(trailingTail);
    this.normalizer.flush();
    return out;
  }
}

export function createReplyTextProjector(
  options: ModelTextProjectionOptions = {},
): ReplyTextProjector {
  return new ReplyTextProjector(options);
}

/**
 * Single-shot display reply projection; byte-identical to feeding the same text through
 * `createReplyTextProjector()` in arbitrary chunk splits.
 */
export function projectReplyText(text: string, options: ModelTextProjectionOptions = {}): string {
  if (!text) return '';
  const projector = createReplyTextProjector(options);
  return projector.push(text) + projector.flush();
}
