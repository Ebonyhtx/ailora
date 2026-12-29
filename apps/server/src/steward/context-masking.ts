import { createHash } from 'node:crypto';
import { estimateTextTokens } from './context-budget.js';

export const OBSERVATION_KEEP_RECENT_MESSAGES = 8;
export const OBSERVATION_MASK_STEP = 8;
export const OBSERVATION_LARGE_TEXT_TOKEN_THRESHOLD = 1500;

export interface ObservationAttachmentRef {
  readonly library_item_id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly bytes: number;
}

export interface ObservationHistoryEntry {
  readonly messageId: string;
  readonly role: 'user' | 'ailora';
  readonly text: string;
  readonly attachments?: readonly ObservationAttachmentRef[] | undefined;
}

export interface ObservationProjection {
  readonly messageId: string;
  readonly text: string;
  readonly attachments: readonly ObservationAttachmentRef[];
  readonly masked: boolean;
  readonly maskedKinds: readonly ('large_text' | 'attachment')[];
}

function stableDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function snippetHeadTail(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const headChars = Math.max(40, Math.floor(maxChars * 0.55));
  const tailChars = Math.max(40, maxChars - headChars);
  return `${clean.slice(0, headChars)} … ${clean.slice(clean.length - tailChars)}`;
}

export function buildLargeTextObservationStub(input: {
  readonly messageId: string;
  readonly role: 'user' | 'ailora';
  readonly text: string;
}): string {
  return [
    `<observation_stub kind="large_text" message_id="${input.messageId}" role="${input.role}" chars="${input.text.length}" bytes="${Buffer.byteLength(input.text, 'utf8')}" sha256="${stableDigest(input.text)}">`,
    `preview_head: ${snippetHeadTail(input.text.slice(0, 2400), 240)}`,
    `preview_tail: ${snippetHeadTail(input.text.slice(-2400), 240)}`,
    'Historical large content omitted from model context; the original message is unchanged in SQLite.',
    `recall_hint: recall_messages(message_id="${input.messageId}")`,
    '</observation_stub>',
  ].join('\n');
}

export function buildAttachmentObservationStub(input: {
  readonly messageId: string;
  readonly attachment: ObservationAttachmentRef;
}): string {
  const att = input.attachment;
  return [
    `<observation_stub kind="attachment" message_id="${input.messageId}" library_item_id="${att.library_item_id}" title="${att.title.replace(/["\r\n]/g, ' ')}" mime="${att.mime_type}" bytes="${att.bytes}">`,
    `Historical attachment omitted from model context; original file remains in Collection (id="${att.library_item_id}").`,
    `recall_hint: library item id="${att.library_item_id}"`,
    '</observation_stub>',
  ].join('\n');
}

/**
 * Deterministic, zero-LLM observation masking (ADR-0070 Tier 1).
 *
 * Only history entries outside the recent window are projected into stubs; the same
 * historical input always produces the same stub text, and the DB rows/files are never
 * modified or deleted. Large text and historical attachments become citation-like stubs
 * with recall handles.
 */
export function projectHistoryForModel(
  entries: readonly ObservationHistoryEntry[],
  options: {
    readonly keepRecent?: number | undefined;
    readonly maskStep?: number | undefined;
    readonly largeTextTokenThreshold?: number | undefined;
  } = {},
): readonly ObservationProjection[] {
  const keepRecent = Math.max(0, options.keepRecent ?? OBSERVATION_KEEP_RECENT_MESSAGES);
  const threshold = Math.max(
    64,
    options.largeTextTokenThreshold ?? OBSERVATION_LARGE_TEXT_TOKEN_THRESHOLD,
  );
  // ADR-0113: quantize masking cutoffs for KV-cache prefix stability:
  // - For long histories (rawCutoff >= 8), quantize in fixed 8-message blocks so prefixes
  //   remain byte-identical across 8 consecutive turns.
  // - For mid-length histories (1 <= rawCutoff < 8), quantize in 2-message turn pairs so
  //   early large observations/emails outside keepRecent are still masked promptly.
  const step =
    options.maskStep !== undefined
      ? Math.max(1, Math.floor(options.maskStep))
      : options.keepRecent !== undefined && options.keepRecent < OBSERVATION_MASK_STEP
        ? 1
        : OBSERVATION_MASK_STEP;
  const rawCutoff = Math.max(0, entries.length - keepRecent);
  const maskBeforeIndex =
    rawCutoff <= 0
      ? 0
      : rawCutoff >= step
        ? Math.floor(rawCutoff / step) * step
        : options.maskStep !== undefined
          ? 0
          : Math.floor(rawCutoff / 2) * 2;

  return entries.map((entry, index) => {
    if (index >= maskBeforeIndex) {
      return {
        messageId: entry.messageId,
        text: entry.text,
        attachments: entry.attachments ?? [],
        masked: false,
        maskedKinds: [],
      };
    }
    const maskedKinds: ('large_text' | 'attachment')[] = [];
    const textParts: string[] = [];
    if (entry.text.trim() && estimateTextTokens(entry.text) > threshold) {
      maskedKinds.push('large_text');
      textParts.push(
        buildLargeTextObservationStub({
          messageId: entry.messageId,
          role: entry.role,
          text: entry.text,
        }),
      );
    } else if (entry.text.trim()) {
      textParts.push(entry.text);
    }
    const attachments = entry.attachments ?? [];
    if (attachments.length > 0) {
      maskedKinds.push('attachment');
      for (const attachment of attachments) {
        textParts.push(
          buildAttachmentObservationStub({
            messageId: entry.messageId,
            attachment,
          }),
        );
      }
    }
    return {
      messageId: entry.messageId,
      text: maskedKinds.length > 0 ? textParts.join('\n') : entry.text,
      attachments: maskedKinds.includes('attachment') ? [] : attachments,
      masked: maskedKinds.length > 0,
      maskedKinds,
    };
  });
}
