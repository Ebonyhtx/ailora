import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Ellipsis as DotsThree, Quote as Quotes } from 'lucide-react';
import {
  AnimatedArrowDown as ArrowDown,
  AnimatedCheck as Check,
  AnimatedCopy as Copy,
  AnimatedPencil as Pencil,
  AnimatedCornerUpLeft as Reply,
  AnimatedChevronDown as ChevronDown,
} from './motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from './motion-primitives/disclosure.js';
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
import { useModalOverlay } from './ui/useAiloraDialog.js';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ThemeId } from '@ailora/design-tokens';
import { useStreamStore } from '../stores/stream-store.js';
import type {
  DeclarativeAnswerPayload,
  DeclarativeAnswerRecord,
  TurnErrorState,
} from '@ailora/protocol';
import { ApiRequestError } from '../lib/api.js';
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
import { capabilityLabel } from '../lib/capability-labels.js';
import { formatApprovalProvenance } from '../lib/approval-provenance.js';
import { pickLocaleList, pickLocaleText, type CopyBundle } from '../lib/i18n.js';
import { formatChatCopy } from '../lib/copy/chat.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { prefersReducedMotion } from '../lib/theme.js';
import { SoftScrollArea } from './SoftScroll.js';
import {
  ElicitationFields,
  cleanElicitationValues,
  initialElicitationValues,
  validateElicitationValues,
  type ElicitationValues,
} from './ElicitationFields.js';
import type {
  ComposerContextRef,
  EphemeralSlipPayload,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
  MessageRecord,
} from '../lib/types.js';
import { resetBoardPreviewCache } from './chat/BoardPreviewCard.js';
import { ContentBlockRenderer } from './chat/ContentBlockRenderer.js';
import { InlineStreamFileCard } from './chat/InlineStreamFileCard.js';
import { StreamOverlays } from './chat/StreamOverlays.js';
import {
  BrowserSessionSlipCard,
  PluginSlipCard,
  ProposalSlipCard,
  RoutineSetupSlipCard,
} from './chat/slips/SlipCards.js';

const LazyEmailSetupSlipCard = lazy(() =>
  import('./chat/slips/SetupSlipCards.js').then((m) => ({ default: m.EmailSetupSlipCard })),
);
const LazyExternalAgentSetupSlipCard = lazy(() =>
  import('./chat/slips/SetupSlipCards.js').then((m) => ({
    default: m.ExternalAgentSetupSlipCard,
  })),
);
import {
  collectDeliveryItems,
  normalizeSlipQuestions,
  parseContentJson,
  type DeliveryGroupItem,
  type LightboxGalleryState,
  type ParsedDialogueOrSlip,
} from './chat/stream-parsing.js';

export { collectDeliveryItems, resetBoardPreviewCache };

export const CHAT_STREAM_VIRTUALIZE_THRESHOLD = 50;

const parsedContentCache = new WeakMap<
  MessageRecord,
  { readonly raw: string; readonly parsed: ParsedDialogueOrSlip }
>();

function getCachedParsedContent(msg: MessageRecord): ParsedDialogueOrSlip {
  const hit = parsedContentCache.get(msg);
  if (hit && hit.raw === msg.content_json) return hit.parsed;
  const parsed = parseContentJson(msg.content_json);
  parsedContentCache.set(msg, { raw: msg.content_json, parsed });
  return parsed;
}

const CheckpointCard = lazy(() =>
  import('./CheckpointCard.js').then((module) => ({ default: module.CheckpointCard })),
);

export interface ChatStreamProps {
  readonly threadId: string;
  readonly messages: readonly MessageRecord[];
  readonly streamingText?: string | null | undefined;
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
    options?: import('../lib/types.js').PluginCardDecideOptions,
  ) => void | Promise<void> | undefined;
  readonly onResolveSetupCard?: (
    messageId: string,
    cardId: string,
    decision: 'complete' | 'dismiss',
    summaryLabel?: string,
  ) => void | Promise<void> | undefined;
  readonly onSetupStateChanged?:
    ((kind: 'email' | 'external_agent') => void | Promise<void>) | undefined;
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

