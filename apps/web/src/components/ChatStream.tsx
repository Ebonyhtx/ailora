import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Ellipsis as DotsThree,
  FileSpreadsheet,
  Film,
  Presentation,
  Quote as Quotes,
} from 'lucide-react';
import {
  AnimatedArrowDown as ArrowDown,
  AnimatedCheck as Check,
  AnimatedChevronLeft as ChevronLeft,
  AnimatedChevronRight as ChevronRight,
  AnimatedCopy as Copy,
  AnimatedExternalLink as ExternalLink,
  AnimatedFileText as FileText,
  AnimatedPencil as Pencil,
  AnimatedCornerUpLeft as Reply,
  AnimatedVolume as Volume2,
  AnimatedBadgeAlert as AlertCircle,
  AnimatedChevronDown as ChevronDown,
  AnimatedX as X,
} from './motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from './motion-primitives/disclosure.js';
import { Tooltip } from './ui/Tooltip.js';
import { AnimatePresence, m } from 'motion/react';
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoices,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from './ui/questionnaire.js';
import { MorphingText } from './magicui/morphing-text.js';
import { CardBody, CardContainer, CardItem } from './aceternity/3d-card.js';
import { useTiltSpotlight } from '../lib/use-tilt-spotlight.js';
import { useModalOverlay } from './ui/useAiloraDialog.js';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ThemeId } from '@ailora/design-tokens';
import {
  DeclarativeAnswerRecordSchema,
  DeclarativeUiComponentSchema,
  validateDeclarativeAnswer,
  MICRO_CARD_SANDBOX,
  type DeclarativeAnswerPayload,
  type DeclarativeAnswerRecord,
  type TurnErrorState,
} from '@ailora/protocol';
import { ailoraApi, ApiRequestError } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import {
  buildWaitQueue,
  findUrgentApproval,
  formatCountdown,
  formatLongPendingHint,
  isApprovalExpired,
} from '../lib/request-queue.js';
import {
  performDeliveryDownload,
  resolveDownloadOptions,
  type ArtifactExportFormat,
} from '../lib/artifact-download.js';
import { buildSandboxedBoardDocument } from '../lib/board-bridge.js';
import { capabilityLabel } from '../lib/capability-labels.js';
import { formatApprovalProvenance } from '../lib/approval-provenance.js';
import { getCopy, pickLocaleList, pickLocaleText, type CopyBundle } from '../lib/i18n.js';
import { formatChatCopy, formatElicitationPolicy, formatRiskTier } from '../lib/copy/chat.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { prefersReducedMotion, THEME_OPTIONS } from '../lib/theme.js';
import { SoftScrollArea } from './SoftScroll.js';
import { SandboxedHtmlFrame } from './SandboxedHtmlFrame.js';
import { DeclarativeBlockCard } from './DeclarativeBlockCard.js';
import {
  ElicitationFields,
  cleanElicitationValues,
  initialElicitationValues,
  validateElicitationValues,
  type ElicitationValues,
} from './ElicitationFields.js';
import type {
  ComposerContextRef,
  ContentBlock,
  EphemeralSlipPayload,
  InteractionQuestion,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
  MessageRecord,
  OfficePreviewPayload,
} from '../lib/types.js';

const CheckpointCard = lazy(() =>
  import('./CheckpointCard.js').then((module) => ({ default: module.CheckpointCard })),
);

const BundlePreviewFrame = lazy(() =>
  import('./BundlePreviewFrame.js').then((module) => ({ default: module.BundlePreviewFrame })),
);

export interface ChatStreamProps {
  readonly threadId: string;
  readonly messages: readonly MessageRecord[];
  readonly streamingText: string | null;
  readonly turnError?: TurnErrorState | null | undefined;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly chapterDate: string;
  readonly highlightedMessageId?: string | null | undefined;
  readonly scrollTarget?: { readonly id: string; readonly seq: number } | null | undefined;
  readonly onScrollTargetHandled?: (() => void) | undefined;
  readonly onResolveChoice: (
    messageId: string,
    label: string,
    selectedIds: string[],
    answers?: Record<string, string | string[]>,
  ) => void;
  readonly onSubmitDeclarativeAnswer?:
    | ((
        messageId: string,
        blockId: string,
        payload: DeclarativeAnswerPayload,
      ) => Promise<DeclarativeAnswerRecord>)
    | undefined;
  readonly onApproveSlip: (
    messageId: string,
    approvalId: string,
    decision: 'approved' | 'denied' | 'changes_requested',
    scope: 'once',
    options?: {
      readonly comment?: string | undefined;
      readonly rememberOfferId?: string | undefined;
      readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
    },
  ) => void | Promise<void>;
  readonly onDecideCheckpoint?:
    | ((
        messageId: string,
        checkpointId: string,
        decision: 'approved' | 'changes_requested' | 'rejected',
        comment?: string,
      ) => void | Promise<void>)
    | undefined;
  readonly onDismissApproval?:
    ((messageId: string, approvalId: string) => void | Promise<void>) | undefined;
  readonly onReissueApproval?:
    ((messageId: string, approvalId: string) => void | Promise<void>) | undefined;
  readonly onSelectThemeFromSlip: (messageId: string, themeId: ThemeId) => void;
  readonly onDecideProposalSlip?: (
    messageId: string,
    proposalId: string,
    decision: 'approve' | 'reject',
  ) => void | Promise<void>;
  readonly onDecideRoutineSetup?: (
    messageId: string,
    cardId: string,
    decision: 'allow_auto' | 'ask_first' | 'cancel',
  ) => void | Promise<void>;
  readonly onDecidePluginCard?: (
    messageId: string,
    cardId: string,
    decision: 'confirm' | 'cancel',
  ) => void | Promise<void> | undefined;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
  readonly onReplyToMessage?: ((quote: MessageQuote) => void) | undefined;
  readonly onEditUserMessage?:
    | ((draft: {
        readonly text: string;
        readonly attachments: readonly MessageAttachmentRef[];
        readonly refs: readonly ComposerContextRef[];
        readonly quote?: MessageQuote | null | undefined;
      }) => void)
    | undefined;
  readonly onRetryLastTurn?: (() => void) | undefined;
  readonly onRetryOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onEditOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onDiscardOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onOpenReceipt?: ((messageId: string) => void) | undefined;
  readonly onInspectBrowserSession?: ((sessionId: string) => void) | undefined;
  readonly onBrowserSessionAction?:
    ((sessionId: string, action: 'takeover' | 'handback' | 'stop') => void) | undefined;
}

interface ParsedDialogueOrSlip {
  readonly text?: string | undefined;
  readonly quote?: MessageQuote | undefined;
  readonly attachments?: readonly MessageAttachmentRef[] | undefined;
  readonly refs?: readonly ComposerContextRef[] | undefined;
  readonly blocks?: readonly ContentBlock[] | undefined;
  readonly blockAnswers?: Readonly<Record<string, unknown>> | undefined;
  readonly slip?: EphemeralSlipPayload | undefined;
}

interface LightboxGalleryState {
  readonly items: readonly {
    readonly url: string;
    readonly video_url?: string | undefined;
    readonly label?: string | undefined;
    readonly caption?: string | undefined;
  }[];
  readonly index: number;
}

type DeliveryGroupBlock = Extract<ContentBlock, { type: 'delivery_group' }>;
type DeliveryGroupItem = DeliveryGroupBlock['items'][number];

