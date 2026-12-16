import { projectReplyText } from './reply-projection.js';

/**
 * ADR-0041 §8/§11 release-N message projection adapter.
 *
 * New Ailora message writes are canonicalized before persistence, and reads project legacy
 * stored rows through the same canonical reply projection without mutating the database.
 * Callers must use this adapter instead of re-sanitizing in individual routes/components.
 * Messages written while the user explicitly discussed U+FFFD carry a private marker so later
 * reads preserve that literal character; legacy rows without the marker strip relay noise.
 */
export interface MessageProjectionOptions {
  readonly allowReplacementChar?: boolean | undefined;
}

const PRESERVE_REPLACEMENT_KEY = 'preserve_replacement_char';

function projectAiloraContent(
  content: Record<string, unknown>,
  options: { readonly allowReplacementChar?: boolean | undefined; readonly fromStored?: boolean },
): { readonly content: Record<string, unknown>; readonly changed: boolean } {
  const hadMarker = content[PRESERVE_REPLACEMENT_KEY] === true;
  const allowed = options.allowReplacementChar === true || hadMarker;
  const text = content['text'];
  if (typeof text !== 'string') {
    if (!hadMarker) return { content, changed: false };
    const next = { ...content };
    delete next[PRESERVE_REPLACEMENT_KEY];
    return { content: next, changed: true };
  }
  const cleaned = projectReplyText(text, { allowReplacementChar: allowed });
  const next: Record<string, unknown> = { ...content, text: cleaned };
  if (options.fromStored) {
    delete next[PRESERVE_REPLACEMENT_KEY];
  } else if (allowed && cleaned.includes('\uFFFD')) {
    next[PRESERVE_REPLACEMENT_KEY] = true;
  } else {
    delete next[PRESERVE_REPLACEMENT_KEY];
  }
  const hadKey = Object.prototype.hasOwnProperty.call(content, PRESERVE_REPLACEMENT_KEY);
  const hasKey = Object.prototype.hasOwnProperty.call(next, PRESERVE_REPLACEMENT_KEY);
  const changed =
    cleaned !== text ||
    hadKey !== hasKey ||
    (hadKey && content[PRESERVE_REPLACEMENT_KEY] !== next[PRESERVE_REPLACEMENT_KEY]);
  return { content: changed ? next : content, changed };
}

export function projectMessageTextForRole(
  role: string,
  text: string,
  options: MessageProjectionOptions = {},
): string {
  if (role !== 'ailora') return text;
  return projectReplyText(text, { allowReplacementChar: options.allowReplacementChar === true });
}

export function projectMessageContentForWrite(
  role: string,
  content: Record<string, unknown>,
  options: MessageProjectionOptions = {},
): Record<string, unknown> {
  if (role !== 'ailora') return content;
  return projectAiloraContent(content, {
    ...(options.allowReplacementChar === true ? { allowReplacementChar: true } : {}),
  }).content;
}

export function projectMessageContentJsonForRole(role: string, contentJson: string): string {
  if (role !== 'ailora') return contentJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson) as unknown;
  } catch {
    return contentJson;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return contentJson;
  const content = parsed as Record<string, unknown>;
  if (typeof content['text'] !== 'string' && content[PRESERVE_REPLACEMENT_KEY] !== true) {
    return contentJson;
  }
  const projected = projectAiloraContent(content, { fromStored: true });
  return projected.changed ? JSON.stringify(projected.content) : contentJson;
}

/**
 * Read adapter for persisted run/handoff summaries returned by API routes. Legacy rows may
 * still contain provider control markup; new writes are projected at their source boundaries.
 */
export function projectStoredSummaryText(raw: string): string {
  return projectReplyText(raw);
}

/**
 * Read adapter for `event_log` payloads replayed over HTTP/WS. Legacy `message.created`
 * events may embed pre-projection Ailora content or the private preservation marker;
 * non-message/other-role payloads pass through unchanged.
 */
export function projectEventPayloadForRead(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (payload['role'] !== 'ailora') return payload;
  const content = payload['content'];
  if (!content || typeof content !== 'object' || Array.isArray(content)) return payload;
  const projected = projectAiloraContent(content as Record<string, unknown>, { fromStored: true });
  return projected.changed ? { ...payload, content: projected.content } : payload;
}
