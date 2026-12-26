import { THEME_OPTIONS } from '../../lib/theme.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  ComposerContextRef,
  ContentBlock,
  EphemeralSlipPayload,
  InteractionQuestion,
  MessageAttachmentRef,
  MessageQuote,
} from '../../lib/types.js';

export interface ParsedDialogueOrSlip {
  readonly text?: string | undefined;
  readonly quote?: MessageQuote | undefined;
  readonly attachments?: readonly MessageAttachmentRef[] | undefined;
  readonly refs?: readonly ComposerContextRef[] | undefined;
  readonly blocks?: readonly ContentBlock[] | undefined;
  readonly blockAnswers?: Readonly<Record<string, unknown>> | undefined;
  readonly slip?: EphemeralSlipPayload | undefined;
}

export interface LightboxGalleryState {
  readonly items: readonly {
    readonly url: string;
    readonly video_url?: string | undefined;
    readonly label?: string | undefined;
    readonly caption?: string | undefined;
  }[];
  readonly index: number;
}

export type DeliveryGroupBlock = Extract<ContentBlock, { type: 'delivery_group' }>;
export type DeliveryGroupItem = DeliveryGroupBlock['items'][number];

export interface WorkerDeliveryGroup {
  readonly label: string;
  readonly items: readonly DeliveryGroupItem[];
}

/**
 * Collects delivery cards for a message from its existing block shapes: canonical worker
 * `delivery_group.items` plus standalone `file` blocks that reference a Collection item.
 * This is a pure display mapping — it never mutates or forges delivery_group/run metadata.
 */
export function collectDeliveryItems(blocks: readonly ContentBlock[]): DeliveryGroupItem[] {
  const items: DeliveryGroupItem[] = [];
  for (const block of blocks) {
    if (block.type === 'delivery_group') {
      items.push(...block.items);
      continue;
    }
    if (block.type === 'file' && block.library_item_id) {
      items.push({
        library_item_id: block.library_item_id,
        title: block.title,
        kind: 'file',
        mime_type: block.mime_type,
        ...(block.bytes !== undefined ? { bytes: block.bytes } : {}),
      });
    }
  }
  return items;
}

export function groupDeliveryItemsByWorker(
  items: readonly DeliveryGroupItem[],
): WorkerDeliveryGroup[] {
  const groups = new Map<string, { label: string; items: DeliveryGroupItem[] }>();
  for (const item of items) {
    const key = item.worker_label?.trim() ?? '';
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(key, { label: key, items: [item] });
    }
  }
  return [...groups.values()];
}

export function classifyAttachmentVisualKind(
  mimeType: string,
  title: string,
): 'image' | 'video' | 'audio' | 'table' | 'slides' | 'pdf' | 'doc' | 'file' {
  const mime = mimeType.toLowerCase();
  const name = title.toLowerCase();
  if (mime.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|svg)$/i.test(name)) return 'image';
  if (mime.startsWith('video/') || /\.(?:mp4|webm|mov)$/i.test(name)) return 'video';
  if (mime.startsWith('audio/') || /\.(?:mp3|wav|ogg|m4a)$/i.test(name)) return 'audio';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime.includes('csv') ||
    /\.(?:xlsx|xls|csv|tsv)$/i.test(name)
  ) {
    return 'table';
  }
  if (
    mime.includes('presentation') ||
    mime.includes('powerpoint') ||
    /\.(?:pptx|ppt)$/i.test(name)
  ) {
    return 'slides';
  }
  if (
    mime.includes('markdown') ||
    mime.includes('wordprocessing') ||
    mime.startsWith('text/') ||
    /\.(?:md|txt|docx|doc|json|html?)$/i.test(name)
  ) {
    return 'doc';
  }
  return 'file';
}

export function isSafeHttpOrRelativeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (trimmed.startsWith('/') && !/^\/[\\/]/.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function parseContentJson(raw: string): ParsedDialogueOrSlip {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (
      Array.isArray(obj.questions) ||
      (typeof obj.kind === 'string' && typeof obj.id === 'string')
    ) {
      return { slip: obj as unknown as EphemeralSlipPayload };
    }
    const attachments = Array.isArray(obj.attachments)
      ? (obj.attachments as MessageAttachmentRef[])
      : undefined;
    const refs = Array.isArray(obj.refs) ? (obj.refs as ComposerContextRef[]) : undefined;
    const quote =
      obj.quote && typeof obj.quote === 'object' ? (obj.quote as MessageQuote) : undefined;
    const blocks = Array.isArray(obj.blocks) ? (obj.blocks as ContentBlock[]) : undefined;
    const blockAnswers =
      obj.block_answers &&
      typeof obj.block_answers === 'object' &&
      !Array.isArray(obj.block_answers)
        ? (obj.block_answers as Record<string, unknown>)
        : undefined;
    return {
      text: typeof obj.text === 'string' ? obj.text : String(obj.content ?? ''),
      ...(quote ? { quote } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(refs && refs.length > 0 ? { refs } : {}),
      ...(blocks && blocks.length > 0 ? { blocks } : {}),
      ...(blockAnswers ? { blockAnswers } : {}),
    };
  } catch {
    return { text: raw };
  }
}

export function normalizeSlipQuestions(
  slip: EphemeralSlipPayload,
  copy: CopyBundle,
): InteractionQuestion[] {
  if (Array.isArray(slip.questions) && slip.questions.length > 0) {
    return slip.questions.filter((q) => {
      if (q.kind === 'single_select' || q.kind === 'multi_select' || q.kind === 'theme') {
        return Array.isArray(q.options) && q.options.length >= 2;
      }
      return true;
    });
  }

  if (slip.kind === 'theme') {
    return [
      {
        id: 'q_theme',
        prompt: slip.prompt ?? slip.title ?? copy.chat.themePrompt,
        kind: 'theme',
        required: true,
        options: THEME_OPTIONS.filter((t) => t.id !== 'system').map((t) => ({
          id: t.id,
          label: copy.common.themeLabels[t.id] ?? t.id,
          preview_color: t.dotColor,
        })),
      },
    ];
  }

  if (
    (slip.kind === 'choice' || slip.kind === 'multi') &&
    slip.options &&
    slip.options.length >= 2
  ) {
    return [
      {
        id: 'q1',
        prompt: slip.prompt ?? slip.title ?? copy.chat.chooseOnePrompt,
        kind: slip.kind === 'multi' ? 'multi_select' : 'single_select',
        required: true,
        options: slip.options.map((o) => ({
          id: o.id,
          label: o.label,
          ...(o.note ? { meta: o.note } : {}),
        })),
      },
    ];
  }

  return [];
}