interface WorkerDeliveryGroup {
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

function groupDeliveryItemsByWorker(items: readonly DeliveryGroupItem[]): WorkerDeliveryGroup[] {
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

function classifyAttachmentVisualKind(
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

function InlineStreamFileCard({
  title,
  mimeType,
  bytes,
  summary,
  libraryItemId,
  url,
  locale,
  onOpenAttachment,
  onOpenImageLightbox,
}: {
  readonly title: string;
  readonly mimeType: string;
  readonly bytes?: number | undefined;
  readonly summary?: string | undefined;
  readonly libraryItemId?: string | undefined;
  readonly url?: string | undefined;
  readonly locale: LocaleCode;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenImageLightbox: (imgUrl: string, label: string) => void;
}) {
  const copy = getCopy(locale);
  const [preview, setPreview] = useState<OfficePreviewPayload | null>(null);
  const kind = classifyAttachmentVisualKind(mimeType, title);
  const rawSrc = libraryItemId
    ? `/api/library/${encodeURIComponent(libraryItemId)}/raw`
    : isSafeHttpOrRelativeUrl(url);

  if (kind === 'image' && rawSrc) {
    return (
      <div className="inline-flex flex-col gap-1">
        <button
          type="button"
          onClick={() => onOpenImageLightbox(rawSrc, title)}
          className="border-0 bg-transparent p-0 cursor-pointer rounded-2xl overflow-hidden block shadow-card"
        >
          <img
            src={rawSrc}
            alt={title}
            width={280}
            height={210}
            loading="lazy"
            decoding="async"
            className="w-auto h-auto max-h-60 max-w-[280px] object-contain rounded-2xl block"
          />
        </button>
      </div>
    );
  }

  if (kind === 'video' && rawSrc) {
    return (
      <figure className="content-block-figure max-w-[360px]">
        <video
          controls
          preload="metadata"
          src={rawSrc}
          className="w-full max-h-64 rounded-2xl bg-black/5 block"
        />
        <figcaption className="mt-1 flex items-center justify-between gap-2 text-xs text-[var(--ailora-text-muted)]">
          <span className="truncate">{title}</span>
          {libraryItemId && onOpenAttachment ? (
            <button
              type="button"
              onClick={() => onOpenAttachment(libraryItemId)}
              className="border-0 bg-transparent p-0 text-xs cursor-pointer underline"
              style={{ color: 'var(--ailora-accent-seal)' }}
            >
              {copy.chat.fileOpen}
            </button>
          ) : null}
        </figcaption>
      </figure>
    );
  }

  if (kind === 'audio' && rawSrc) {
    return (
      <div className="content-block-card max-w-[340px]">
        <div className="flex items-center justify-between gap-2 text-xs font-medium mb-1.5 text-[var(--ailora-text-secondary)]">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Volume2 size={16} aria-hidden="true" />
            <span className="truncate">{title}</span>
          </span>
        </div>
        <audio controls src={rawSrc} className="w-full h-9" />
      </div>
    );
  }

  const isDocCard = Boolean(libraryItemId && kind === 'doc');
  const extBadge =
    /\.([a-z0-9]+)$/i.exec(title.trim())?.[1]?.toUpperCase() ??
    (kind === 'table' ? 'XLSX' : kind === 'slides' ? 'PPTX' : kind === 'pdf' ? 'PDF' : 'DOC');
  const IconComp =
    kind === 'table'
      ? FileSpreadsheet
      : kind === 'slides'
        ? Presentation
        : kind === 'video'
          ? Film
          : FileText;

  useEffect(() => {
    if (!isDocCard || !libraryItemId || summary || (bytes !== undefined && bytes > 512_000)) {
      return;
    }
    if (typeof ailoraApi?.getLibraryPreview !== 'function') return;
    let active = true;
    void ailoraApi
      .getLibraryPreview(libraryItemId)
      .then((res) => {
        if (active && res) setPreview(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [bytes, isDocCard, libraryItemId, summary]);

  const docExcerpt = useMemo(() => {
    if (!preview) return { heading: undefined, body: undefined };
    if (preview.kind === 'text') {
      const lines = preview.text
        .slice(0, 1400)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l) && !l.startsWith('```'));
      let heading: string | undefined;
      const bodyParts: string[] = [];
      for (const line of lines) {
        if (!heading && /^#{1,3}\s+/.test(line)) {
          heading = line.replace(/^#{1,3}\s+/, '').trim();
          continue;
        }
        const cleaned = line
          .replace(/^#+\s+/, '')
          .replace(/^>\s?/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim();
        if (cleaned) bodyParts.push(cleaned);
        if (bodyParts.join(' ').length >= 160) break;
      }
      return {
        heading,
        body: bodyParts.join(' ').slice(0, 160) || undefined,
      };
    }
    if (preview.kind === 'document') {
      return {
        heading: undefined,
        body: preview.paragraphs.slice(0, 2).join(' ').slice(0, 160) || undefined,
      };
    }
    return { heading: undefined, body: undefined };
  }, [preview]);

  const docTilt = useTiltSpotlight<HTMLButtonElement>();

  const openItemFull = () => {
    if (libraryItemId && onOpenAttachment) {
      onOpenAttachment(libraryItemId);
    } else if (rawSrc) {
      window.open(rawSrc, '_blank', 'noopener,noreferrer');
    }
  };

  if (isDocCard) {
    const displayTitle =
      docExcerpt.heading || title.replace(/\.(?:md|markdown|txt|docx?|html?)$/i, '') || title;
    const excerptLine = docExcerpt.body || summary;
    return (
      <button
        type="button"
        onClick={openItemFull}
        ref={docTilt.ref}
        onPointerMove={docTilt.onPointerMove}
        onPointerLeave={docTilt.onPointerLeave}
        className="deliverable-doc-card tilt-spotlight"
        aria-label={`${copy.chat.openItemAriaPrefix}${title}`}
      >
        <span className="deliverable-doc-body">
          <span className="deliverable-doc-title">{displayTitle}</span>
          {excerptLine ? (
            <span className="deliverable-doc-excerpt">{excerptLine}</span>
          ) : (
            <span
              className="deliverable-doc-excerpt deliverable-doc-placeholder"
              aria-hidden="true"
            >
              <span className="deliverable-doc-placeholder-line" />
              <span className="deliverable-doc-placeholder-line" />
            </span>
          )}
        </span>
        <span className="deliverable-doc-foot">
          <span className="deliverable-doc-badge">{extBadge}</span>
          <span className="deliverable-doc-name">{title}</span>
        </span>
      </button>
    );
  }

  return (
    <div className="w-full max-w-[460px] space-y-2">
      <div className="content-block-file-pill justify-between">
        <button
          type="button"
          onClick={openItemFull}
          className="flex items-center gap-2.5 min-w-0 flex-1 border-0 bg-transparent p-0 text-left cursor-pointer"
        >
          <span
            className="w-8 h-8 rounded-xl shrink-0 inline-flex items-center justify-center"
            style={{
              background: 'var(--ailora-surface-subtle)',
              color:
                kind === 'table'
                  ? 'var(--ailora-accent-sage)'
                  : kind === 'slides'
                    ? 'var(--ailora-accent-seal)'
                    : 'var(--ailora-accent-indigo)',
            }}
          >
            <IconComp size={16} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium truncate text-[var(--ailora-text-primary)]">
              {title}
            </span>
            <span className="block text-xs truncate text-[var(--ailora-text-muted)]">
              {[extBadge, summary].filter(Boolean).join(' · ')}
            </span>
          </span>
        </button>
      </div>
    </div>
  );
}

type BoardListResult = Awaited<ReturnType<typeof ailoraApi.listBoards>>;
let previewBoardsCache: { readonly at: number; readonly promise: Promise<BoardListResult> } | null =
  null;

/** Test/account-switch reset for the short-lived shared board-identity lookup. */
export function resetBoardPreviewCache(): void {
  previewBoardsCache = null;
}

function loadBoardsForPreview(): Promise<BoardListResult> {
  const now = Date.now();
  if (!previewBoardsCache || now - previewBoardsCache.at > 2000) {
    const promise = ailoraApi.listBoards();
    previewBoardsCache = { at: now, promise };
    promise.catch(() => {
      if (previewBoardsCache?.promise === promise) previewBoardsCache = null;
    });
  }
  return previewBoardsCache.promise;
}

function BoardPreviewCard({
  block,
  locale,
  onOpenBoard,
}: {
  readonly block: Extract<ContentBlock, { type: 'board_preview' }>;
  readonly locale: LocaleCode;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
}) {
  const copy = getCopy(locale);
  const isBundle = block.presentation_surface === 'app_bundle';
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [resolvedLibId, setResolvedLibId] = useState<string | null>(block.library_item_id ?? null);

  useEffect(() => {
    let active = true;
    const loadPreview = async () => {
      let libId = block.library_item_id;
      let inlineConfigHtml = '';
      try {
        const boards = await loadBoardsForPreview();
        const board = boards.items.find((item) => item.id === block.board_id);
        if (board) {
          libId = libId ?? board.entry_library_item_id ?? undefined;
          try {
            const parsed = JSON.parse(board.config_json) as { html?: unknown };
            if (typeof parsed.html === 'string' && parsed.html.trim()) {
              inlineConfigHtml = parsed.html;
            }
          } catch {
            // ignore invalid config_json
          }
        }
      } catch {
        libId = libId ?? undefined;
      }
      if (!isBundle && inlineConfigHtml) {
        if (active) setPreviewHtml(inlineConfigHtml);
        if (libId && active) setResolvedLibId(libId);
        return;
      }
      if (!libId) return;
      if (active) setResolvedLibId(libId);
      if (isBundle) return;
      const raw = await ailoraApi.getLibraryRawText(libId);
      if (active && raw.trim()) setPreviewHtml(raw);
    };
    void loadPreview().catch(() => undefined);
    return () => {
      active = false;
    };
  }, [block.board_id, block.library_item_id, isBundle]);

  const pendingCheck = block.acceptance_status === 'env_unavailable';
  const previewSrcDoc = previewHtml
    ? buildSandboxedBoardDocument(
        block.board_id,
        block.title,
        previewHtml,
        ((typeof document !== 'undefined' && document.documentElement.dataset['theme']) as
          ThemeId | undefined) ?? 'cotton-paper',
        {},
        [],
        { preview: true },
      )
    : '';

  return (
    <CardContainer containerClassName="board-preview-3d-shell">
      <CardBody className="relative">
        <div
          className="deliverable-doc-card board-preview-card"
          role="button"
          tabIndex={0}
          aria-label={`${copy.chat.openApp} ${block.title}${pendingCheck ? ` · ${copy.chat.pendingCheckBadge}` : ''}`}
          onClick={() => onOpenBoard?.(block.board_id)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onOpenBoard?.(block.board_id);
            }
          }}
        >
          <span className="board-preview-thumb" aria-hidden="true">
            {isBundle && resolvedLibId ? (
              <Suspense
                fallback={<span className="board-preview-placeholder" aria-hidden="true" />}
              >
                <BundlePreviewFrame
                  libraryItemId={resolvedLibId}
                  title={block.title}
                  copy={copy}
                  frameClassName="board-preview-frame"
                  tabIndex={-1}
                  showNotice={false}
                />
              </Suspense>
            ) : previewHtml ? (
              <SandboxedHtmlFrame
                title=""
                html={previewSrcDoc}
                sandbox={MICRO_CARD_SANDBOX}
                tabIndex={-1}
                loading="lazy"
                scrolling="no"
                className="board-preview-frame"
              />
            ) : (
              <span className="board-preview-placeholder">
                <span className="ailora-serif text-sm opacity-75">{block.title}</span>
              </span>
            )}
          </span>
        </div>
        {pendingCheck ? (
          <CardItem
            translateZ={36}
            className="pointer-events-none"
            style={{ position: 'absolute', left: 10, top: 10, zIndex: 10 }}
          >
            <span
              className="board-preview-pending"
              style={{
                margin: 0,
                borderRadius: 999,
                background: 'color-mix(in srgb, var(--ailora-surface-elevated) 92%, transparent)',
                backdropFilter: 'blur(8px)',
              }}
            >
              <AlertCircle size={13} aria-hidden="true" />
              <span>{copy.chat.pendingCheckBadge}</span>
            </span>
          </CardItem>
        ) : null}
        <CardItem translateZ={48} className="board-preview-open-pill" aria-hidden="true">
          <span>{copy.chat.openApp}</span>
          <ExternalLink size={13} className="shrink-0" />
        </CardItem>
      </CardBody>
    </CardContainer>
  );
}

function isSafeHttpOrRelativeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return trimmed;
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

function parseContentJson(raw: string): ParsedDialogueOrSlip {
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

function normalizeSlipQuestions(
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

function renderChartBlock(block: Extract<ContentBlock, { type: 'chart' }>) {
  const maxVal = Math.max(1, ...block.series.map((s) => Math.abs(s.value)));
  return (
    <div className="content-block-card">
      <div className="ailora-serif text-sm font-medium mb-2.5 text-[var(--ailora-text-primary)]">
        {block.title}
      </div>
      {block.chart_kind === 'line' ? (
        <svg
          viewBox="0 0 320 112"
          className="w-full h-28 overflow-visible"
          role="img"
          aria-label={block.title}
        >
          {(() => {
            const pts = block.series.map((pt, idx) => {
              const x =
                block.series.length === 1
                  ? 160
                  : 18 + (idx * (320 - 36)) / Math.max(1, block.series.length - 1);
              const y = 92 - (Math.max(0, pt.value) / maxVal) * 70;
              return { x, y, pt };
            });
            const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
            return (
              <>
                <polyline
                  fill="none"
                  stroke="var(--ailora-accent-seal)"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={polyline}
                />
                {pts.map((p, idx) => (
                  <g key={`${p.pt.label}-${idx}`}>
                    <circle cx={p.x} cy={p.y} r="3.4" fill="var(--ailora-accent-seal)" />
                    <text
                      x={p.x}
                      y="108"
                      textAnchor="middle"
                      fontSize="9.5"
                      fill="var(--ailora-text-muted)"
                    >
                      {p.pt.label.slice(0, 8)}
                    </text>
                  </g>
                ))}
              </>
            );
          })()}
        </svg>
      ) : (
        <div className="space-y-1.5">
          {block.series.map((pt, idx) => {
            const pct = Math.max(
              4,
              Math.min(100, Math.round((Math.max(0, pt.value) / maxVal) * 100)),
            );
            return (
              <div key={`${pt.label}-${idx}`} className="flex items-center gap-2 text-xs">
                <span className="w-20 shrink-0 truncate text-[var(--ailora-text-secondary)]">
                  {pt.label}
                </span>
                <div className="flex-1 h-2.5 rounded-full overflow-hidden bg-[var(--ailora-surface-subtle)]">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${pct}%`,
                      background: 'var(--ailora-accent-seal)',
                    }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right tabular-nums text-[var(--ailora-text-muted)]">
                  {pt.value}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ChatStream({
  threadId,
  messages,
  streamingText,
  turnError,
  copy,
  locale,
  timezone,
  chapterDate,
  highlightedMessageId,
  scrollTarget,
  onScrollTargetHandled,
  onResolveChoice,
  onSubmitDeclarativeAnswer,
  onApproveSlip,
  onDecideCheckpoint,
  onDismissApproval,
  onReissueApproval,
  onSelectThemeFromSlip,
  onDecideProposalSlip,
  onDecideRoutineSetup,
  onDecidePluginCard,
  onOpenAttachment,
  onOpenBoard,
  onReplyToMessage,
  onEditUserMessage,
  onRetryLastTurn,
  onRetryOutboxMessage,
  onEditOutboxMessage,
  onDiscardOutboxMessage,
  onOpenReceipt,
  onInspectBrowserSession,
  onBrowserSessionAction,
}: ChatStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const offerFoldRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const offerFoldTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (offerFoldTimerRef.current !== null) {
        window.clearTimeout(offerFoldTimerRef.current);
        offerFoldTimerRef.current = null;
      }
    },
    [],
  );
  const revealOfferFold = useCallback((messageId: string, open: boolean) => {
    if (!open) return;
    if (offerFoldTimerRef.current !== null) {
      window.clearTimeout(offerFoldTimerRef.current);
    }
    offerFoldTimerRef.current = window.setTimeout(() => {
      offerFoldTimerRef.current = null;
      const fold = offerFoldRefs.current.get(messageId);
      const scroller = fold?.closest<HTMLElement>('.soft-scroll');
      if (!fold || !scroller) return;
      const foldRect = fold.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      if (foldRect.height <= scroller.clientHeight) {
        const bottomOverflow = foldRect.bottom - scrollRect.bottom + 8;
        const topOverflow = scrollRect.top - foldRect.top + 8;
        if (bottomOverflow > 0) scroller.scrollTop += bottomOverflow;
        else if (topOverflow > 0) scroller.scrollTop -= topOverflow;
      } else {
        scroller.scrollTop += foldRect.top - scrollRect.top - 4;
      }
    }, 280);
  }, []);
  const nearBottomRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const prevScrollHeightRef = useRef(0);
  const prevInnerHeightRef = useRef(0);
  const prevClientHeightRef = useRef(0);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [formAnswers, setFormAnswers] = useState<Record<string, Record<string, string | string[]>>>(
    {},
  );
  const [questionSteps, setQuestionSteps] = useState<Record<string, number>>({});
  const [questionDirections, setQuestionDirections] = useState<Record<string, 1 | -1>>({});
  const [otherOpen, setOtherOpen] = useState<Record<string, Record<string, boolean>>>({});
  const [otherDrafts, setOtherDrafts] = useState<Record<string, Record<string, string>>>({});
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [minimizedBrowserIds, setMinimizedBrowserIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [paymentChangeOpenByMsg, setPaymentChangeOpenByMsg] = useState<Record<string, boolean>>({});
  const [paymentChangeDraftByMsg, setPaymentChangeDraftByMsg] = useState<Record<string, string>>(
    {},
  );
  const [paymentStopConfirmByMsg, setPaymentStopConfirmByMsg] = useState<Record<string, boolean>>(
    {},
  );
  const [activeQueueId, setActiveQueueId] = useState<string | null>(null);
  const [slipBusyId, setSlipBusyId] = useState<string | null>(null);
  const [slipErrors, setSlipErrors] = useState<Record<string, string>>({});
  const [slipEndedIds, setSlipEndedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedOfferByMsg, setSelectedOfferByMsg] = useState<Record<string, string>>({});
  const [elicitationDrafts, setElicitationDrafts] = useState<Record<string, ElicitationValues>>({});
  const [lightbox, setLightbox] = useState<LightboxGalleryState | null>(null);
  const [deliveryOverlay, setDeliveryOverlay] = useState<{
    readonly groupId: string;
    readonly items: readonly DeliveryGroupItem[];
  } | null>(null);
  const deliveryOverlayRef = useModalOverlay<HTMLDivElement>(deliveryOverlay !== null, () =>
    setDeliveryOverlay(null),
  );
  const lightboxRef = useModalOverlay<HTMLDivElement>(lightbox !== null, () => setLightbox(null));
  const [selectionActive, setSelectionActive] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [messageMenu, setMessageMenu] = useState<{
    readonly text: string;
    readonly role: 'user' | 'ailora';
    readonly messageId: string;
    readonly x: number;
    readonly y: number;
    readonly items: readonly DeliveryGroupItem[];
    readonly attachments: readonly MessageAttachmentRef[];
    readonly refs: readonly ComposerContextRef[];
    readonly quote?: MessageQuote | null | undefined;
  } | null>(null);
  const [downloadMenu, setDownloadMenu] = useState<{
    readonly messageId: string;
    readonly x: number;
    readonly y: number;
    readonly items: readonly DeliveryGroupItem[];
  } | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [bubbleActionFeedback, setBubbleActionFeedback] = useState<{
    readonly id: string;
    readonly kind: 'copy' | 'reply';
  } | null>(null);
  const bubbleActionTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);

  const markBubbleAction = (id: string, kind: 'copy' | 'reply') => {
    if (bubbleActionTimerRef.current !== null) {
      window.clearTimeout(bubbleActionTimerRef.current);
    }
    setBubbleActionFeedback({ id, kind });
    bubbleActionTimerRef.current = window.setTimeout(
      () => {
        bubbleActionTimerRef.current = null;
        setBubbleActionFeedback(null);
      },
      kind === 'copy' ? 1300 : 650,
    );
  };

  useEffect(
    () => () => {
      if (bubbleActionTimerRef.current !== null) {
        window.clearTimeout(bubbleActionTimerRef.current);
      }
    },
    [],
  );

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  };

  useEffect(() => () => clearLongPress(), []);

  useEffect(() => {
    if (!messageMenu) return;
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target as HTMLElement | null;
      if (target?.closest('.message-menu')) return;
      setMessageMenu(null);
    };
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') setMessageMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [messageMenu]);

  useEffect(() => {
    if (!downloadMenu) return;
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target as HTMLElement | null;
      if (
        target?.closest('.delivery-download-menu') ||
        target?.closest('.bubble-download-trigger')
      ) {
        return;
      }
      setDownloadMenu(null);
      setDownloadError(null);
    };
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        setDownloadMenu(null);
        setDownloadError(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [downloadMenu]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
      setSelectionActive(Boolean(text));
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  useEffect(() => {
    if (!deliveryOverlay) return;
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') setDeliveryOverlay(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deliveryOverlay]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') setLightbox(null);
      if (evt.key === 'ArrowRight' && lightbox.items.length > 1) {
        setLightbox((prev) =>
          prev ? { ...prev, index: (prev.index + 1) % prev.items.length } : null,
        );
      }
      if (evt.key === 'ArrowLeft' && lightbox.items.length > 1) {
        setLightbox((prev) =>
          prev
            ? { ...prev, index: (prev.index - 1 + prev.items.length) % prev.items.length }
            : null,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const waitQueue = useMemo(
    () => buildWaitQueue(messages, nowMs, dismissedIds),
    [messages, nowMs, dismissedIds],
  );
  useEffect(() => {
    if (activeQueueId && waitQueue.some((item) => item.messageId === activeQueueId)) return;
    setActiveQueueId(waitQueue[0]?.messageId ?? null);
  }, [activeQueueId, waitQueue]);
  const activeQueueItem = useMemo(() => {
    if (activeQueueId) {
      const found = waitQueue.find((item) => item.messageId === activeQueueId);
      if (found) return found;
    }
    return waitQueue[0] ?? null;
  }, [activeQueueId, waitQueue]);
  const activeQueueMessageId = activeQueueItem?.messageId ?? null;
  const urgentApproval = useMemo(
    () => findUrgentApproval(waitQueue, activeQueueMessageId, nowMs),
    [activeQueueMessageId, nowMs, waitQueue],
  );
  const waitQueueCount = waitQueue.length;
  const hiddenQueueCount = waitQueue.filter(
    (item) => item.messageId !== activeQueueMessageId,
  ).length;

  const visibleItems = useMemo(() => {
    return messages.filter((msg) => {
      if (dismissedIds.has(msg.id)) return false;
      if (msg.role === 'card') {
        const parsed = parseContentJson(msg.content_json);
        const slip = parsed.slip;
        if (!slip) return false;
        const isQueueSlip =
          (slip.kind === 'approval' && Boolean(slip.approval_id)) ||
          (slip.kind === 'checkpoint' && Boolean(slip.checkpoint_id));
        if (isQueueSlip) return msg.id === activeQueueMessageId;
        if (slip.kind === 'browser_session') {
          if (slip.status === 'ended' || slip.card_state === 'ended') return false;
          return true;
        }
        if (slip.status && slip.status !== 'pending') return false;
        if (slip.expires_at && Date.parse(slip.expires_at) <= nowMs) return false;
        if (
          slip.kind !== 'approval' &&
          slip.kind !== 'proposal' &&
          slip.kind !== 'routine_setup' &&
          slip.kind !== 'plugin_setup' &&
          slip.kind !== 'plugin_component_approval' &&
          normalizeSlipQuestions(slip, copy).length === 0
        ) {
          return false;
        }
      }
      return true;
    });
  }, [messages, dismissedIds, nowMs, copy, activeQueueMessageId]);

  const shouldVirtualize = visibleItems.length > 200;

  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? visibleItems.length : 0,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => {
      const m = visibleItems[index];
      return m ? m.client_mutation_id || m.id : index;
    },
    estimateSize: () => 118,
    gap: 18,
    overscan: 8,
  });

  const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
  const totalVirtualSize = shouldVirtualize ? rowVirtualizer.getTotalSize() : 0;
  const lastVisibleId = visibleItems.at(-1)?.id ?? '';

  const handleScroll = useCallback(() => {
    setMessageMenu(null);
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const heightGrew = el.scrollHeight > prevScrollHeightRef.current + 2;
    const scrolledUp = el.scrollTop < prevScrollTopRef.current - 2;
    prevScrollTopRef.current = el.scrollTop;
    prevScrollHeightRef.current = el.scrollHeight;

    // If DOM height grew at the bottom (e.g. a reply or card landed) while pinned to bottom,
    // keep anchoring nearBottomRef=true so it never prematurely pops "Back to latest".
    if (nearBottomRef.current && heightGrew && !scrolledUp) {
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      setShowScrollDown(false);
      return;
    }

    nearBottomRef.current = distance < 120;
    setShowScrollDown(distance > 160);
  }, []);

  useLayoutEffect(() => {
    nearBottomRef.current = true;
    setShowScrollDown(false);
    const el = scrollRef.current;
    if (!el || scrollTarget) return;
    const snap = () => {
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = el.scrollHeight;
      setShowScrollDown(false);
    };
    snap();
    const rafId = window.requestAnimationFrame(snap);
    const t1 = window.setTimeout(snap, 60);
    const t2 = window.setTimeout(snap, 180);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [threadId, chapterDate, scrollTarget]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || scrollTarget) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = el.scrollHeight;
      setShowScrollDown(false);
    }
  }, [threadId, visibleItems.length, lastVisibleId, totalVirtualSize, streamingText, scrollTarget]);

  useEffect(() => {
    const el = scrollRef.current;
    const inner = contentRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const innerHeight = () => inner?.getBoundingClientRect().height ?? 0;
    prevInnerHeightRef.current = innerHeight();
    prevClientHeightRef.current = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nextInnerHeight = innerHeight();
      const nextClientHeight = el.clientHeight;
      const contentResized = Math.abs(nextInnerHeight - prevInnerHeightRef.current) > 0.5;
      const viewportResized = Math.abs(nextClientHeight - prevClientHeightRef.current) > 0.5;
      prevInnerHeightRef.current = nextInnerHeight;
      prevClientHeightRef.current = nextClientHeight;
      if (!nearBottomRef.current) return;
      // Ignore padding-only chrome changes (for example opening the ribbon) so the reader is not
      // yanked to the bottom; real content or viewport growth still sticks to the bottom.
      if (!contentResized && !viewportResized) return;
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = el.scrollHeight;
      setShowScrollDown(false);
    });
    ro.observe(el);
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowScrollDown(false);
    if (shouldVirtualize && visibleItems.length > 0 && virtualItems.length > 0) {
      rowVirtualizer.scrollToIndex(visibleItems.length - 1, { align: 'end' });
    }
    const snap = () => {
      el.scrollTop = el.scrollHeight;
      setShowScrollDown(false);
    };
    snap();
    window.requestAnimationFrame(() => {
      snap();
      window.setTimeout(snap, 60);
      window.setTimeout(snap, 180);
    });
  }, [rowVirtualizer, shouldVirtualize, virtualItems.length, visibleItems.length]);

  useEffect(() => {
    if (!scrollTarget) return;
    const idx = visibleItems.findIndex((m) => m.id === scrollTarget.id);
    if (idx >= 0) {
      const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
      if (shouldVirtualize) {
        rowVirtualizer.scrollToIndex(idx, { align: 'center', behavior });
      }
      const t1 = window.setTimeout(() => {
        const node = scrollRef.current?.querySelector(`[data-message-id="${scrollTarget.id}"]`);
        node?.scrollIntoView?.({ block: 'center', behavior });
      }, 60);
      const t2 = window.setTimeout(() => {
        onScrollTargetHandled?.();
      }, 350);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }
    const tClear = window.setTimeout(() => {
      onScrollTargetHandled?.();
    }, 350);
    return () => {
      window.clearTimeout(tClear);
    };
  }, [onScrollTargetHandled, rowVirtualizer, scrollTarget, shouldVirtualize, visibleItems]);

  const dismissSoon = (msgId: string) => {
    setDismissedIds((prev) => new Set([...prev, msgId]));
  };

  const getDayKey = useCallback(
    (iso: string): string => {
      try {
        return new Intl.DateTimeFormat('en-CA', {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          timeZone: timezone || undefined,
        }).format(new Date(iso));
      } catch {
        return iso.slice(0, 10);
      }
    },
    [timezone],
  );

  const formatDayLabel = useCallback(
    (iso: string): string => {
      try {
        return new Intl.DateTimeFormat(locale, {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          timeZone: timezone || undefined,
        }).format(new Date(iso));
      } catch {
        return iso.slice(0, 10);
      }
    },
    [locale, timezone],
  );

  const openingIso = visibleItems[0]?.created_at ?? chapterDate;
  const openingDayKey = useMemo(() => getDayKey(openingIso), [getDayKey, openingIso]);
  const formattedChapter = useMemo(() => formatDayLabel(openingIso), [formatDayLabel, openingIso]);

  const usePlainFallback =
    !shouldVirtualize || (virtualItems.length === 0 && visibleItems.length > 0);

  const renderContentBlock = (
    block: ContentBlock,
    idx: number,
    msg: MessageRecord,
    parsed: ParsedDialogueOrSlip,
  ) => {
    switch (block.type) {
      case 'text':
        return <div key={`blk-${idx}`}>{renderLiteraryMarkdown(block.text)}</div>;
      case 'image':
        return (
          <figure key={`blk-${idx}`} className="content-block-figure">
            <button
              type="button"
              onClick={() =>
                setLightbox({
                  items: [
                    {
                      url: block.url,
                      ...(block.alt ? { label: block.alt } : {}),
                      ...(block.caption ? { caption: block.caption } : {}),
                    },
                  ],
                  index: 0,
                })
              }
              className="border-0 bg-transparent p-0 cursor-pointer block rounded-2xl overflow-hidden"
            >
              <img
                src={block.url}
                alt={block.alt ?? block.caption ?? copy.chat.companionArtworkAlt}
                width={640}
                height={480}
                loading="lazy"
                decoding="async"
                className="w-auto h-auto max-h-72 max-w-full rounded-2xl object-cover block"
              />
            </button>
            {block.caption ? (
              <figcaption className="mt-1.5 text-xs text-[var(--ailora-text-muted)]">
                {block.caption}
              </figcaption>
            ) : null}
          </figure>
        );
      case 'gallery': {
        const reducedMotion = prefersReducedMotion();
        return (
          <div key={`blk-${idx}`} className="content-block-gallery-wrap">
            {block.title ? (
              <div className="ailora-serif text-sm font-medium mb-2 text-[var(--ailora-text-primary)]">
                {block.title}
              </div>
            ) : null}
            <div className="content-block-gallery">
              {block.images.map((img, iIdx) => {
                const videoUrl = (img as { video_url?: string | undefined }).video_url;
                return (
                  <button
                    key={`${img.url}-${iIdx}`}
                    type="button"
                    onClick={() =>
                      setLightbox({
                        items: block.images.map((it) => {
                          const vUrl = (it as { video_url?: string | undefined }).video_url;
                          return {
                            url: it.url,
                            ...(vUrl ? { video_url: vUrl } : {}),
                            ...(it.label ? { label: it.label } : {}),
                            ...(it.caption ? { caption: it.caption } : {}),
                          };
                        }),
                        index: iIdx,
                      })
                    }
                    className="content-block-gallery-tile"
                  >
                    {videoUrl && !reducedMotion ? (
                      <video
                        src={videoUrl}
                        poster={img.url}
                        preload="metadata"
                        muted
                        loop
                        autoPlay
                        playsInline
                        aria-label={
                          img.caption ??
                          img.label ??
                          formatChatCopy(copy.chat.galleryStateAlt, { index: iIdx + 1 })
                        }
                        className="w-full aspect-square object-cover rounded-xl block"
                      />
                    ) : (
                      <img
                        src={img.url}
                        alt={
                          img.caption ??
                          img.label ??
                          formatChatCopy(copy.chat.galleryImageAlt, { index: iIdx + 1 })
                        }
                        width={400}
                        height={400}
                        loading="lazy"
                        decoding="async"
                        className="w-full aspect-square object-cover rounded-xl block"
                      />
                    )}
                    {img.label ? (
                      <span className="mt-1.5 block text-xs font-medium text-[var(--ailora-text-secondary)] truncate">
                        {img.label}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      case 'video':
        return (
          <figure key={`blk-${idx}`} className="content-block-figure">
            <video
              controls
              preload="metadata"
              poster={block.poster_url}
              src={block.url}
              className="w-full max-h-72 rounded-2xl bg-black/5"
            />
            {block.caption ? (
              <figcaption className="mt-1.5 text-xs text-[var(--ailora-text-muted)]">
                {block.caption}
              </figcaption>
            ) : null}
          </figure>
        );
      case 'audio':
        return (
          <div key={`blk-${idx}`} className="content-block-card">
            <div className="flex items-center gap-2 text-xs font-medium mb-2 text-[var(--ailora-text-secondary)]">
              <Volume2 size={16} aria-hidden="true" />
              <span>{block.title ?? copy.chat.audioNoteFallback}</span>
            </div>
            <audio controls src={block.url} className="w-full" />
          </div>
        );
      case 'file': {
        return (
          <InlineStreamFileCard
            key={`blk-${idx}`}
            title={block.title}
            mimeType={block.mime_type}
            bytes={block.bytes}
            summary={block.summary}
            libraryItemId={block.library_item_id}
            url={block.url}
            locale={locale}
            onOpenAttachment={onOpenAttachment}
            onOpenImageLightbox={(imgUrl, label) =>
              setLightbox({ items: [{ url: imgUrl, label }], index: 0 })
            }
          />
        );
      }
      case 'delivery_group': {
        const allItems = block.items;
        const previewItems = allItems.length > 3 ? allItems.slice(0, 3) : allItems;
        const previewGroups = groupDeliveryItemsByWorker(previewItems);
        const showWorkerHeaders = previewGroups.length > 1;
        const renderCard = (item: DeliveryGroupItem, keySuffix: string) => (
          <InlineStreamFileCard
            key={`${item.library_item_id}-${keySuffix}`}
            title={item.title}
            mimeType={item.mime_type ?? ''}
            bytes={item.bytes}
            libraryItemId={item.library_item_id}
            locale={locale}
            onOpenAttachment={onOpenAttachment}
            onOpenImageLightbox={(imgUrl, label) =>
              setLightbox({ items: [{ url: imgUrl, label }], index: 0 })
            }
          />
        );
        return (
          <div
            key={`blk-${idx}`}
            className="delivery-group"
            data-group-id={block.group_id}
            data-total={allItems.length}
            data-acceptance-status={block.acceptance_status}
          >
            {block.acceptance_status === 'env_unavailable' ? (
              <div className="delivery-group-pending" role="note">
                <AlertCircle size={14} aria-hidden="true" />
                <span>{copy.chat.pendingCheckBadge}</span>
              </div>
            ) : null}
            {previewGroups.map((group, groupIdx) => (
              <section
                key={`${group.label || 'root'}-${groupIdx}`}
                className="delivery-group-section"
              >
                {showWorkerHeaders ? (
                  <div className="delivery-group-worker-label">{group.label || 'Ailora'}</div>
                ) : null}
                <div className="delivery-group-grid" data-count={group.items.length}>
                  {group.items.map((item, itemIdx) =>
                    renderCard(item, `preview-${groupIdx}-${itemIdx}`),
                  )}
                </div>
              </section>
            ))}
            {allItems.length > 3 ? (
              <button
                type="button"
                className="delivery-group-more-btn"
                onClick={() => setDeliveryOverlay({ groupId: block.group_id, items: allItems })}
              >
                {formatChatCopy(copy.chat.deliveryMore, { count: allItems.length - 3 })}
              </button>
            ) : null}
          </div>
        );
      }
      case 'board_preview':
        return (
          <BoardPreviewCard
            key={`blk-${idx}`}
            block={block}
            locale={locale}
            onOpenBoard={onOpenBoard}
          />
        );
      case 'comparison_table':
      case 'slider':
      case 'rating': {
        const parsedBlock = DeclarativeUiComponentSchema.safeParse(block);
        if (!parsedBlock.success) return null;
        const rawAnswer = parsed.blockAnswers?.[parsedBlock.data.id];
        const parsedAnswer =
          rawAnswer === undefined ? null : DeclarativeAnswerRecordSchema.safeParse(rawAnswer);
        const existingAnswer =
          parsedAnswer?.success &&
          parsedAnswer.data.block_id === parsedBlock.data.id &&
          parsedAnswer.data.type === parsedBlock.data.type &&
          validateDeclarativeAnswer(parsedBlock.data, parsedAnswer.data).ok
            ? parsedAnswer.data
            : undefined;
        return (
          <DeclarativeBlockCard
            key={`blk-${idx}`}
            block={parsedBlock.data}
            existingAnswer={existingAnswer}
            copy={copy.chat}
            locale={locale}
            onSubmit={
              onSubmitDeclarativeAnswer
                ? (payload) => onSubmitDeclarativeAnswer(msg.id, parsedBlock.data.id, payload)
                : undefined
            }
          />
        );
      }
      case 'table':
        return (
          <div key={`blk-${idx}`} className="content-block-card overflow-x-auto">
            {block.title ? (
              <div className="ailora-serif text-sm font-medium mb-2 text-[var(--ailora-text-primary)]">
                {block.title}
              </div>
            ) : null}
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-[var(--ailora-border-strong)]">
                  {block.headers.map((h, hIdx) => (
                    <th
                      key={`th-${hIdx}`}
                      className="text-left py-1.5 px-2 font-medium text-[var(--ailora-text-secondary)]"
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr
                    key={`tr-${rIdx}`}
                    className="border-b border-[var(--ailora-border-subtle)] last:border-0"
                  >
                    {row.map((cell, cIdx) => (
                      <td
                        key={`td-${rIdx}-${cIdx}`}
                        className="py-1.5 px-2 text-[var(--ailora-text-primary)]"
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'chart':
        return <div key={`blk-${idx}`}>{renderChartBlock(block)}</div>;
      case 'citation': {
        const safeHref = isSafeHttpOrRelativeUrl(block.source_uri);
        return (
          <div key={`blk-${idx}`} className="content-block-citation">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--ailora-text-primary)] truncate">
                {block.title}
              </span>
              {safeHref ? (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs shrink-0 text-[var(--ailora-accent-seal)] no-underline"
                >
                  <ExternalLink size={16} aria-hidden="true" />
                </a>
              ) : null}
            </div>
            {block.snippet ? (
              <p className="mt-1 text-xs text-[var(--ailora-text-secondary)] line-clamp-2">
                {block.snippet}
              </p>
            ) : null}
          </div>
        );
      }
      default:
        return null;
    }
  };

  const renderQuestionCard = (
    msg: MessageRecord,
    slip: EphemeralSlipPayload,
  ): { readonly body: React.ReactNode; readonly footer: React.ReactNode } => {
    const questions = normalizeSlipQuestions(slip, copy);
    const msgAnswers = formAnswers[msg.id] ?? {};
    const msgOtherOpen = otherOpen[msg.id] ?? {};
    const msgOtherDrafts = otherDrafts[msg.id] ?? {};
    const quickHint = <span className="slip-card-hint">{copy.chat.quickHintShort}</span>;

    // Fast path: 1 theme picker -> single click resolves cleanly
    if (questions.length === 1 && questions[0]!.kind === 'theme') {
      const q = questions[0]!;
      return {
        body: (
          <div className="slip-option-grid" role="group" aria-label={q.prompt}>
            {(q.options ?? []).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="slip-option-btn slip-theme-option"
                onClick={() => {
                  dismissSoon(msg.id);
                  onSelectThemeFromSlip(msg.id, opt.id as ThemeId);
                }}
              >
                {opt.preview_color ? (
                  <span
                    className="slip-theme-dot"
                    style={{ background: opt.preview_color }}
                    aria-hidden="true"
                  />
                ) : null}
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        ),
        footer: quickHint,
      };
    }

    // Fast path: 1 single_select question without "其他" open -> single tap sends cleanly
    if (questions.length === 1 && questions[0]!.kind === 'single_select') {
      const q = questions[0]!;
      const isOther = Boolean(msgOtherOpen[q.id]);
      const otherVal = msgOtherDrafts[q.id] ?? '';
      return {
        body: (
          <Questionnaire>
            <QuestionnaireItem>
              <QuestionnaireChoices role="group" aria-label={q.prompt}>
                {(q.options ?? []).map((opt) => (
                  <QuestionnaireChoice
                    key={opt.id}
                    type="radio"
                    name={`q-${msg.id}-${q.id}`}
                    value={opt.id}
                    checked={false}
                    onCheckedChange={() => {
                      dismissSoon(msg.id);
                      onResolveChoice(msg.id, opt.label, [opt.id], { [q.id]: opt.id });
                    }}
                  >
                    {opt.label}
                  </QuestionnaireChoice>
                ))}
                <QuestionnaireChoice
                  type="radio"
                  name={`q-${msg.id}-${q.id}`}
                  value="__other__"
                  checked={isOther}
                  onCheckedChange={() =>
                    setOtherOpen((prev) => ({
                      ...prev,
                      [msg.id]: { ...prev[msg.id], [q.id]: !isOther },
                    }))
                  }
                >
                  {copy.chat.somethingElse}
                </QuestionnaireChoice>
              </QuestionnaireChoices>
            </QuestionnaireItem>
            {isOther ? (
              <div className="flex items-center gap-2">
                <QuestionnaireInput
                  type="text"
                  value={otherVal}
                  aria-label={copy.fieldCustomOptionLabel}
                  onChange={(e) =>
                    setOtherDrafts((prev) => ({
                      ...prev,
                      [msg.id]: { ...prev[msg.id], [q.id]: e.target.value },
                    }))
                  }
                  placeholder={copy.chat.customOptionPlaceholderShort}
                />
                <QuestionnaireSubmit
                  disabled={!otherVal.trim()}
                  onClick={() => {
                    const clean = otherVal.trim();
                    if (!clean) return;
                    dismissSoon(msg.id);
                    onResolveChoice(msg.id, clean, ['__other__'], { [q.id]: clean });
                  }}
                >
                  {copy.composerSend}
                </QuestionnaireSubmit>
              </div>
            ) : null}
          </Questionnaire>
        ),
        footer: quickHint,
      };
    }

    // Unified Multi-Question / Multi-Select / Form Slip
    const allRequiredAnswered = questions.every((q) => {
      if (!q.required) return true;
      const ans = msgAnswers[q.id];
      const otherTextVal = (msgOtherDrafts[q.id] ?? '').trim();
      if (q.kind === 'multi_select') {
        return (
          (Array.isArray(ans) && ans.length > 0) ||
          (Boolean(msgOtherOpen[q.id]) && Boolean(otherTextVal))
        );
      }
      if (q.kind === 'text') {
        return typeof ans === 'string' && ans.trim().length > 0;
      }
      return (
        (typeof ans === 'string' && ans.trim().length > 0) ||
        (Boolean(msgOtherOpen[q.id]) && Boolean(otherTextVal))
      );
    });

    const handleSubmitForm = () => {
      const finalAnswers: Record<string, string | string[]> = {};
      const flatSelected: string[] = [];
      const summaryParts: string[] = [];

      for (const q of questions) {
        const cur = msgAnswers[q.id];
        const customText = msgOtherOpen[q.id] ? (msgOtherDrafts[q.id] ?? '').trim() : '';

        if (q.kind === 'multi_select') {
          const pickedIds = Array.isArray(cur) ? cur : [];
          const pickedLabels = (q.options ?? [])
            .filter((o) => pickedIds.includes(o.id))
            .map((o) => o.label);
          if (customText) pickedLabels.push(customText);
          const vals = customText ? [...pickedIds, customText] : [...pickedIds];
          finalAnswers[q.id] = vals;
          flatSelected.push(...vals);
          if (pickedLabels.length > 0)
            summaryParts.push(pickedLabels.join(copy.chat.listSeparator));
        } else if (q.kind === 'text') {
          const txt = typeof cur === 'string' ? cur.trim() : '';
          if (txt) {
            finalAnswers[q.id] = txt;
            summaryParts.push(txt);
          }
        } else {
          const chosenId = customText ? '__other__' : typeof cur === 'string' ? cur : '';
          const matchedOpt = (q.options ?? []).find((o) => o.id === chosenId);
          const display = customText || matchedOpt?.label || chosenId;
          if (display) {
            finalAnswers[q.id] = customText || chosenId;
            if (chosenId) flatSelected.push(chosenId);
            summaryParts.push(display);
          }
        }
      }

      const finalSummary = summaryParts.join(' · ') || copy.chat.confirmedFallback;
      dismissSoon(msg.id);
      onResolveChoice(msg.id, finalSummary, flatSelected, finalAnswers);
    };

    const isQuestionAnswered = (q: (typeof questions)[number]): boolean => {
      const ans = msgAnswers[q.id];
      const otherTextVal = (msgOtherDrafts[q.id] ?? '').trim();
      if (q.kind === 'multi_select') {
        return (
          (Array.isArray(ans) && ans.length > 0) ||
          (Boolean(msgOtherOpen[q.id]) && Boolean(otherTextVal))
        );
      }
      if (q.kind === 'text') {
        return typeof ans === 'string' && ans.trim().length > 0;
      }
      return (
        (typeof ans === 'string' && ans.trim().length > 0) ||
        (Boolean(msgOtherOpen[q.id]) && Boolean(otherTextVal))
      );
    };
    const isMultiStep = questions.length > 1;
    const rawStep = questionSteps[msg.id] ?? 0;
    const stepIndex = Math.max(0, Math.min(rawStep, Math.max(0, questions.length - 1)));
    const stepDir = questionDirections[msg.id] ?? 1;
    const currentQuestion = questions[stepIndex]!;
    const isLastStep = stepIndex >= questions.length - 1;
    const currentStepValid = !currentQuestion.required || isQuestionAnswered(currentQuestion);
    const goToStep = (nextIdx: number) => {
      const clamped = Math.max(0, Math.min(nextIdx, questions.length - 1));
      setQuestionDirections((prev) => ({
        ...prev,
        [msg.id]: clamped >= stepIndex ? 1 : -1,
      }));
      setQuestionSteps((prev) => ({ ...prev, [msg.id]: clamped }));
    };

    const reducedMotion = prefersReducedMotion();
    const visibleQuestions = isMultiStep
      ? [{ q: currentQuestion, qIdx: stepIndex }]
      : questions.map((q, qIdx) => ({ q, qIdx }));
    const progressPct = questions.length > 0 ? ((stepIndex + 1) / questions.length) * 100 : 100;

    return {
      body: (
        <Questionnaire>
          {isMultiStep ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <QuestionnaireProgress>
                  {stepIndex + 1} / {questions.length}
                </QuestionnaireProgress>
                <div className="flex items-center gap-1" aria-hidden="true">
                  {questions.map((pq, pIdx) => (
                    <span
                      key={pq.id}
                      className="h-1.5 rounded-full transition-all duration-200"
                      style={{
                        width: pIdx === stepIndex ? 18 : 6,
                        background:
                          pIdx === stepIndex
                            ? 'var(--ailora-text-primary)'
                            : pIdx < stepIndex
                              ? 'color-mix(in srgb, var(--ailora-text-primary) 42%, transparent)'
                              : 'var(--ailora-border-strong)',
                      }}
                    />
                  ))}
                </div>
              </div>
              <div
                className="h-[2px] w-full overflow-hidden rounded-full"
                style={{ background: 'var(--ailora-border-subtle)' }}
                aria-hidden="true"
              >
                <div
                  className="h-full rounded-full transition-all duration-250"
                  style={{
                    width: `${progressPct}%`,
                    background: 'var(--ailora-text-primary)',
                  }}
                />
              </div>
            </div>
          ) : null}
          <AnimatePresence mode="wait" initial={false}>
            <m.div
              key={isMultiStep ? `${msg.id}-step-${currentQuestion.id}` : `${msg.id}-all`}
              initial={reducedMotion ? false : { opacity: 0, x: isMultiStep ? stepDir * 24 : 0 }}
              animate={{ opacity: 1, x: 0 }}
              exit={
                reducedMotion ? { opacity: 0 } : { opacity: 0, x: isMultiStep ? stepDir * -24 : 0 }
              }
              transition={{ duration: reducedMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="w-full min-w-0"
            >
              {visibleQuestions.map(({ q, qIdx }) => {
                const curVal = msgAnswers[q.id];
                const isOther = Boolean(msgOtherOpen[q.id]);
                const otherVal = msgOtherDrafts[q.id] ?? '';
                const showPromptHeader = isMultiStep || q.prompt !== slip.prompt;
                return (
                  <QuestionnaireItem key={q.id}>
                    {showPromptHeader ? (
                      <QuestionnaireTitle className="text-sm">
                        {isMultiStep ? `${qIdx + 1}. ` : ''}
                        {q.prompt}
                      </QuestionnaireTitle>
                    ) : null}

                    {q.kind === 'text' ? (
                      <QuestionnaireInput
                        type="text"
                        value={typeof curVal === 'string' ? curVal : ''}
                        aria-label={q.prompt || copy.fieldAnswerLabel}
                        onChange={(e) =>
                          setFormAnswers((prev) => ({
                            ...prev,
                            [msg.id]: { ...prev[msg.id], [q.id]: e.target.value },
                          }))
                        }
                        placeholder={q.placeholder ?? copy.chat.answerPlaceholder}
                      />
                    ) : (
                      <div className="space-y-2">
                        <QuestionnaireChoices>
                          {(q.options ?? []).map((opt) => {
                            const active =
                              q.kind === 'multi_select'
                                ? Array.isArray(curVal) && curVal.includes(opt.id)
                                : curVal === opt.id && !isOther;
                            return (
                              <QuestionnaireChoice
                                key={opt.id}
                                type={q.kind === 'multi_select' ? 'checkbox' : 'radio'}
                                name={`q-${msg.id}-${q.id}`}
                                value={opt.id}
                                checked={active}
                                onCheckedChange={() => {
                                  if (q.kind === 'multi_select') {
                                    const prevArr = Array.isArray(curVal) ? curVal : [];
                                    const nextArr = prevArr.includes(opt.id)
                                      ? prevArr.filter((x) => x !== opt.id)
                                      : [...prevArr, opt.id];
                                    setFormAnswers((prev) => ({
                                      ...prev,
                                      [msg.id]: { ...prev[msg.id], [q.id]: nextArr },
                                    }));
                                  } else {
                                    setOtherOpen((prev) => ({
                                      ...prev,
                                      [msg.id]: { ...prev[msg.id], [q.id]: false },
                                    }));
                                    setFormAnswers((prev) => ({
                                      ...prev,
                                      [msg.id]: { ...prev[msg.id], [q.id]: opt.id },
                                    }));
                                  }
                                }}
                              >
                                <span className="inline-flex items-center gap-2">
                                  {opt.preview_color ? (
                                    <span
                                      className="slip-theme-dot"
                                      style={{ background: opt.preview_color }}
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  <span>{opt.label}</span>
                                </span>
                              </QuestionnaireChoice>
                            );
                          })}
                          {q.kind !== 'theme' ? (
                            <QuestionnaireChoice
                              type={q.kind === 'multi_select' ? 'checkbox' : 'radio'}
                              name={`q-${msg.id}-${q.id}`}
                              value="__other__"
                              checked={isOther}
                              onCheckedChange={() =>
                                setOtherOpen((prev) => ({
                                  ...prev,
                                  [msg.id]: { ...prev[msg.id], [q.id]: !isOther },
                                }))
                              }
                            >
                              {copy.chat.somethingElse}
                            </QuestionnaireChoice>
                          ) : null}
                        </QuestionnaireChoices>
                        {isOther ? (
                          <QuestionnaireInput
                            type="text"
                            value={otherVal}
                            aria-label={copy.fieldCustomOptionLabel}
                            onChange={(e) =>
                              setOtherDrafts((prev) => ({
                                ...prev,
                                [msg.id]: { ...prev[msg.id], [q.id]: e.target.value },
                              }))
                            }
                            placeholder={copy.chat.customOptionPlaceholder}
                          />
                        ) : null}
                      </div>
                    )}
                  </QuestionnaireItem>
                );
              })}
            </m.div>
          </AnimatePresence>
        </Questionnaire>
      ),
      footer: isMultiStep ? (
        <QuestionnaireActions>
          <QuestionnairePrevious disabled={stepIndex === 0} onClick={() => goToStep(stepIndex - 1)}>
            {copy.chat.quizPrevious}
          </QuestionnairePrevious>
          {!currentQuestion.required && !isLastStep ? (
            <QuestionnaireSkip onClick={() => goToStep(stepIndex + 1)}>
              {copy.chat.quizSkip}
            </QuestionnaireSkip>
          ) : null}
          {!isLastStep ? (
            <QuestionnaireNext disabled={!currentStepValid} onClick={() => goToStep(stepIndex + 1)}>
              {copy.chat.quizNext}
            </QuestionnaireNext>
          ) : (
            <QuestionnaireSubmit disabled={!allRequiredAnswered} onClick={handleSubmitForm}>
              {copy.composerSend}
            </QuestionnaireSubmit>
          )}
        </QuestionnaireActions>
      ) : (
        <QuestionnaireActions>
          <QuestionnaireSubmit disabled={!allRequiredAnswered} onClick={handleSubmitForm}>
            {copy.composerSend}
          </QuestionnaireSubmit>
        </QuestionnaireActions>
      ),
    };
  };

  const openMessageMenu = (msg: MessageRecord, parsed: ParsedDialogueOrSlip, anchor: DOMRect) => {
    const items = collectDeliveryItems(parsed.blocks ?? []);
    const text = (parsed.text ?? '').trim();
    if ((!text && items.length === 0) || (msg.role !== 'user' && msg.role !== 'ailora')) return;
    const width = 180;
    const hasReceipt = msg.role === 'ailora' && !msg.id.startsWith('local_');
    const hasEditResend = msg.role === 'user' && Boolean(onEditUserMessage);
    const height =
      (items.length > 0 ? 148 : 100) + (hasReceipt ? 48 : 0) + (hasEditResend ? 48 : 0);
    const x = Math.min(
      Math.max(8, anchor.left + anchor.width / 2 - width / 2),
      window.innerWidth - width - 8,
    );
    const below = anchor.bottom + 6;
    const y =
      below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 6);
    setMessageMenu({
      text,
      role: msg.role,
      messageId: msg.id,
      x,
      y,
      items,
      attachments: parsed.attachments ?? [],
      refs: parsed.refs ?? [],
      quote: parsed.quote ?? null,
    });
  };

  const clearSlipError = (msgId: string) => {
    setSlipErrors((prev) => {
      if (!(msgId in prev)) return prev;
      const next = { ...prev };
      delete next[msgId];
      return next;
    });
  };

  const runSlipAction = async (msgId: string, action: () => Promise<void> | void) => {
    if (slipBusyId) return;
    setSlipBusyId(msgId);
    clearSlipError(msgId);
    try {
      await action();
      dismissSoon(msgId);
    } catch (err) {
      if (err instanceof ApiRequestError && err.details['run_ended'] === true) {
        setSlipEndedIds((prev) => (prev.has(msgId) ? prev : new Set([...prev, msgId])));
      }
      setSlipErrors((prev) => ({ ...prev, [msgId]: formatLocalizedError(err, locale) }));
    } finally {
      setSlipBusyId(null);
    }
  };

  const handleApprovalSlip = (
    msgId: string,
    approvalId: string,
    decision: 'approved' | 'denied' | 'changes_requested',
    scope: 'once',
    options?: {
      readonly comment?: string | undefined;
      readonly rememberOfferId?: string | undefined;
      readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
    },
  ) => {
    void runSlipAction(msgId, () => onApproveSlip(msgId, approvalId, decision, scope, options));
  };

  const handleCheckpointSlip = (
    msgId: string,
    checkpointId: string,
    decision: 'approved' | 'changes_requested' | 'rejected',
    comment?: string,
  ) => {
    if (!onDecideCheckpoint) {
      setSlipErrors((prev) => ({
        ...prev,
        [msgId]: copy.chat.checkpointUnavailable,
      }));
      return;
    }
    void runSlipAction(msgId, () => onDecideCheckpoint(msgId, checkpointId, decision, comment));
  };

  const handleDismissSlip = (msgId: string, approvalId: string) => {
    if (!onDismissApproval) return;
    void runSlipAction(msgId, () => onDismissApproval(msgId, approvalId));
  };

  const handleReissueSlip = (msgId: string, approvalId: string) => {
    if (!onReissueApproval) return;
    void runSlipAction(msgId, () => onReissueApproval(msgId, approvalId));
  };

  const handlePluginCardSlip = (msgId: string, cardId: string, decision: 'confirm' | 'cancel') => {
    if (!onDecidePluginCard) {
      setSlipErrors((prev) => ({
        ...prev,
        [msgId]: copy.chat.pluginCardUnavailable,
      }));
      return;
    }
    void runSlipAction(msgId, () => onDecidePluginCard(msgId, cardId, decision));
  };

  const renderRow = (msg: MessageRecord, index: number, absoluteTop?: number) => {
    const parsed = parseContentJson(msg.content_json);
    const prevMsg = index > 0 ? visibleItems[index - 1] : undefined;
    const prevDayKey = prevMsg ? getDayKey(prevMsg.created_at) : openingDayKey;
    const currentDayKey = getDayKey(msg.created_at);
    const dayDividerLabel = currentDayKey !== prevDayKey ? formatDayLabel(msg.created_at) : null;
    const dayDivider = dayDividerLabel ? (
      <div
        className="chat-day-divider"
        data-testid="chat-day-divider"
        data-day={currentDayKey}
        role="separator"
        aria-label={dayDividerLabel}
      >
        <span className="ailora-serif">{dayDividerLabel}</span>
      </div>
    ) : null;
    const wrapperStyle: React.CSSProperties =
      absoluteTop === undefined
        ? {}
        : {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            transform: `translateY(${absoluteTop}px)`,
          };

    if (msg.role === 'card' && parsed.slip) {
      const slip = parsed.slip;
      const highlightStyle =
        highlightedMessageId === msg.id
          ? { boxShadow: '0 0 0 2.5px var(--ailora-accent-seal)' }
          : undefined;
      const wrapSlipRow = (node: React.ReactNode) => (
        <div
          key={msg.id}
          data-index={index}
          data-message-id={msg.id}
          ref={absoluteTop === undefined ? undefined : rowVirtualizer.measureElement}
          style={wrapperStyle}
        >
          {dayDivider}
          {node}
        </div>
      );
      const renderSlip = (opts: {
        readonly eyebrow: string;
        readonly title: string;
        readonly body: React.ReactNode;
        readonly footer?: React.ReactNode | undefined;
        readonly headerAction?: React.ReactNode | undefined;
        readonly isQuestionnaire?: boolean | undefined;
        readonly isOfferSlip?: boolean | undefined;
      }) => (
        <div
          className="ephemeral-slip slip-card"
          data-slip-kind={slip.kind}
          data-questionnaire={opts.isQuestionnaire ? 'true' : undefined}
          data-offer-slip={opts.isOfferSlip ? 'true' : undefined}
          style={highlightStyle}
        >
          <div className="slip-card-header">
            <div className="slip-card-heading">
              <span className="slip-card-eyebrow">{opts.eyebrow}</span>
              <div className="slip-card-title ailora-serif">{opts.title}</div>
            </div>
            {opts.headerAction ?? null}
          </div>
          <SoftScrollArea shellClassName="slip-card-body-shell" className="slip-card-body">
            {opts.body}
          </SoftScrollArea>
          {opts.footer ? <div className="slip-card-footer">{opts.footer}</div> : null}
        </div>
      );

      if (slip.kind === 'browser_session') {
        if (slip.status === 'ended' || slip.card_state === 'ended' || dismissedIds.has(msg.id)) {
          return <div key={msg.id} data-message-id={msg.id} style={{ display: 'none' }} />;
        }
        const sessionId = slip.session_id;
        const cardStateLabel =
          slip.card_state === 'waiting_for_you'
            ? copy.browserWaiting
            : slip.card_state === 'paused'
              ? copy.browserPaused
              : copy.browserBrowsing;
        if (minimizedBrowserIds.has(msg.id)) {
          return wrapSlipRow(
            <div
              className="browser-minimized-chip"
              data-testid="browser-session-minimized"
              data-session-id={sessionId ?? ''}
            >
              <span className="truncate font-medium">
                {slip.title || slip.site || copy.browserDialogTitle}
              </span>
              <span style={{ color: 'var(--ailora-text-muted)' }}>· {cardStateLabel}</span>
              <span className="browser-minimized-actions">
                {sessionId && onInspectBrowserSession ? (
                  <button
                    type="button"
                    className="browser-minimized-btn"
                    onClick={() => onInspectBrowserSession(sessionId)}
                  >
                    {copy.browserView}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="browser-minimized-btn"
                  onClick={() =>
                    setMinimizedBrowserIds((prev) => {
                      const next = new Set(prev);
                      next.delete(msg.id);
                      return next;
                    })
                  }
                >
                  {copy.browserExpand}
                </button>
              </span>
            </div>,
          );
        }
        return wrapSlipRow(
          renderSlip({
            eyebrow: copy.chat.eyebrowBrowser,
            title: slip.title || slip.site || copy.browserDialogTitle,
            headerAction: (
              <Tooltip label={copy.browserDismiss}>
                <button
                  type="button"
                  className="icon-btn slip-card-close"
                  aria-label={copy.browserDismiss}
                  onClick={() => setMinimizedBrowserIds((prev) => new Set([...prev, msg.id]))}
                >
                  <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
                </button>
              </Tooltip>
            ),
            body: (
              <div className="slip-detail-list">
                <div className="slip-detail-row">
                  <span className="slip-detail-label">{copy.chat.labelPage}</span>
                  <span className="slip-detail-value">{slip.site || slip.url || '—'}</span>
                </div>
                <div className="slip-detail-row">
                  <span className="slip-detail-label">{copy.chat.labelState}</span>
                  <span className="slip-detail-value">{cardStateLabel}</span>
                </div>
                {slip.url ? (
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">{copy.chat.labelAddress}</span>
                    <span className="slip-detail-value slip-detail-url">{slip.url}</span>
                  </div>
                ) : null}
              </div>
            ),
            footer: sessionId ? (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-secondary"
                  onClick={() => onInspectBrowserSession?.(sessionId)}
                >
                  {copy.browserView}
                </button>
                {slip.card_state === 'waiting_for_you' ? (
                  <button
                    type="button"
                    className="slip-btn slip-btn-primary"
                    onClick={() => onBrowserSessionAction?.(sessionId, 'handback')}
                  >
                    {copy.browserHandback}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="slip-btn slip-btn-primary"
                    onClick={() => onBrowserSessionAction?.(sessionId, 'takeover')}
                  >
                    {copy.browserTakeover}
                  </button>
                )}
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  onClick={() => {
                    dismissSoon(msg.id);
                    onBrowserSessionAction?.(sessionId, 'stop');
                  }}
                >
                  {copy.browserStop}
                </button>
              </>
            ) : undefined,
          }),
        );
      }

      if (slip.kind === 'proposal' && slip.proposal_id) {
        const digestLines = (slip.diff_md ?? '')
          .split('\n')
          .filter((line) => line.startsWith('+') || line.startsWith('-'))
          .filter((line) => !line.startsWith('+++') && !line.startsWith('---'))
          .slice(0, 24);
        return wrapSlipRow(
          renderSlip({
            eyebrow: copy.chat.eyebrowManuscript,
            title: slip.title || copy.chat.proposalSlipFallbackTitle,
            body: (
              <div className="space-y-3">
                {slip.prompt ? <p className="slip-lead-text">{slip.prompt}</p> : null}
                {digestLines.length > 0 ? (
                  <details className="slip-diff-details">
                    <summary>{copy.chat.proposalSeeChange}</summary>
                    <pre className="slip-diff-pre">{digestLines.join('\n')}</pre>
                  </details>
                ) : null}
              </div>
            ),
            footer: (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  onClick={() => {
                    dismissSoon(msg.id);
                    void onDecideProposalSlip?.(msg.id, slip.proposal_id!, 'approve');
                  }}
                >
                  {copy.chat.proposalWriteIn}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  onClick={() => {
                    dismissSoon(msg.id);
                    void onDecideProposalSlip?.(msg.id, slip.proposal_id!, 'reject');
                  }}
                >
                  {copy.chat.proposalSlipKeep}
                </button>
              </>
            ),
          }),
        );
      }

      if (slip.kind === 'routine_setup') {
        const offers = slip.autonomy_offers ?? [];
        if (offers.length > 0) {
          return wrapSlipRow(
            renderSlip({
              eyebrow: copy.chat.trustEyebrow,
              title: formatChatCopy(copy.chat.trustTitleTemplate, {
                task: slip.title || copy.chat.routineSlipFallbackTitle,
              }),
              isOfferSlip: true,
              body: (
                <div className="slip-trust-body" data-trust-offers="true">
                  <div className="slip-trust-section">
                    <div className="slip-detail-label">{copy.chat.trustScopeHeading}</div>
                    <ul className="slip-trust-list">
                      {offers.map((offer) => (
                        <li key={offer.offer_id}>
                          {offer.kind === 'project'
                            ? copy.chat.trustProjectScope
                            : pickLocaleText(locale, offer.title_zh, offer.title_en)}
                        </li>
                      ))}
                    </ul>
                    <p className="slip-lead-text">{copy.chat.trustWhatStillAsks}</p>
                  </div>
                  <Disclosure
                    className="slip-scope-fold"
                    rootRef={(node) => {
                      if (node) offerFoldRefs.current.set(msg.id, node);
                      else offerFoldRefs.current.delete(msg.id);
                    }}
                    onOpenChange={(open) => revealOfferFold(msg.id, open)}
                  >
                    <DisclosureTrigger className="slip-scope-trigger">
                      {({ open }) => (
                        <>
                          <span>{copy.chat.trustSeeDetails}</span>
                          <ChevronDown
                            size={16}
                            aria-hidden="true"
                            className={open ? 'slip-scope-chevron is-open' : 'slip-scope-chevron'}
                          />
                        </>
                      )}
                    </DisclosureTrigger>
                    <DisclosureContent>
                      <div className="slip-scope-panel">
                        {offers.map((offer) => {
                          const details = pickLocaleList(
                            locale,
                            offer.details_zh,
                            offer.details_en,
                          );
                          const riskNote = pickLocaleText(
                            locale,
                            offer.risk_note_zh ?? '',
                            offer.risk_note_en ?? '',
                          );
                          return (
                            <div key={offer.offer_id} className="slip-scope-offer-detail">
                              <div className="slip-detail-label">
                                {pickLocaleText(locale, offer.title_zh, offer.title_en)}
                              </div>
                              {details.length > 0 ? (
                                <ul className="slip-scope-details">
                                  {details.map((detail) => (
                                    <li key={detail}>{detail}</li>
                                  ))}
                                </ul>
                              ) : null}
                              {riskNote ? <p className="slip-lead-text">{riskNote}</p> : null}
                            </div>
                          );
                        })}
                        <p className="slip-detail-label">{copy.chat.trustWithdrawHint}</p>
                      </div>
                    </DisclosureContent>
                  </Disclosure>
                </div>
              ),
              footer: (
                <>
                  <button
                    type="button"
                    className="slip-btn slip-btn-primary"
                    onClick={() => {
                      dismissSoon(msg.id);
                      void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'allow_auto');
                    }}
                  >
                    {copy.chat.trustHandOver}
                  </button>
                  <button
                    type="button"
                    className="slip-btn slip-btn-secondary"
                    onClick={() => {
                      dismissSoon(msg.id);
                      void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'ask_first');
                    }}
                  >
                    {copy.chat.trustAskEveryTime}
                  </button>
                  <button
                    type="button"
                    className="slip-btn slip-btn-quiet"
                    onClick={() => {
                      dismissSoon(msg.id);
                      void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'cancel');
                    }}
                  >
                    {copy.cancelAction}
                  </button>
                </>
              ),
            }),
          );
        }
        return wrapSlipRow(
          renderSlip({
            eyebrow: copy.chat.eyebrowScheduledTask,
            title: slip.title || copy.chat.routineSlipFallbackTitle,
            body: (
              <p className="slip-lead-text">{slip.prompt || copy.chat.routineSlipFallbackPrompt}</p>
            ),
            footer: (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  onClick={() => {
                    dismissSoon(msg.id);
                    void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'allow_auto');
                  }}
                >
                  {copy.chat.decisionAllowAuto}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-secondary"
                  onClick={() => {
                    dismissSoon(msg.id);
                    void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'ask_first');
                  }}
                >
                  {copy.chat.decisionAskFirst}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  onClick={() => {
                    dismissSoon(msg.id);
                    void onDecideRoutineSetup?.(msg.id, slip.card_id!, 'cancel');
                  }}
                >
                  {copy.cancelAction}
                </button>
              </>
            ),
          }),
        );
      }

      if (slip.kind === 'plugin_setup' || slip.kind === 'plugin_component_approval') {
        const raw = slip as unknown as Record<string, unknown>;
        const cardId = slip.card_id ?? slip.id;
        const operation = typeof raw['operation'] === 'string' ? raw['operation'] : '';
        const pluginName = typeof raw['plugin_name'] === 'string' ? raw['plugin_name'] : '';
        const displayName =
          typeof raw['display_name'] === 'string'
            ? raw['display_name']
            : typeof raw['plugin_display_name'] === 'string'
              ? raw['plugin_display_name']
              : pluginName;
        const components = Array.isArray(raw['components'])
          ? (raw['components'] as Array<Record<string, unknown>>)
          : [];
        const scopes =
          raw['scopes'] && typeof raw['scopes'] === 'object'
            ? (raw['scopes'] as Record<string, unknown>)
            : null;
        const approvalAction =
          typeof raw['approval_action'] === 'string' ? raw['approval_action'] : '';
        const isComponentApproval = slip.kind === 'plugin_component_approval';
        const sourceType = typeof raw['source_type'] === 'string' ? raw['source_type'] : '';
        const sourceRef = typeof raw['source_ref'] === 'string' ? raw['source_ref'] : '';
        const sha = typeof raw['archive_sha256'] === 'string' ? raw['archive_sha256'] : '';
        const warnings = Array.isArray(raw['warnings'])
          ? (raw['warnings'] as unknown[]).filter((w): w is string => typeof w === 'string')
          : [];
        const enabled = raw['enabled'] === true;
        const componentType =
          typeof raw['component_type'] === 'string' ? raw['component_type'] : '';
        const componentKey = typeof raw['component_key'] === 'string' ? raw['component_key'] : '';
        const componentDisplay =
          typeof raw['component_display_name'] === 'string'
            ? raw['component_display_name']
            : componentKey;
        const componentObj =
          raw['component'] && typeof raw['component'] === 'object'
            ? (raw['component'] as Record<string, unknown>)
            : null;
        const componentDigest =
          typeof raw['digest'] === 'string'
            ? raw['digest']
            : componentObj && typeof componentObj['digest'] === 'string'
              ? componentObj['digest']
              : '';
        const renderComponentSummary = (comp: Record<string, unknown>) => {
          const mcp =
            comp['mcp'] && typeof comp['mcp'] === 'object'
              ? (comp['mcp'] as Record<string, unknown>)
              : null;
          const tools = Array.isArray(comp['allowed_tools'])
            ? (comp['allowed_tools'] as unknown[]).filter((v): v is string => typeof v === 'string')
            : [];
          const egress = Array.isArray(comp['egress_domains'])
            ? (comp['egress_domains'] as unknown[]).filter(
                (v): v is string => typeof v === 'string',
              )
            : [];
          const componentTypeText = (type: string): string =>
            copy.chat.pluginComponentTypeLabels[type] ?? type;
          const componentStatusText = (status: string): string =>
            copy.chat.pluginComponentStatusLabels[status] ?? status;
          return (
            <li
              key={`${String(comp['component_type'] ?? '')}:${String(comp['component_key'] ?? '')}`}
              className="settings-list-row"
            >
              <span className="settings-list-label">
                <span>
                  {String(comp['display_name'] ?? comp['component_key'] ?? '')}
                  {comp['component_key'] ? ` · ${String(comp['component_key'])}` : ''}
                </span>
                <span className="settings-row-desc" style={{ display: 'block' }}>
                  {[
                    componentTypeText(String(comp['component_type'] ?? '')),
                    componentStatusText(String(comp['status'] ?? '')),
                    comp['approval_state']
                      ? componentStatusText(String(comp['approval_state']))
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {mcp ? (
                  <span
                    className="settings-row-desc settings-row-desc-mono"
                    style={{ display: 'block' }}
                  >
                    {[
                      typeof mcp['transport'] === 'string' ? mcp['transport'] : '',
                      typeof mcp['url'] === 'string' ? mcp['url'] : '',
                      typeof mcp['command'] === 'string' ? mcp['command'] : '',
                      typeof mcp['elicitation_policy'] === 'string'
                        ? formatElicitationPolicy(mcp['elicitation_policy'], copy.chat)
                        : '',
                      typeof mcp['default_risk_tier'] === 'string'
                        ? `${copy.chat.riskLabelPrefix}${formatRiskTier(
                            mcp['default_risk_tier'],
                            copy.chat,
                          )}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                ) : null}
                {tools.length > 0 || egress.length > 0 ? (
                  <span className="settings-row-desc" style={{ display: 'block' }}>
                    {copy.chat.toolsPrefix}
                    {tools.join(', ') || '—'}
                    {egress.length > 0 ? ` · ${copy.chat.sitesPrefix}${egress.join(', ')}` : ''}
                  </span>
                ) : null}
              </span>
            </li>
          );
        };
        const confirmLabel = isComponentApproval
          ? approvalAction === 'approve'
            ? copy.chat.approveComponent
            : copy.chat.revokeApproval
          : operation === 'install'
            ? copy.chat.pluginInstall
            : operation === 'remove'
              ? copy.chat.pluginRemove
              : operation === 'set_enabled' || operation === 'component_set_enabled'
                ? enabled
                  ? copy.chat.pluginEnable
                  : copy.chat.pluginDisable
                : copy.chat.pluginConfirm;
        return wrapSlipRow(
          renderSlip({
            eyebrow: copy.chat.eyebrowPlugins,
            title: slip.title || copy.chat.pluginActionFallbackTitle,
            body: (
              <div className="space-y-3">
                {slip.prompt ? <p className="slip-lead-text">{slip.prompt}</p> : null}
                <div className="slip-detail-list">
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">{copy.chat.labelPlugin}</span>
                    <span className="slip-detail-value">{displayName || pluginName || '—'}</span>
                  </div>
                  {sourceType ? (
                    <div className="slip-detail-row">
                      <span className="slip-detail-label">{copy.chat.labelSource}</span>
                      <span className="slip-detail-value">
                        {sourceType}
                        {sourceRef ? ` · ${sourceRef}` : ''}
                      </span>
                    </div>
                  ) : null}
                  {sha ? (
                    <div className="slip-detail-row">
                      <span className="slip-detail-label">sha256</span>
                      <span className="slip-detail-value settings-row-desc-mono" title={sha}>
                        {sha.slice(0, 16)}…
                      </span>
                    </div>
                  ) : null}
                  {isComponentApproval ? (
                    <>
                      <div className="slip-detail-row">
                        <span className="slip-detail-label">{copy.chat.labelComponent}</span>
                        <span className="slip-detail-value">
                          {componentDisplay} · {componentType}/{componentKey}
                        </span>
                      </div>
                      {scopes ? (
                        <div className="slip-detail-row">
                          <span className="slip-detail-label">{copy.chat.labelScope}</span>
                          <span className="slip-detail-value">
                            {copy.chat.toolsPrefix}
                            {Array.isArray(scopes['allowed_tools'])
                              ? (scopes['allowed_tools'] as string[]).join(', ') || '—'
                              : '—'}
                            {Array.isArray(scopes['egress_domains']) &&
                            (scopes['egress_domains'] as string[]).length > 0
                              ? ` · ${copy.chat.sitesPrefix}${(scopes['egress_domains'] as string[]).join(', ')}`
                              : ''}
                          </span>
                        </div>
                      ) : null}
                      {componentDigest ? (
                        <div className="slip-detail-row">
                          <span className="slip-detail-label">sha256</span>
                          <span
                            className="slip-detail-value settings-row-desc-mono"
                            title={componentDigest}
                          >
                            {componentDigest.slice(0, 16)}…
                          </span>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
                {components.length > 0 && !isComponentApproval ? (
                  <ul className="settings-list">{components.map(renderComponentSummary)}</ul>
                ) : null}
                {raw['component'] && typeof raw['component'] === 'object' ? (
                  <ul className="settings-list">
                    {renderComponentSummary(raw['component'] as Record<string, unknown>)}
                  </ul>
                ) : null}
                {warnings.length > 0 ? (
                  <p className="settings-row-desc">
                    {copy.chat.warningsPrefix}
                    {warnings.join(' · ')}
                  </p>
                ) : null}
                {slipErrors[msg.id] ? (
                  <div className="cp-decision-error" role="alert">
                    {slipErrors[msg.id]}
                  </div>
                ) : null}
              </div>
            ),
            footer: (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  disabled={slipBusyId === msg.id}
                  onClick={() => handlePluginCardSlip(msg.id, cardId, 'confirm')}
                >
                  {slipBusyId === msg.id ? copy.chat.pluginWorking : confirmLabel}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  disabled={slipBusyId === msg.id}
                  onClick={() => handlePluginCardSlip(msg.id, cardId, 'cancel')}
                >
                  {copy.cancelAction}
                </button>
              </>
            ),
          }),
        );
      }

      if (slip.kind === 'checkpoint' && slip.checkpoint_id) {
        return wrapSlipRow(
          <Suspense
            fallback={
              <div className="ephemeral-slip slip-card cp-card" data-slip-kind="checkpoint">
                <div className="slip-card-header">
                  <div className="slip-card-heading">
                    <span className="slip-card-eyebrow">{copy.chat.checkpointWord}</span>
                    <div className="slip-card-title ailora-serif">
                      {slip.title || copy.chat.checkpointWord}
                    </div>
                  </div>
                </div>
                <div className="slip-card-body">
                  <p className="slip-lead-text">{slip.prompt}</p>
                </div>
              </div>
            }
          >
            <CheckpointCard
              slip={slip}
              locale={locale}
              nowMs={nowMs}
              busy={slipBusyId === msg.id}
              error={slipErrors[msg.id] ?? null}
              onDecide={(decision, comment) =>
                handleCheckpointSlip(msg.id, slip.checkpoint_id!, decision, comment)
              }
              onOpenAttachment={onOpenAttachment}
            />
          </Suspense>,
        );
      }

      const questions = normalizeSlipQuestions(slip, copy);
      const isApproval = slip.kind === 'approval' && Boolean(slip.approval_id);
      const isEmailApproval = isApproval && slip.connector === 'email';
      const isExpiredApproval = isApproval && isApprovalExpired(slip, nowMs);
      const approvalBusy = slipBusyId === msg.id;
      const approvalError = slipErrors[msg.id] ?? null;
      const approvalEnded = slipEndedIds.has(msg.id);
      const approvalWaitHint = formatLongPendingHint(slip.created_at, nowMs, locale);
      const isPaymentReconfirm = slip.payment_reconfirm === true;
      const isMergedApproval = slip.merged_payment === true;
      const showSinglePromptBelowTitle =
        Boolean(slip.prompt) && slip.prompt !== slip.title && (questions.length <= 1 || isApproval);
      const eyebrow = isApproval
        ? copy.chat.eyebrowApproval
        : slip.kind === 'theme'
          ? copy.chat.eyebrowTheme
          : slip.kind === 'card'
            ? copy.chat.eyebrowReminder
            : copy.chat.eyebrowNote;
      const fallbackTitle =
        slip.title ||
        (questions.length === 1 ? questions[0]?.prompt : undefined) ||
        copy.chat.noteFallbackTitle;
      const approvalRiskLabel =
        slip.risk_tier === 'high'
          ? copy.chat.approvalRiskHigh
          : slip.risk_tier === 'medium'
            ? copy.chat.approvalRiskMedium
            : slip.risk_tier === 'low'
              ? copy.chat.approvalRiskLow
              : null;
      const approvalExpiresLabel = (() => {
        if (!slip.expires_at) return null;
        const parsed = Date.parse(slip.expires_at);
        if (!Number.isFinite(parsed)) return null;
        try {
          return new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: timezone || undefined,
          }).format(new Date(parsed));
        } catch {
          return slip.expires_at;
        }
      })();
      const approvalSummaryText =
        slip.action_summary?.trim() || capabilityLabel(slip.connector ?? '', slip.use_case, locale);
      const approvalRiskReason =
        slip.risk_reason?.trim() ||
        (slip.risk_tier === 'high' ? copy.chat.highRiskReasonFallback : null);
      const approvalProvenance = formatApprovalProvenance(slip, copy.chat);

      if (isApproval && isExpiredApproval) {
        return wrapSlipRow(
          renderSlip({
            eyebrow,
            title: `${fallbackTitle}${copy.chat.expiredSuffix}`,
            headerAction: approvalWaitHint ? (
              <span className="cp-wait-hint">{approvalWaitHint}</span>
            ) : undefined,
            body: (
              <div className="space-y-3 cp-expired-card" data-approval-expired="true">
                <p className="slip-lead-text">{copy.chat.approvalExpiredBodySlip}</p>
                <div className="slip-detail-list">
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">{copy.chat.labelAction}</span>
                    <span className="slip-detail-value">{approvalSummaryText}</span>
                  </div>
                  {slip.destination && !/^tasks\//.test(slip.destination.trim()) ? (
                    <div className="slip-detail-row">
                      <span className="slip-detail-label">{copy.chat.labelDestinationSlip}</span>
                      <span className="slip-detail-value">{slip.destination}</span>
                    </div>
                  ) : null}
                  {approvalRiskReason ? (
                    <div className="slip-detail-row">
                      <span className="slip-detail-label">{copy.chat.labelWhy}</span>
                      <span className="slip-detail-value">{approvalRiskReason}</span>
                    </div>
                  ) : null}
                </div>
                {approvalEnded ? (
                  <div className="request-settled-note">{copy.chat.approvalReissueEnded}</div>
                ) : null}
                {approvalError ? (
                  <div className="cp-decision-error" role="alert">
                    {approvalError}
                  </div>
                ) : null}
              </div>
            ),
            footer: approvalEnded ? undefined : (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  disabled={approvalBusy}
                  onClick={() => handleReissueSlip(msg.id, slip.approval_id!)}
                >
                  {approvalBusy ? copy.chat.reissuing : copy.chat.reissue}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  disabled={approvalBusy}
                  onClick={() => handleDismissSlip(msg.id, slip.approval_id!)}
                >
                  {copy.chat.ignore}
                </button>
              </>
            ),
          }),
        );
      }

      if (isApproval && slip.elicitation) {
        const elicitation = slip.elicitation;
        const schema = elicitation.requested_schema;
        const draft = elicitationDrafts[msg.id] ?? initialElicitationValues(schema);
        const validationErrors = validateElicitationValues(schema, draft, locale);
        const cleanContent = cleanElicitationValues(schema, draft);
        const hasFields = Object.keys(schema.properties ?? {}).length > 0;
        return wrapSlipRow(
          renderSlip({
            eyebrow: copy.chat.eyebrowExternalTool,
            title: slip.title || copy.chat.elicitationTitleFallback,
            body: (
              <div className="space-y-3" data-elicitation-pending="true">
                <p className="slip-lead-text">{elicitation.message || slip.prompt}</p>
                <div className="slip-detail-list">
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">{copy.chat.labelServer}</span>
                    <span className="slip-detail-value">
                      {[elicitation.server_name || elicitation.server_id, elicitation.tool_name]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  {elicitation.mode === 'url' && elicitation.url ? (
                    <div className="slip-detail-row">
                      <span className="slip-detail-label">{copy.chat.labelLink}</span>
                      <span className="slip-detail-value slip-detail-url">
                        {/^https?:\/\//i.test(elicitation.url) ? (
                          <a href={elicitation.url} target="_blank" rel="noopener noreferrer">
                            {elicitation.url}
                          </a>
                        ) : (
                          elicitation.url
                        )}
                      </span>
                    </div>
                  ) : null}
                </div>
                {hasFields ? (
                  <ElicitationFields
                    schema={schema}
                    values={draft}
                    onChange={(next) =>
                      setElicitationDrafts((prev) => ({ ...prev, [msg.id]: next }))
                    }
                    disabled={approvalBusy}
                    locale={locale}
                  />
                ) : null}
                {validationErrors.length > 0 ? (
                  <div className="cp-decision-error" role="status">
                    {validationErrors.join(copy.chat.semicolonSeparator)}
                  </div>
                ) : null}
                {approvalError ? (
                  <div className="cp-decision-error" role="alert">
                    {approvalError}
                  </div>
                ) : null}
              </div>
            ),
            footer: (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  disabled={approvalBusy || validationErrors.length > 0}
                  onClick={() =>
                    handleApprovalSlip(msg.id, slip.approval_id!, 'approved', 'once', {
                      elicitationContent: cleanContent,
                    })
                  }
                >
                  {approvalBusy ? copy.chat.sendingResponding : copy.chat.approveAndContinue}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-secondary"
                  disabled={approvalBusy}
                  onClick={() => handleApprovalSlip(msg.id, slip.approval_id!, 'denied', 'once')}
                >
                  {copy.chat.decline}
                </button>
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  disabled={approvalBusy}
                  onClick={() => handleDismissSlip(msg.id, slip.approval_id!)}
                >
                  {copy.cancelAction}
                </button>
              </>
            ),
          }),
        );
      }

      if (isApproval) {
        const approvalOffers =
          slip.risk_tier === 'high' || isPaymentReconfirm ? [] : (slip.autonomy_offers ?? []);
        const selectedOfferId = selectedOfferByMsg[msg.id] ?? '';
        const selectedOffer = approvalOffers.find((offer) => offer.offer_id === selectedOfferId);
        const primaryLabel = approvalBusy
          ? copy.chat.sendingResponding
          : isPaymentReconfirm || isMergedApproval
            ? copy.chat.confirmAndPay
            : copy.approveOnce;
        return wrapSlipRow(
          renderSlip({
            eyebrow,
            title: fallbackTitle,
            isOfferSlip: approvalOffers.length > 0,
            headerAction: approvalWaitHint ? (
              <span className="cp-wait-hint">{approvalWaitHint}</span>
            ) : undefined,
            body: (
              <div className="space-y-3" data-approval-pending="true">
                {slip.action_summary?.trim() &&
                slip.action_summary.trim() !== fallbackTitle.trim() ? (
                  <p className="slip-action-summary" data-testid="approval-action-summary">
                    {slip.action_summary}
                  </p>
                ) : null}
                {showSinglePromptBelowTitle &&
                slip.prompt &&
                slip.prompt !== fallbackTitle &&
                slip.prompt !== slip.action_summary ? (
                  <p className="slip-lead-text">{slip.prompt}</p>
                ) : null}
                {approvalProvenance.contentSource ? (
                  <p className="slip-lead-text" data-testid="approval-content-source">
                    {approvalProvenance.contentSource}
                  </p>
                ) : null}
                {approvalProvenance.taintWarning ? (
                  <p className="slip-taint-warning" data-testid="approval-taint-warning">
                    {approvalProvenance.taintWarning}
                  </p>
                ) : null}
                {approvalOffers.length > 0 ? (
                  <Disclosure
                    className="slip-scope-fold"
                    rootRef={(node) => {
                      if (node) offerFoldRefs.current.set(msg.id, node);
                      else offerFoldRefs.current.delete(msg.id);
                    }}
                    onOpenChange={(open) => revealOfferFold(msg.id, open)}
                  >
                    <DisclosureTrigger className="slip-scope-trigger">
                      {({ open }) => (
                        <>
                          <span>{copy.chat.approvalOfferToggle}</span>
                          <ChevronDown
                            size={16}
                            aria-hidden="true"
                            className={open ? 'slip-scope-chevron is-open' : 'slip-scope-chevron'}
                          />
                        </>
                      )}
                    </DisclosureTrigger>
                    <DisclosureContent>
                      <div className="slip-scope-panel">
                        <QuestionnaireChoices
                          role="radiogroup"
                          aria-label={copy.chat.approvalOfferToggle}
                        >
                          {approvalOffers.map((offer) => (
                            <QuestionnaireChoice
                              key={offer.offer_id}
                              type="radio"
                              name={`approval-offer-${msg.id}`}
                              value={offer.offer_id}
                              checked={selectedOfferId === offer.offer_id}
                              onCheckedChange={(checked) =>
                                setSelectedOfferByMsg((prev) => ({
                                  ...prev,
                                  [msg.id]: checked ? offer.offer_id : '',
                                }))
                              }
                              description={pickLocaleText(
                                locale,
                                offer.description_zh,
                                offer.description_en,
                              )}
                            >
                              {pickLocaleText(locale, offer.title_zh, offer.title_en)}
                            </QuestionnaireChoice>
                          ))}
                          <QuestionnaireChoice
                            type="radio"
                            name={`approval-offer-${msg.id}`}
                            value=""
                            checked={selectedOfferId === ''}
                            onCheckedChange={() =>
                              setSelectedOfferByMsg((prev) => ({ ...prev, [msg.id]: '' }))
                            }
                          >
                            {slip.use_case === 'email_send' || slip.use_case === 'send_email'
                              ? copy.chat.approvalOfferSendOnce
                              : copy.chat.approvalOfferOnce}
                          </QuestionnaireChoice>
                        </QuestionnaireChoices>
                        {selectedOffer ? (
                          <div className="slip-scope-offer-detail">
                            {pickLocaleList(
                              locale,
                              selectedOffer.details_zh,
                              selectedOffer.details_en,
                            ).length > 0 ? (
                              <ul className="slip-scope-details">
                                {pickLocaleList(
                                  locale,
                                  selectedOffer.details_zh,
                                  selectedOffer.details_en,
                                ).map((detail) => (
                                  <li key={detail}>{detail}</li>
                                ))}
                              </ul>
                            ) : null}
                            {pickLocaleText(
                              locale,
                              selectedOffer.risk_note_zh ?? '',
                              selectedOffer.risk_note_en ?? '',
                            ) ? (
                              <p className="slip-lead-text">
                                {pickLocaleText(
                                  locale,
                                  selectedOffer.risk_note_zh ?? '',
                                  selectedOffer.risk_note_en ?? '',
                                )}
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </DisclosureContent>
                  </Disclosure>
                ) : null}
                {slip.connector || slip.destination ? (
                  <div className="slip-detail-list">
                    {slip.connector && !isEmailApproval ? (
                      <div className="slip-detail-row">
                        <span className="slip-detail-label">{copy.chat.labelScope}</span>
                        <span className="slip-detail-value">{approvalSummaryText}</span>
                      </div>
                    ) : null}
                    {!isEmailApproval &&
                    slip.destination &&
                    !/^tasks\//.test(slip.destination.trim()) ? (
                      <div className="slip-detail-row">
                        <span className="slip-detail-label">{copy.chat.labelDestinationSlip}</span>
                        <span className="slip-detail-value">{slip.destination}</span>
                      </div>
                    ) : null}
                    {slip.risk_tier || slip.risk_reason ? (
                      <div className="slip-detail-row">
                        <span className="slip-detail-label">{copy.chat.labelRisk}</span>
                        <span className="slip-detail-value">
                          {[approvalRiskLabel, approvalRiskReason].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                    ) : null}
                    {approvalExpiresLabel ? (
                      <div className="slip-detail-row">
                        <span className="slip-detail-label">{copy.chat.labelValidUntil}</span>
                        <span className="slip-detail-value">{approvalExpiresLabel}</span>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {isPaymentReconfirm && paymentChangeOpenByMsg[msg.id] ? (
                  <div className="cp-comment-box" data-testid="payment-reconfirm-change-box">
                    <label
                      htmlFor={`payment-change-input-${msg.id}`}
                      className="block text-xs font-medium"
                    >
                      {copy.chat.changeRequestLabel}
                    </label>
                    <textarea
                      id={`payment-change-input-${msg.id}`}
                      className="slip-text-input w-full min-h-[72px] resize-none"
                      rows={2}
                      maxLength={4000}
                      placeholder={copy.chat.changeRequestPlaceholder}
                      value={paymentChangeDraftByMsg[msg.id] ?? ''}
                      disabled={approvalBusy}
                      onChange={(e) =>
                        setPaymentChangeDraftByMsg((prev) => ({
                          ...prev,
                          [msg.id]: e.target.value,
                        }))
                      }
                    />
                    <div className="cp-comment-actions">
                      <button
                        type="button"
                        className="slip-btn slip-btn-quiet"
                        disabled={approvalBusy}
                        onClick={() =>
                          setPaymentChangeOpenByMsg((prev) => ({ ...prev, [msg.id]: false }))
                        }
                      >
                        {copy.chat.hideComment}
                      </button>
                      <button
                        type="button"
                        className="slip-btn slip-btn-secondary"
                        disabled={approvalBusy}
                        data-testid="payment-reconfirm-apply-change"
                        onClick={() =>
                          handleApprovalSlip(
                            msg.id,
                            slip.approval_id!,
                            'changes_requested',
                            'once',
                            {
                              comment: (paymentChangeDraftByMsg[msg.id] ?? '').trim() || undefined,
                            },
                          )
                        }
                      >
                        {approvalBusy ? copy.chat.submittingChanges : copy.chat.applyChange}
                      </button>
                    </div>
                  </div>
                ) : null}
                {isPaymentReconfirm && paymentStopConfirmByMsg[msg.id] ? (
                  <div
                    className="cp-stop-confirm mt-3"
                    role="region"
                    aria-label={copy.chat.stopConfirmAria}
                  >
                    <span>{copy.chat.stopConfirmPrompt}</span>
                    <div className="cp-comment-actions">
                      <button
                        type="button"
                        className="slip-btn slip-btn-danger"
                        disabled={approvalBusy}
                        onClick={() =>
                          handleApprovalSlip(msg.id, slip.approval_id!, 'denied', 'once')
                        }
                      >
                        {approvalBusy ? copy.chat.stopping : copy.chat.stopConfirmBtn}
                      </button>
                      <button
                        type="button"
                        className="slip-btn slip-btn-quiet"
                        disabled={approvalBusy}
                        onClick={() =>
                          setPaymentStopConfirmByMsg((prev) => ({ ...prev, [msg.id]: false }))
                        }
                      >
                        {copy.chat.keepGoing}
                      </button>
                    </div>
                  </div>
                ) : null}
                {approvalError ? (
                  <div className="cp-decision-error" role="alert">
                    {approvalError}
                  </div>
                ) : null}
              </div>
            ),
            footer: (
              <>
                <button
                  type="button"
                  className="slip-btn slip-btn-primary"
                  disabled={approvalBusy}
                  onClick={() =>
                    handleApprovalSlip(
                      msg.id,
                      slip.approval_id!,
                      'approved',
                      'once',
                      selectedOffer ? { rememberOfferId: selectedOffer.offer_id } : undefined,
                    )
                  }
                >
                  {primaryLabel}
                </button>
                {isPaymentReconfirm ? (
                  <button
                    type="button"
                    className="slip-btn slip-btn-secondary"
                    disabled={approvalBusy}
                    aria-expanded={Boolean(paymentChangeOpenByMsg[msg.id])}
                    onClick={(e) => {
                      const opening = !paymentChangeOpenByMsg[msg.id];
                      const slipEl = e.currentTarget.closest('.ephemeral-slip');
                      setPaymentStopConfirmByMsg((prev) => ({ ...prev, [msg.id]: false }));
                      setPaymentChangeOpenByMsg((prev) => ({
                        ...prev,
                        [msg.id]: opening,
                      }));
                      if (opening) {
                        window.requestAnimationFrame(() => {
                          const scroller = slipEl?.querySelector<HTMLElement>('.soft-scroll');
                          if (scroller) scroller.scrollTop = scroller.scrollHeight;
                          const input = document.getElementById(
                            `payment-change-input-${msg.id}`,
                          ) as HTMLTextAreaElement | null;
                          input?.focus();
                        });
                      }
                    }}
                  >
                    {copy.chat.changeSomething}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="slip-btn slip-btn-quiet"
                  disabled={approvalBusy}
                  aria-expanded={
                    isPaymentReconfirm ? Boolean(paymentStopConfirmByMsg[msg.id]) : undefined
                  }
                  onClick={(e) => {
                    if (isPaymentReconfirm) {
                      const opening = !paymentStopConfirmByMsg[msg.id];
                      const slipEl = e.currentTarget.closest('.ephemeral-slip');
                      setPaymentChangeOpenByMsg((prev) => ({ ...prev, [msg.id]: false }));
                      setPaymentStopConfirmByMsg((prev) => ({
                        ...prev,
                        [msg.id]: opening,
                      }));
                      if (opening) {
                        window.requestAnimationFrame(() => {
                          const scroller = slipEl?.querySelector<HTMLElement>('.soft-scroll');
                          if (scroller) scroller.scrollTop = scroller.scrollHeight;
                        });
                      }
                      return;
                    }
                    handleApprovalSlip(msg.id, slip.approval_id!, 'denied', 'once');
                  }}
                >
                  {isPaymentReconfirm ? copy.chat.stopHere : copy.denyBtn}
                </button>
              </>
            ),
          }),
        );
      }
      const rendered = renderQuestionCard(msg, slip);
      return wrapSlipRow(
        renderSlip({
          eyebrow,
          title: fallbackTitle,
          isQuestionnaire: true,
          body: (
            <div className="space-y-3">
              {showSinglePromptBelowTitle && slip.prompt ? (
                <p className="slip-lead-text">{slip.prompt}</p>
              ) : null}
              {rendered.body}
            </div>
          ),
          footer: rendered.footer,
        }),
      );
    }

    const blocks = parsed.blocks ?? [];
    const hasDeliveryGroup = blocks.some((blk) => blk.type === 'delivery_group');
    // When a delivery_group block is present it is the single canonical renderer for files;
    // legacy attachments mirror the same items for older clients and must not duplicate here.
    const attachments = hasDeliveryGroup ? [] : (parsed.attachments ?? []);
    const refs = parsed.refs ?? [];
    const bubbleText = (parsed.text ?? '').trim();
    const deliveryItems = collectDeliveryItems(blocks);
    const actionCopyText = bubbleText || deliveryItems.map((item) => item.title).join('\n');
    const actionReplyText = bubbleText || deliveryItems.map((item) => item.title).join('、');
    const canHoverAct =
      (bubbleText.length > 0 || deliveryItems.length > 0) &&
      (msg.role === 'user' || msg.role === 'ailora');
    // A message that is only one delivery card or board preview should render as a single
    // squircle card, without an extra bubble-paper frame and doubled shadow around it.
    const firstBlock = blocks.length === 1 ? blocks[0] : undefined;
    const soloCard =
      msg.role === 'ailora' &&
      !bubbleText &&
      !parsed.quote &&
      refs.length === 0 &&
      attachments.length === 0 &&
      (firstBlock?.type === 'board_preview' ||
        (firstBlock?.type === 'delivery_group' && firstBlock.items.length === 1));

    /* Pure serif dialogue bubble: zero per-message avatars or timestamps */
    const rowKey = msg.client_mutation_id || msg.id;
    return (
      <div
        key={rowKey}
        data-index={index}
        ref={absoluteTop === undefined ? undefined : rowVirtualizer.measureElement}
        style={wrapperStyle}
      >
        {dayDivider}
        <div
          className="bubble-row"
          data-role={msg.role === 'user' ? 'user' : 'ailora'}
          data-delivery={hasDeliveryGroup ? 'true' : undefined}
          data-solo-card={soloCard ? 'true' : undefined}
          data-message-id={msg.id}
          data-menu-active={messageMenu?.messageId === msg.id ? 'true' : undefined}
          data-download-menu-active={downloadMenu?.messageId === msg.id ? 'true' : undefined}
          data-highlighted={highlightedMessageId === msg.id ? 'true' : undefined}
        >
          <div className="bubble-wrap">
            <div
              className="bubble-paper"
              data-menu-target={messageMenu?.messageId === msg.id ? 'true' : undefined}
              onPointerDown={(e) => {
                // Mouse devices use right-click; long-press is reserved for touch/pen only,
                // so dragging across bubbles stays a normal text selection.
                if (e.pointerType === 'mouse') return;
                const target = e.target as HTMLElement | null;
                if (target?.closest('a,button')) return;
                const bubbleEl = e.currentTarget as HTMLElement;
                const start = { x: e.clientX, y: e.clientY };
                longPressStartRef.current = start;
                if (longPressTimerRef.current !== null) {
                  window.clearTimeout(longPressTimerRef.current);
                }
                longPressTimerRef.current = window.setTimeout(() => {
                  longPressTimerRef.current = null;
                  openMessageMenu(msg, parsed, bubbleEl.getBoundingClientRect());
                }, 480);
              }}
              onPointerMove={(e) => {
                const start = longPressStartRef.current;
                if (!start) return;
                if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) clearLongPress();
              }}
              onPointerUp={clearLongPress}
              onPointerCancel={clearLongPress}
            >
              {parsed.quote ? (
                <div className="bubble-quote">
                  <span className="bubble-quote-label">
                    {parsed.quote.role === 'user'
                      ? copy.composerReplyToMe
                      : copy.composerReplyToAilora}
                  </span>
                  <span className="bubble-quote-text">{parsed.quote.excerpt}</span>
                </div>
              ) : null}
              {refs.length > 0 ? (
                <div className="bubble-refs-strip">
                  {refs.map((ref) => {
                    if (ref.kind === 'snippet') {
                      const excerpt = (ref.content ?? ref.title).replace(/\s+/g, ' ').trim();
                      return (
                        <div key={ref.id} className="bubble-quote w-full">
                          <span className="bubble-quote-label">{copy.composerRefSnippet}</span>
                          <span className="bubble-quote-text">
                            {excerpt.length > 240 ? `${excerpt.slice(0, 240)}…` : excerpt}
                          </span>
                        </div>
                      );
                    }
                    const canOpen = Boolean(ref.library_item_id || ref.board_id || ref.url);
                    if (ref.url && !ref.library_item_id && !ref.board_id) {
                      return (
                        <a
                          key={ref.id}
                          href={ref.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="bubble-ref-chip"
                        >
                          <span className="truncate font-medium">{ref.title}</span>
                          {ref.subtitle ? (
                            <span className="truncate max-w-[140px] opacity-75">
                              · {ref.subtitle}
                            </span>
                          ) : null}
                        </a>
                      );
                    }
                    return (
                      <button
                        key={ref.id}
                        type="button"
                        disabled={!canOpen}
                        className="bubble-ref-chip"
                        onClick={() => {
                          if (ref.library_item_id) onOpenAttachment?.(ref.library_item_id);
                          else if (ref.board_id) onOpenBoard?.(ref.board_id);
                        }}
                      >
                        <span className="truncate font-medium">{ref.title}</span>
                        {ref.subtitle ? (
                          <span className="truncate max-w-[140px] opacity-75">
                            · {ref.subtitle}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {attachments.length > 0 ? (
                <div
                  className={
                    parsed.text || blocks.length > 0
                      ? 'mb-2.5 flex flex-wrap gap-2'
                      : 'flex flex-wrap gap-2'
                  }
                >
                  {attachments.map((att) => (
                    <InlineStreamFileCard
                      key={att.library_item_id}
                      title={att.title}
                      mimeType={att.mime_type}
                      bytes={att.bytes}
                      libraryItemId={att.library_item_id}
                      locale={locale}
                      onOpenAttachment={onOpenAttachment}
                      onOpenImageLightbox={(imgUrl, label) =>
                        setLightbox({ items: [{ url: imgUrl, label }], index: 0 })
                      }
                    />
                  ))}
                </div>
              ) : null}
              {parsed.text ? renderLiteraryMarkdown(parsed.text) : null}
              {blocks.length > 0 ? (
                <div className={parsed.text ? 'mt-3 space-y-3' : 'space-y-3'}>
                  {blocks.map((blk, bIdx) => renderContentBlock(blk, bIdx, msg, parsed))}
                </div>
              ) : null}
            </div>
            {canHoverAct ? (
              <div className="bubble-actions" role="group" aria-label={copy.messageMenuCopy}>
                <button
                  type="button"
                  className="bubble-action-btn"
                  data-feedback={
                    bubbleActionFeedback?.id === msg.id && bubbleActionFeedback.kind === 'copy'
                      ? 'confirmed'
                      : undefined
                  }
                  aria-label={copy.messageMenuCopy}
                  title={copy.messageMenuCopy}
                  onClick={() => {
                    void navigator.clipboard?.writeText(actionCopyText).catch(() => undefined);
                    markBubbleAction(msg.id, 'copy');
                  }}
                >
                  {bubbleActionFeedback?.id === msg.id && bubbleActionFeedback.kind === 'copy' ? (
                    <Check size={16} aria-hidden="true" className="ailora-sig sig-check" />
                  ) : (
                    <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                  )}
                </button>
                <button
                  type="button"
                  className="bubble-action-btn"
                  data-feedback={
                    bubbleActionFeedback?.id === msg.id && bubbleActionFeedback.kind === 'reply'
                      ? 'pressed'
                      : undefined
                  }
                  aria-label={copy.messageMenuReply}
                  title={copy.messageMenuReply}
                  onClick={() => {
                    onReplyToMessage?.({
                      ...(msg.id.startsWith('local_') ? {} : { message_id: msg.id }),
                      role: msg.role === 'user' ? 'user' : 'ailora',
                      excerpt: actionReplyText.slice(0, 180),
                    });
                    markBubbleAction(msg.id, 'reply');
                  }}
                >
                  <Reply size={16} aria-hidden="true" className="ailora-sig sig-reply" />
                </button>
                {msg.role === 'user' && onEditUserMessage ? (
                  <button
                    type="button"
                    className="bubble-action-btn"
                    aria-label={copy.messageMenuEditResend}
                    title={copy.messageMenuEditResend}
                    onClick={() => {
                      onEditUserMessage({
                        text: parsed.text ?? '',
                        attachments,
                        refs,
                        quote: parsed.quote ?? null,
                      });
                    }}
                  >
                    <Pencil size={16} aria-hidden="true" />
                  </button>
                ) : null}
                {msg.role === 'ailora' && !msg.id.startsWith('local_') && onOpenReceipt ? (
                  <button
                    type="button"
                    className="bubble-action-btn"
                    aria-label={copy.messageMenuReceipt}
                    title={copy.messageMenuReceipt}
                    onClick={() => onOpenReceipt(msg.id)}
                  >
                    <Quotes size={16} aria-hidden="true" />
                  </button>
                ) : null}
                {deliveryItems.length > 0 ? (
                  <button
                    type="button"
                    className="bubble-action-btn bubble-download-trigger"
                    aria-label={copy.chat.downloadDeliverables}
                    title={copy.chat.downloadDeliverables}
                    aria-haspopup="menu"
                    aria-expanded={downloadMenu?.messageId === msg.id}
                    data-feedback={downloadMenu?.messageId === msg.id ? 'pressed' : undefined}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (downloadMenu?.messageId === msg.id) {
                        setDownloadMenu(null);
                        setDownloadError(null);
                        return;
                      }
                      const rect = event.currentTarget.getBoundingClientRect();
                      const width = 236;
                      const height = Math.min(
                        320,
                        resolveDownloadOptions(deliveryItems, locale).length * 40 + 24,
                      );
                      setDownloadError(null);
                      setDownloadBusy(false);
                      setDownloadMenu({
                        messageId: msg.id,
                        x: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right + 10)),
                        y: Math.max(8, Math.min(window.innerHeight - height - 8, rect.top - 4)),
                        items: deliveryItems,
                      });
                    }}
                  >
                    <DotsThree size={16} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {msg.sync_status === 'failed' ? (
            <div className="outbox-status-bar" data-testid="outbox-failed-row" role="status">
              <span style={{ color: 'var(--ailora-accent-danger)' }}>{copy.messageSendFailed}</span>
              {msg.client_mutation_id && onRetryOutboxMessage ? (
                <button
                  type="button"
                  className="outbox-status-action"
                  onClick={() => onRetryOutboxMessage(msg.client_mutation_id!)}
                >
                  {copy.messageRetryBtn}
                </button>
              ) : null}
              {msg.client_mutation_id && onEditOutboxMessage ? (
                <button
                  type="button"
                  className="outbox-status-action"
                  onClick={() => onEditOutboxMessage(msg.client_mutation_id!)}
                >
                  {copy.messageEditDraftBtn}
                </button>
              ) : null}
              {msg.client_mutation_id && onDiscardOutboxMessage ? (
                <button
                  type="button"
                  className="outbox-status-action"
                  onClick={() => onDiscardOutboxMessage(msg.client_mutation_id!)}
                >
                  {copy.messageDiscardBtn}
                </button>
              ) : null}
            </div>
          ) : msg.pending_sync ? (
            <div className="outbox-status-bar" data-testid="outbox-pending-row">
              <span style={{ color: 'var(--ailora-text-muted)' }}>{copy.pendingSync}</span>
              {msg.client_mutation_id && onEditOutboxMessage ? (
                <button
                  type="button"
                  className="outbox-status-action"
                  onClick={() => onEditOutboxMessage(msg.client_mutation_id!)}
                >
                  {copy.messageEditDraftBtn}
                </button>
              ) : null}
              {msg.client_mutation_id && onDiscardOutboxMessage ? (
                <button
                  type="button"
                  className="outbox-status-action"
                  onClick={() => onDiscardOutboxMessage(msg.client_mutation_id!)}
                >
                  {copy.messageDiscardBtn}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  const activeLightboxItem = lightbox ? (lightbox.items[lightbox.index] ?? null) : null;

  return (
    <>
      <div
        id="chatScroll"
        ref={scrollRef}
        onScroll={handleScroll}
        className="chat-scroll"
        data-menu-open={messageMenu ? 'true' : undefined}
        data-selection-active={selectionActive ? 'true' : undefined}
        role="log"
        aria-live="polite"
        aria-label={copy.ribbonDialogue}
      >
        <div ref={contentRef} className="w-full flex flex-col">
          <div className="chapter-block">
            <span className="seal-chop" aria-hidden="true">
              {copy.chapterSeal}
            </span>
            <span className="ailora-serif">{formattedChapter}</span>
          </div>

          {visibleItems.length === 0 && streamingText === null ? (
            <div className="my-auto flex flex-col items-center justify-center py-10 px-6">
              <img
                src="/assets/editorial/empty-chat.webp"
                alt=""
                width={256}
                height={256}
                decoding="async"
                aria-hidden="true"
                className="ailora-ink-cutout w-[224px] sm:w-[252px] h-auto"
              />
            </div>
          ) : null}

          {usePlainFallback ? (
            <div className="chat-flow-list">
              {visibleItems.map((msg, idx) => renderRow(msg, idx))}
            </div>
          ) : (
            <div
              className="chat-flow-virtual"
              style={{
                height: `${totalVirtualSize}px`,
                width: '100%',
                position: 'relative',
              }}
            >
              {virtualItems.map((vRow) => {
                const msg = visibleItems[vRow.index];
                return msg ? renderRow(msg, vRow.index, vRow.start) : null;
              })}
            </div>
          )}

          {streamingText !== null ? (
            <div
              className={visibleItems.length > 0 ? 'bubble-row chat-flow-streaming' : 'bubble-row'}
              data-role="ailora"
            >
              {streamingText ? (
                <div className="bubble-paper">{renderLiteraryMarkdown(streamingText)}</div>
              ) : (
                <div
                  className="ailora-composing-indicator"
                  role="status"
                  aria-live="polite"
                  aria-label={copy.composingStatus}
                >
                  <span className="ailora-composing-dots" aria-hidden="true">
                    <span className="ailora-composing-dot" />
                    <span className="ailora-composing-dot" />
                    <span className="ailora-composing-dot" />
                  </span>
                  <span className="ailora-serif ailora-composing-label">
                    <MorphingText texts={[copy.composingStatus, copy.chat.gatheringThoughts]} />
                  </span>
                </div>
              )}
            </div>
          ) : null}

          {turnError && streamingText === null ? (
            <div
              className="chat-system-error"
              data-testid="turn-error-state"
              data-error-code={turnError.code}
              role="status"
              aria-live="polite"
            >
              <span>{copy.turnErrorCopy[turnError.code]}</span>
              {turnError.retryable ? (
                onRetryLastTurn ? (
                  <button
                    type="button"
                    data-testid="turn-error-retry-btn"
                    onClick={onRetryLastTurn}
                    className="chat-system-error-retry"
                  >
                    {copy.chat.retryTurnBtn}
                  </button>
                ) : (
                  <span className="chat-system-error-hint">{copy.turnErrorRetryHint}</span>
                )
              ) : null}
            </div>
          ) : null}

          {waitQueueCount > 1 || urgentApproval ? (
            <div
              className="chat-queue-bar"
              data-testid="wait-queue-bar"
              data-queue-count={waitQueueCount}
              data-hidden-count={hiddenQueueCount}
            >
              {urgentApproval ? (
                <button
                  type="button"
                  className="chat-queue-urgent"
                  onClick={() => setActiveQueueId(urgentApproval.item.messageId)}
                >
                  {formatChatCopy(copy.chat.urgentApprovalTemplate, {
                    time: formatCountdown(urgentApproval.remainingMs),
                  })}
                </button>
              ) : null}
              {hiddenQueueCount > 0 ? (
                <span className="chat-queue-more">
                  {formatChatCopy(copy.chat.hiddenQueueTemplate, { count: hiddenQueueCount })}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {showScrollDown ? (
        <button
          type="button"
          onClick={jumpToBottom}
          aria-label={copy.scrollToBottom}
          className="scroll-to-bottom-btn"
        >
          <ArrowDown size={16} aria-hidden="true" />
          <span>{copy.scrollToBottom}</span>
        </button>
      ) : null}

      {downloadMenu ? (
        <div
          className="message-menu delivery-download-menu"
          role="menu"
          aria-label={copy.chat.downloadDeliverables}
          style={{ left: downloadMenu.x, top: downloadMenu.y }}
        >
          {resolveDownloadOptions(downloadMenu.items, locale).map((option) => (
            <button
              key={option.format}
              type="button"
              role="menuitem"
              className="message-menu-item delivery-download-item"
              disabled={downloadBusy}
              onClick={() => {
                if (downloadBusy) return;
                setDownloadBusy(true);
                setDownloadError(null);
                void performDeliveryDownload(
                  downloadMenu.items,
                  option.format as ArtifactExportFormat,
                  locale,
                )
                  .then(() => {
                    setDownloadMenu(null);
                  })
                  .catch(() => {
                    setDownloadError(copy.chat.downloadError);
                  })
                  .finally(() => {
                    setDownloadBusy(false);
                  });
              }}
            >
              <span>{option.label}</span>
            </button>
          ))}
          {downloadBusy ? (
            <div className="delivery-download-hint">{copy.chat.downloadPreparing}</div>
          ) : null}
          {downloadError ? (
            <div className="delivery-download-hint delivery-download-error" role="alert">
              {downloadError}
            </div>
          ) : null}
        </div>
      ) : null}

      {messageMenu ? (
        <div
          className="message-menu"
          role="menu"
          style={{ left: messageMenu.x, top: messageMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="message-menu-item"
            onClick={() => {
              const fallbackText = messageMenu.items.map((item) => item.title).join('\n');
              void navigator.clipboard
                ?.writeText(messageMenu.text || fallbackText)
                .catch(() => undefined);
              setMessageMenu(null);
            }}
          >
            {copy.messageMenuCopy}
          </button>
          <button
            type="button"
            role="menuitem"
            className="message-menu-item"
            onClick={() => {
              const fallbackText = messageMenu.items.map((item) => item.title).join('、');
              onReplyToMessage?.({
                ...(messageMenu.messageId.startsWith('local_')
                  ? {}
                  : { message_id: messageMenu.messageId }),
                role: messageMenu.role,
                excerpt: (messageMenu.text || fallbackText).slice(0, 180),
              });
              setMessageMenu(null);
            }}
          >
            {copy.messageMenuReply}
          </button>
          {messageMenu.role === 'user' && onEditUserMessage ? (
            <button
              type="button"
              role="menuitem"
              className="message-menu-item"
              onClick={() => {
                onEditUserMessage({
                  text: messageMenu.text,
                  attachments: messageMenu.attachments,
                  refs: messageMenu.refs,
                  quote: messageMenu.quote ?? null,
                });
                setMessageMenu(null);
              }}
            >
              {copy.messageMenuEditResend}
            </button>
          ) : null}
          {messageMenu.role === 'ailora' &&
          !messageMenu.messageId.startsWith('local_') &&
          onOpenReceipt ? (
            <button
              type="button"
              role="menuitem"
              className="message-menu-item"
              onClick={() => {
                const targetId = messageMenu.messageId;
                setMessageMenu(null);
                onOpenReceipt(targetId);
              }}
            >
              {copy.messageMenuReceipt}
            </button>
          ) : null}
          {messageMenu.items.length > 0 ? (
            <button
              type="button"
              role="menuitem"
              className="message-menu-item"
              onClick={() => {
                const menu = messageMenu;
                setMessageMenu(null);
                setDownloadError(null);
                setDownloadMenu({
                  messageId: menu.messageId,
                  x: menu.x,
                  y: menu.y,
                  items: menu.items,
                });
              }}
            >
              {copy.chat.downloadDeliverables}
            </button>
          ) : null}
        </div>
      ) : null}

      {deliveryOverlay ? (
        <div
          ref={deliveryOverlayRef}
          tabIndex={-1}
          className="delivery-group-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={copy.chat.allDeliverables}
          onClick={() => setDeliveryOverlay(null)}
        >
          <div className="delivery-group-overlay-inner" onClick={(e) => e.stopPropagation()}>
            <div className="delivery-group-overlay-head">
              <div>
                <div className="ailora-serif text-base font-medium">
                  {copy.chat.allDeliverables}
                </div>
                <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatChatCopy(copy.chat.deliverablesCountTemplate, {
                    count: deliveryOverlay.items.length,
                  })}
                </div>
              </div>
              <button
                type="button"
                aria-label={copy.closeLabel}
                onClick={() => setDeliveryOverlay(null)}
                className="icon-btn"
              >
                <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
              </button>
            </div>
            <div className="delivery-group-overlay-list ailora-scroll">
              {(() => {
                const groups = groupDeliveryItemsByWorker(deliveryOverlay.items);
                const showHeaders = groups.length > 1;
                return groups.map((group, groupIdx) => (
                  <section
                    key={`${group.label || 'root'}-${groupIdx}`}
                    className="delivery-group-section"
                  >
                    {showHeaders ? (
                      <div className="delivery-group-worker-label">{group.label || 'Ailora'}</div>
                    ) : null}
                    <div className="delivery-group-grid" data-count={group.items.length}>
                      {group.items.map((item) => (
                        <InlineStreamFileCard
                          key={item.library_item_id}
                          title={item.title}
                          mimeType={item.mime_type ?? ''}
                          bytes={item.bytes}
                          libraryItemId={item.library_item_id}
                          locale={locale}
                          onOpenAttachment={onOpenAttachment}
                          onOpenImageLightbox={(imgUrl, label) =>
                            setLightbox({ items: [{ url: imgUrl, label }], index: 0 })
                          }
                        />
                      ))}
                    </div>
                  </section>
                ));
              })()}
            </div>
          </div>
        </div>
      ) : null}

      {lightbox && activeLightboxItem ? (
        <div
          ref={lightboxRef}
          tabIndex={-1}
          className="content-block-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={copy.lightboxLabel}
          onClick={() => setLightbox(null)}
        >
          <div className="content-block-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={() => setLightbox(null)}
              className="ailora-hit content-block-lightbox-close"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
            {activeLightboxItem.video_url ? (
              <video
                src={activeLightboxItem.video_url}
                poster={activeLightboxItem.url}
                controls
                preload="metadata"
                autoPlay
                loop
                playsInline
                className="max-h-[76dvh] max-w-[86vw] rounded-2xl block"
              />
            ) : (
              <img
                src={activeLightboxItem.url}
                alt={
                  activeLightboxItem.caption ?? activeLightboxItem.label ?? copy.chat.lightboxAlt
                }
                decoding="async"
                className="max-h-[76dvh] max-w-[86vw] rounded-2xl object-contain block"
              />
            )}
            {activeLightboxItem.caption || activeLightboxItem.label ? (
              <div className="mt-3 ailora-serif text-sm text-center text-[#faf7f0]">
                {activeLightboxItem.caption ?? activeLightboxItem.label}
              </div>
            ) : null}
            {lightbox.items.length > 1 ? (
              <div className="mt-3 flex items-center justify-center gap-4">
                <button
                  type="button"
                  aria-label={copy.previousImage}
                  onClick={() =>
                    setLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            index: (prev.index - 1 + prev.items.length) % prev.items.length,
                          }
                        : null,
                    )
                  }
                  className="ailora-hit rounded-full p-2 border border-white/25 bg-black/40 text-white cursor-pointer"
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
                <span className="text-xs text-white/80 tabular-nums">
                  {lightbox.index + 1} / {lightbox.items.length}
                </span>
                <button
                  type="button"
                  aria-label={copy.nextImage}
                  onClick={() =>
                    setLightbox((prev) =>
                      prev ? { ...prev, index: (prev.index + 1) % prev.items.length } : null,
                    )
                  }
                  className="ailora-hit rounded-full p-2 border border-white/25 bg-black/40 text-white cursor-pointer"
                >
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