const StreamingBubbleSlot = memo(function StreamingBubbleSlot({
  threadId,
  fallbackText,
  hasMessages,
  composingStatus,
  gatheringThoughts,
  onScrollIfNearBottom,
}: {
  readonly threadId: string;
  readonly fallbackText: string | null | undefined;
  readonly hasMessages: boolean;
  readonly composingStatus: string;
  readonly gatheringThoughts: string;
  readonly onScrollIfNearBottom: () => void;
}) {
  const storeText = useStreamStore((state) => state.byThread[threadId]);
  const text = storeText !== undefined ? storeText : (fallbackText ?? null);

  useLayoutEffect(() => {
    if (text !== null) {
      onScrollIfNearBottom();
    }
  }, [text, onScrollIfNearBottom]);

  if (text === null) return null;
  return (
    <div
      className={hasMessages ? 'bubble-row chat-flow-streaming' : 'bubble-row'}
      data-role="ailora"
    >
      {text ? (
        <div className="bubble-paper">{renderLiteraryMarkdown(text)}</div>
      ) : (
        <div
          className="ailora-composing-indicator"
          role="status"
          aria-live="polite"
          aria-label={composingStatus}
        >
          <span className="ailora-composing-dots" aria-hidden="true">
            <span className="ailora-composing-dot" />
            <span className="ailora-composing-dot" />
            <span className="ailora-composing-dot" />
          </span>
          <span className="ailora-serif ailora-composing-label">
            <MorphingText texts={[composingStatus, gatheringThoughts]} />
          </span>
        </div>
      )}
    </div>
  );
});

interface ChatDialogueRowProps {
  readonly msg: MessageRecord;
  readonly index: number;
  readonly dayKey: string;
  readonly dayDividerLabel: string | null;
  readonly absoluteTop?: number | undefined;
  readonly measureElement?: ((node: HTMLDivElement | null) => void) | undefined;
  readonly isHighlighted: boolean;
  readonly isMessageMenuActive: boolean;
  readonly isDownloadMenuActive: boolean;
  readonly actionFeedbackKind: 'copy' | 'reply' | null;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
  readonly onSubmitDeclarativeAnswer?:
    | ((
        messageId: string,
        blockId: string,
        payload: DeclarativeAnswerPayload,
      ) => Promise<DeclarativeAnswerRecord>)
    | undefined;
  readonly onReplyToMessage?: ((quote: MessageQuote) => void) | undefined;
  readonly onEditUserMessage?:
    | ((draft: {
        readonly text: string;
        readonly attachments: readonly MessageAttachmentRef[];
        readonly refs: readonly ComposerContextRef[];
        readonly quote?: MessageQuote | null | undefined;
      }) => void)
    | undefined;
  readonly onOpenReceipt?: ((messageId: string) => void) | undefined;
  readonly onRetryOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onEditOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onDiscardOutboxMessage?: ((clientMutationId: string) => void) | undefined;
  readonly onOpenLightbox: (state: LightboxGalleryState) => void;
  readonly onOpenDeliveryOverlay: (overlay: {
    readonly groupId: string;
    readonly items: readonly DeliveryGroupItem[];
  }) => void;
  readonly onMarkBubbleAction: (id: string, kind: 'copy' | 'reply') => void;
  readonly onOpenMessageMenu: (
    msg: MessageRecord,
    parsed: ParsedDialogueOrSlip,
    anchor: DOMRect,
  ) => void;
  readonly onToggleDownloadMenu: (
    msgId: string,
    items: readonly DeliveryGroupItem[],
    anchor: DOMRect,
  ) => void;
}

const ChatDialogueRow = memo(function ChatDialogueRow({
  msg,
  index,
  dayKey,
  dayDividerLabel,
  absoluteTop,
  measureElement,
  isHighlighted,
  isMessageMenuActive,
  isDownloadMenuActive,
  actionFeedbackKind,
  copy,
  locale,
  onOpenAttachment,
  onOpenBoard,
  onSubmitDeclarativeAnswer,
  onReplyToMessage,
  onEditUserMessage,
  onOpenReceipt,
  onRetryOutboxMessage,
  onEditOutboxMessage,
  onDiscardOutboxMessage,
  onOpenLightbox,
  onOpenDeliveryOverlay,
  onMarkBubbleAction,
  onOpenMessageMenu,
  onToggleDownloadMenu,
}: ChatDialogueRowProps) {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => () => clearLongPress(), [clearLongPress]);

  const parsed = useMemo(() => getCachedParsedContent(msg), [msg]);
  const blocks = parsed.blocks ?? [];
  const hasDeliveryGroup = blocks.some((blk) => blk.type === 'delivery_group');
  // When a delivery_group block is present it is the single canonical renderer for files;
  // legacy attachments mirror the same items for older clients and must not duplicate here.
  const attachments = hasDeliveryGroup ? [] : (parsed.attachments ?? []);
  const refs = parsed.refs ?? [];
  const bubbleText = (parsed.text ?? '').trim();
  const deliveryItems = useMemo(() => collectDeliveryItems(blocks), [blocks]);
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

  const wrapperStyle: React.CSSProperties | undefined =
    absoluteTop === undefined
      ? undefined
      : {
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${absoluteTop}px)`,
        };

  return (
    <div data-index={index} ref={measureElement} style={wrapperStyle}>
      {dayDividerLabel ? (
        <div
          className="chat-day-divider"
          data-testid="chat-day-divider"
          data-day={dayKey}
          role="separator"
          aria-label={dayDividerLabel}
        >
          <span className="ailora-serif">{dayDividerLabel}</span>
        </div>
      ) : null}
      <div
        className="bubble-row"
        data-role={msg.role === 'user' ? 'user' : 'ailora'}
        data-delivery={hasDeliveryGroup ? 'true' : undefined}
        data-solo-card={soloCard ? 'true' : undefined}
        data-message-id={msg.id}
        data-menu-active={isMessageMenuActive ? 'true' : undefined}
        data-download-menu-active={isDownloadMenuActive ? 'true' : undefined}
        data-highlighted={isHighlighted ? 'true' : undefined}
      >
        <div className="bubble-wrap">
          <div
            className="bubble-paper"
            data-menu-target={isMessageMenuActive ? 'true' : undefined}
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
                onOpenMessageMenu(msg, parsed, bubbleEl.getBoundingClientRect());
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
                        <span className="truncate max-w-[140px] opacity-75">· {ref.subtitle}</span>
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
                      onOpenLightbox({ items: [{ url: imgUrl, label }], index: 0 })
                    }
                  />
                ))}
              </div>
            ) : null}
            {parsed.text ? renderLiteraryMarkdown(parsed.text) : null}
            {blocks.length > 0 ? (
              <div className={parsed.text ? 'mt-3 space-y-3' : 'space-y-3'}>
                {blocks.map((blk, bIdx) => (
                  <ContentBlockRenderer
                    key={`blk-${bIdx}`}
                    block={blk}
                    msg={msg}
                    parsed={parsed}
                    copy={copy}
                    locale={locale}
                    onOpenAttachment={onOpenAttachment}
                    onOpenBoard={onOpenBoard}
                    onSubmitDeclarativeAnswer={onSubmitDeclarativeAnswer}
                    onOpenLightbox={onOpenLightbox}
                    onOpenDeliveryOverlay={onOpenDeliveryOverlay}
                  />
                ))}
              </div>
            ) : null}
          </div>
          {canHoverAct ? (
            <div className="bubble-actions" role="group" aria-label={copy.messageMenuCopy}>
              <button
                type="button"
                className="bubble-action-btn"
                data-feedback={actionFeedbackKind === 'copy' ? 'confirmed' : undefined}
                aria-label={copy.messageMenuCopy}
                title={copy.messageMenuCopy}
                onClick={() => {
                  void navigator.clipboard?.writeText(actionCopyText).catch(() => undefined);
                  onMarkBubbleAction(msg.id, 'copy');
                }}
              >
                {actionFeedbackKind === 'copy' ? (
                  <Check size={16} aria-hidden="true" className="ailora-sig sig-check" />
                ) : (
                  <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                )}
              </button>
              <button
                type="button"
                className="bubble-action-btn"
                data-feedback={actionFeedbackKind === 'reply' ? 'pressed' : undefined}
                aria-label={copy.messageMenuReply}
                title={copy.messageMenuReply}
                onClick={() => {
                  onReplyToMessage?.({
                    ...(msg.id.startsWith('local_') ? {} : { message_id: msg.id }),
                    role: msg.role === 'user' ? 'user' : 'ailora',
                    excerpt: actionReplyText.slice(0, 180),
                  });
                  onMarkBubbleAction(msg.id, 'reply');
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
                  aria-expanded={isDownloadMenuActive}
                  data-feedback={isDownloadMenuActive ? 'pressed' : undefined}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleDownloadMenu(
                      msg.id,
                      deliveryItems,
                      event.currentTarget.getBoundingClientRect(),
                    );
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
});

export const ChatStream = memo(function ChatStream({
  threadId,
  messages,
  streamingText = null,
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
  onResolveSetupCard,
  onSetupStateChanged,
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

  const markBubbleAction = useCallback((id: string, kind: 'copy' | 'reply') => {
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
  }, []);

  useEffect(
    () => () => {
      if (bubbleActionTimerRef.current !== null) {
        window.clearTimeout(bubbleActionTimerRef.current);
      }
    },
    [],
  );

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
  const hasActiveCountdownCard = useMemo(() => {
    for (const item of waitQueue) {
      if (
        item.expiresAtMs !== null &&
        !isApprovalExpired(item.slip, nowMs) &&
        item.expiresAtMs > nowMs
      ) {
        return true;
      }
    }
    for (const msg of messages) {
      if (msg.role !== 'card' || dismissedIds.has(msg.id)) continue;
      const slip = getCachedParsedContent(msg).slip;
      if (!slip || slip.dismissed_at) continue;
      if (slip.status && slip.status !== 'pending') continue;
      if (slip.approval_status && slip.approval_status !== 'pending') continue;
      if (slip.kind === 'browser_session' && slip.card_state === 'ended') continue;
      if (slip.expires_at) {
        const expiresMs = Date.parse(slip.expires_at);
        if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
          return true;
        }
      }
    }
    return false;
  }, [dismissedIds, messages, nowMs, waitQueue]);

  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;

  useEffect(() => {
    if (!hasActiveCountdownCard) return;
    const currentNow = Date.now();
    if (currentNow - nowMsRef.current >= 5_000) {
      setNowMs(currentNow);
    }
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [hasActiveCountdownCard]);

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
        const parsed = getCachedParsedContent(msg);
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
          slip.kind !== 'email_setup' &&
          slip.kind !== 'external_agent_setup' &&
          normalizeSlipQuestions(slip, copy).length === 0
        ) {
          return false;
        }
      }
      return true;
    });
  }, [messages, dismissedIds, nowMs, copy, activeQueueMessageId]);

  const shouldVirtualize = visibleItems.length > CHAT_STREAM_VIRTUALIZE_THRESHOLD;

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

  const rowVirtualizerRef = useRef(rowVirtualizer);
  rowVirtualizerRef.current = rowVirtualizer;
  const measureRowElement = useCallback((node: HTMLDivElement | null) => {
    rowVirtualizerRef.current.measureElement(node);
  }, []);
  const scrollTargetRef = useRef(scrollTarget);
  scrollTargetRef.current = scrollTarget;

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

  const storeHasStream = useStreamStore((state) => state.byThread[threadId] !== undefined);
  const hasActiveStream = storeHasStream || streamingText !== null;

  const scrollStreamIfNearBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || scrollTarget) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = el.scrollHeight;
      setShowScrollDown(false);
    }
  }, [scrollTarget]);

  useLayoutEffect(() => {
    scrollStreamIfNearBottom();
  }, [
    threadId,
    visibleItems.length,
    lastVisibleId,
    totalVirtualSize,
    hasActiveStream,
    scrollStreamIfNearBottom,
  ]);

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
      if (!nearBottomRef.current || scrollTargetRef.current) return;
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
      nearBottomRef.current = false;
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

  const handleToggleDownloadMenu = useCallback(
    (msgId: string, deliveryItems: readonly DeliveryGroupItem[], rect: DOMRect) => {
      setDownloadError(null);
      setDownloadBusy(false);
      setDownloadMenu((prev) => {
        if (prev?.messageId === msgId) return null;
        const width = 236;
        const height = Math.min(
          320,
          resolveDownloadOptions(deliveryItems, locale).length * 40 + 24,
        );
        return {
          messageId: msgId,
          x: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right + 10)),
          y: Math.max(8, Math.min(window.innerHeight - height - 8, rect.top - 4)),
          items: deliveryItems,
        };
      });
    },
    [locale],
  );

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

  const openMessageMenu = useCallback(
    (msg: MessageRecord, parsed: ParsedDialogueOrSlip, anchor: DOMRect) => {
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
    },
    [onEditUserMessage],
  );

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

  const handlePluginCardSlip = (
    msgId: string,
    cardId: string,
    decision: 'confirm' | 'cancel',
    options?: import('../lib/types.js').PluginCardDecideOptions,
  ) => {
    if (!onDecidePluginCard) {
      setSlipErrors((prev) => ({
        ...prev,
        [msgId]: copy.chat.pluginCardUnavailable,
      }));
      return;
    }
    void runSlipAction(msgId, () =>
      options
        ? onDecidePluginCard(msgId, cardId, decision, options)
        : onDecidePluginCard(msgId, cardId, decision),
    );
  };

  const renderRow = (msg: MessageRecord, index: number, absoluteTop?: number) => {
    const parsed = getCachedParsedContent(msg);
    const prevMsg = index > 0 ? visibleItems[index - 1] : undefined;
    const prevDayKey = prevMsg ? getDayKey(prevMsg.created_at) : openingDayKey;
    const currentDayKey = getDayKey(msg.created_at);
    const dayDividerLabel = currentDayKey !== prevDayKey ? formatDayLabel(msg.created_at) : null;

    if (msg.role !== 'card' || !parsed.slip) {
      const rowKey = msg.client_mutation_id || msg.id;
      return (
        <ChatDialogueRow
          key={rowKey}
          msg={msg}
          index={index}
          dayKey={currentDayKey}
          dayDividerLabel={dayDividerLabel}
          absoluteTop={absoluteTop}
          measureElement={absoluteTop === undefined ? undefined : measureRowElement}
          isHighlighted={highlightedMessageId === msg.id}
          isMessageMenuActive={messageMenu?.messageId === msg.id}
          isDownloadMenuActive={downloadMenu?.messageId === msg.id}
          actionFeedbackKind={
            bubbleActionFeedback?.id === msg.id ? bubbleActionFeedback.kind : null
          }
          copy={copy}
          locale={locale}
          onOpenAttachment={onOpenAttachment}
          onOpenBoard={onOpenBoard}
          onSubmitDeclarativeAnswer={onSubmitDeclarativeAnswer}
          onReplyToMessage={onReplyToMessage}
          onEditUserMessage={onEditUserMessage}
          onOpenReceipt={onOpenReceipt}
          onRetryOutboxMessage={onRetryOutboxMessage}
          onEditOutboxMessage={onEditOutboxMessage}
          onDiscardOutboxMessage={onDiscardOutboxMessage}
          onOpenLightbox={setLightbox}
          onOpenDeliveryOverlay={setDeliveryOverlay}
          onMarkBubbleAction={markBubbleAction}
          onOpenMessageMenu={openMessageMenu}
          onToggleDownloadMenu={handleToggleDownloadMenu}
        />
      );
    }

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
          ref={absoluteTop === undefined ? undefined : measureRowElement}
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
        return wrapSlipRow(
          <BrowserSessionSlipCard
            msgId={msg.id}
            slip={slip}
            copy={copy}
            minimized={minimizedBrowserIds.has(msg.id)}
            onMinimize={() => setMinimizedBrowserIds((prev) => new Set([...prev, msg.id]))}
            onExpand={() =>
              setMinimizedBrowserIds((prev) => {
                const next = new Set(prev);
                next.delete(msg.id);
                return next;
              })
            }
            onDismiss={() => dismissSoon(msg.id)}
            onInspectBrowserSession={onInspectBrowserSession}
            onBrowserSessionAction={onBrowserSessionAction}
            highlightStyle={highlightStyle}
          />,
        );
      }

      if (slip.kind === 'proposal' && slip.proposal_id) {
        return wrapSlipRow(
          <ProposalSlipCard
            slip={slip}
            copy={copy}
            highlightStyle={highlightStyle}
            onDecide={(decision) => {
              dismissSoon(msg.id);
              void onDecideProposalSlip?.(msg.id, slip.proposal_id!, decision);
            }}
          />,
        );
      }

      if (slip.kind === 'routine_setup') {
        return wrapSlipRow(
          <RoutineSetupSlipCard
            msgId={msg.id}
            slip={slip}
            copy={copy}
            locale={locale}
            offerFoldRefs={offerFoldRefs}
            onRevealOfferFold={revealOfferFold}
            highlightStyle={highlightStyle}
            onDecide={(decision) => {
              dismissSoon(msg.id);
              void onDecideRoutineSetup?.(msg.id, slip.card_id!, decision);
            }}
          />,
        );
      }

      if (slip.kind === 'plugin_setup' || slip.kind === 'plugin_component_approval') {
        const cardId = slip.card_id ?? slip.id;
        return wrapSlipRow(
          <PluginSlipCard
            slip={slip}
            copy={copy}
            busy={slipBusyId === msg.id}
            error={slipErrors[msg.id]}
            highlightStyle={highlightStyle}
            onDecide={(decision, options) =>
              handlePluginCardSlip(msg.id, cardId, decision, options)
            }
          />,
        );
      }

      if (slip.kind === 'email_setup') {
        const cardId = slip.card_id ?? slip.id;
        return wrapSlipRow(
          <Suspense
            fallback={
              <div className="ephemeral-slip slip-card" data-slip-kind="email_setup">
                <div className="slip-card-header">
                  <div className="slip-card-heading">
                    <span className="slip-card-eyebrow">{copy.chat.setupEmailEyebrow}</span>
                    <div className="slip-card-title ailora-serif">
                      {slip.title || copy.chat.setupEmailDefaultTitle}
                    </div>
                  </div>
                </div>
              </div>
            }
          >
            <LazyEmailSetupSlipCard
              slip={slip}
              copy={copy}
              locale={locale}
              busy={slipBusyId === msg.id}
              error={slipErrors[msg.id]}
              highlightStyle={highlightStyle}
              onSaved={() => {
                void onSetupStateChanged?.('email');
              }}
              onComplete={(summaryLabel) => {
                if (!onResolveSetupCard) {
                  dismissSoon(msg.id);
                  return;
                }
                void runSlipAction(msg.id, () =>
                  onResolveSetupCard(msg.id, cardId, 'complete', summaryLabel),
                );
              }}
              onDismiss={() => {
                if (!onResolveSetupCard) {
                  dismissSoon(msg.id);
                  return;
                }
                void runSlipAction(msg.id, () => onResolveSetupCard(msg.id, cardId, 'dismiss'));
              }}
            />
          </Suspense>,
        );
      }

      if (slip.kind === 'external_agent_setup') {
        const cardId = slip.card_id ?? slip.id;
        return wrapSlipRow(
          <Suspense
            fallback={
              <div className="ephemeral-slip slip-card" data-slip-kind="external_agent_setup">
                <div className="slip-card-header">
                  <div className="slip-card-heading">
                    <span className="slip-card-eyebrow">{copy.chat.setupExternalAgentEyebrow}</span>
                    <div className="slip-card-title ailora-serif">
                      {slip.title || copy.chat.setupExternalAgentDefaultTitle}
                    </div>
                  </div>
                </div>
              </div>
            }
          >
            <LazyExternalAgentSetupSlipCard
              slip={slip}
              copy={copy}
              locale={locale}
              busy={slipBusyId === msg.id}
              error={slipErrors[msg.id]}
              highlightStyle={highlightStyle}
              onStateChanged={() => {
                void onSetupStateChanged?.('external_agent');
              }}
              onComplete={(summaryLabel) => {
                if (!onResolveSetupCard) {
                  dismissSoon(msg.id);
                  return;
                }
                void runSlipAction(msg.id, () =>
                  onResolveSetupCard(msg.id, cardId, 'complete', summaryLabel),
                );
              }}
              onDismiss={() => {
                if (!onResolveSetupCard) {
                  dismissSoon(msg.id);
                  return;
                }
                void runSlipAction(msg.id, () => onResolveSetupCard(msg.id, cardId, 'dismiss'));
              }}
            />
          </Suspense>,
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

    return null;
  };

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

          {visibleItems.length === 0 && !hasActiveStream ? (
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

          <StreamingBubbleSlot
            threadId={threadId}
            fallbackText={streamingText}
            hasMessages={visibleItems.length > 0}
            composingStatus={copy.composingStatus}
            gatheringThoughts={copy.chat.gatheringThoughts}
            onScrollIfNearBottom={scrollStreamIfNearBottom}
          />

          {turnError && !hasActiveStream ? (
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

      <StreamOverlays
        copy={copy}
        locale={locale}
        deliveryOverlay={deliveryOverlay}
        deliveryOverlayRef={deliveryOverlayRef}
        onCloseDeliveryOverlay={() => setDeliveryOverlay(null)}
        onOpenAttachment={onOpenAttachment}
        lightbox={lightbox}
        lightboxRef={lightboxRef}
        onSetLightbox={setLightbox}
      />
    </>
  );
});
