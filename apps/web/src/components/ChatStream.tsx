import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, FileText, Film } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ThemeId } from '@ailora/design-tokens';
import type { CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { THEME_OPTIONS } from '../lib/theme.js';
import type {
  EphemeralSlipPayload,
  LocaleCode,
  MessageAttachmentRef,
  MessageRecord,
} from '../lib/types.js';

export interface ChatStreamProps {
  readonly threadId: string;
  readonly messages: readonly MessageRecord[];
  readonly streamingText: string | null;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly chapterDate: string;
  readonly highlightedMessageId?: string | null | undefined;
  readonly scrollTarget?: { readonly id: string; readonly seq: number } | null | undefined;
  readonly onScrollTargetHandled?: (() => void) | undefined;
  readonly onResolveChoice: (messageId: string, label: string, selectedIds: string[]) => void;
  readonly onApproveSlip: (
    messageId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    scope: 'once' | 'run',
  ) => void;
  readonly onSelectThemeFromSlip: (messageId: string, themeId: ThemeId) => void;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
}

interface ParsedDialogueOrSlip {
  readonly text?: string | undefined;
  readonly attachments?: readonly MessageAttachmentRef[] | undefined;
  readonly slip?: EphemeralSlipPayload | undefined;
}

function parseContentJson(raw: string): ParsedDialogueOrSlip {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (typeof obj.kind === 'string' && typeof obj.id === 'string') {
      return { slip: obj as unknown as EphemeralSlipPayload };
    }
    const attachments = Array.isArray(obj.attachments)
      ? (obj.attachments as MessageAttachmentRef[])
      : undefined;
    return {
      text: typeof obj.text === 'string' ? obj.text : String(obj.content ?? ''),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };
  } catch {
    return { text: raw };
  }
}

export function ChatStream({
  threadId,
  messages,
  streamingText,
  copy,
  locale,
  timezone,
  chapterDate,
  highlightedMessageId,
  scrollTarget,
  onScrollTargetHandled,
  onResolveChoice,
  onApproveSlip,
  onSelectThemeFromSlip,
  onOpenAttachment,
}: ChatStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [multiPicked, setMultiPicked] = useState<Record<string, string[]>>({});
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);

  const visibleItems = useMemo(() => {
    return messages.filter((msg) => {
      if (dismissedIds.has(msg.id)) return false;
      if (msg.role === 'card') {
        const parsed = parseContentJson(msg.content_json);
        const slip = parsed.slip;
        if (!slip) return false;
        if (slip.status && slip.status !== 'pending') return false;
        if (slip.expires_at && Date.parse(slip.expires_at) <= nowMs) return false;
      }
      return true;
    });
  }, [messages, dismissedIds, nowMs]);

  const shouldVirtualize = visibleItems.length > 200;

  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? visibleItems.length : 0,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => visibleItems[index]?.id ?? index,
    estimateSize: () => 118,
    gap: 18,
    overscan: 8,
  });

  const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
  const totalVirtualSize = shouldVirtualize ? rowVirtualizer.getTotalSize() : 0;
  const lastVisibleId = visibleItems.at(-1)?.id ?? '';

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottomRef.current = distance < 120;
    setShowScrollDown(distance > 160);
  }, []);

  useEffect(() => {
    nearBottomRef.current = true;
    setShowScrollDown(false);
  }, [threadId, chapterDate]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || scrollTarget) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowScrollDown(false);
    }
  }, [threadId, visibleItems.length, lastVisibleId, totalVirtualSize, streamingText, scrollTarget]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (nearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        setShowScrollDown(false);
      }
    });
    ro.observe(el);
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
      window.setTimeout(snap, 80);
    });
  }, [rowVirtualizer, shouldVirtualize, virtualItems.length, visibleItems.length]);

  useEffect(() => {
    if (!scrollTarget) return;
    const idx = visibleItems.findIndex((m) => m.id === scrollTarget.id);
    if (idx >= 0) {
      if (shouldVirtualize) {
        rowVirtualizer.scrollToIndex(idx, { align: 'center', behavior: 'smooth' });
      }
      const t1 = window.setTimeout(() => {
        const node = scrollRef.current?.querySelector(`[data-message-id="${scrollTarget.id}"]`);
        node?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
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

  const formattedChapter = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: timezone || undefined,
      }).format(new Date(chapterDate));
    } catch {
      return chapterDate.slice(0, 10);
    }
  }, [chapterDate, locale, timezone]);

  const usePlainFallback =
    !shouldVirtualize || (virtualItems.length === 0 && visibleItems.length > 0);

  const renderRow = (msg: MessageRecord, index: number, absoluteTop?: number) => {
    const parsed = parseContentJson(msg.content_json);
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
      const picked = multiPicked[msg.id] ?? [];

      return (
        <div
          key={msg.id}
          data-index={index}
          data-message-id={msg.id}
          ref={absoluteTop === undefined ? undefined : rowVirtualizer.measureElement}
          style={wrapperStyle}
        >
          <div
            className="ephemeral-slip"
            data-slip-kind={slip.kind}
            style={
              highlightedMessageId === msg.id
                ? { boxShadow: '0 0 0 2.5px var(--ailora-accent-seal)' }
                : undefined
            }
          >
            {slip.title ? (
              <div className="ailora-serif mb-2 text-base font-medium">{slip.title}</div>
            ) : null}
            {slip.prompt ? (
              <p className="mb-3 text-sm" style={{ color: 'var(--ailora-text-secondary)' }}>
                {slip.prompt}
              </p>
            ) : null}

            {slip.kind === 'choice' && slip.options ? (
              <div className="flex flex-wrap gap-2">
                {slip.options.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="ailora-hit rounded-xl px-4 py-2 text-sm cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                    onClick={() => {
                      dismissSoon(msg.id);
                      onResolveChoice(msg.id, opt.label, [opt.id]);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}

            {slip.kind === 'multi' && slip.options ? (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  {slip.options.map((opt) => {
                    const active = picked.includes(opt.id);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        className="ailora-hit rounded-xl px-3.5 py-2 text-sm cursor-pointer"
                        style={{
                          background: active
                            ? 'var(--ailora-accent-indigo)'
                            : 'var(--ailora-surface-paper)',
                          color: active ? '#fff' : 'var(--ailora-text-primary)',
                          border: '1px solid var(--ailora-border-strong)',
                        }}
                        onClick={() =>
                          setMultiPicked((prev) => ({
                            ...prev,
                            [msg.id]: active
                              ? picked.filter((x) => x !== opt.id)
                              : [...picked, opt.id],
                          }))
                        }
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  disabled={picked.length === 0}
                  className="ailora-hit rounded-xl px-4 py-2 text-sm font-medium cursor-pointer border-0 disabled:opacity-40"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                  onClick={() => {
                    const labels = slip.options
                      ?.filter((o) => picked.includes(o.id))
                      .map((o) => o.label);
                    dismissSoon(msg.id);
                    onResolveChoice(msg.id, labels?.join('、') ?? '', picked);
                  }}
                >
                  {copy.composerSend}
                </button>
              </div>
            ) : null}

            {slip.kind === 'theme' ? (
              <div className="flex flex-wrap gap-2">
                {THEME_OPTIONS.filter((t) => t.id !== 'system').map((themeOpt) => (
                  <button
                    key={themeOpt.id}
                    type="button"
                    className="ailora-hit inline-flex items-center gap-2 rounded-xl px-3 py-2 text-sm cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                    onClick={() => {
                      dismissSoon(msg.id);
                      onSelectThemeFromSlip(msg.id, themeOpt.id as ThemeId);
                    }}
                  >
                    <span
                      className="inline-block h-3.5 w-3.5 rounded-full border border-black/15"
                      style={{ background: themeOpt.dotColor }}
                    />
                    {locale === 'en-US' ? themeOpt.labelEn : themeOpt.labelZh}
                  </button>
                ))}
              </div>
            ) : null}

            {slip.kind === 'approval' && slip.approval_id ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  className="ailora-hit rounded-xl px-4 py-2 text-sm font-medium cursor-pointer border-0"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                  onClick={() => {
                    dismissSoon(msg.id);
                    onApproveSlip(msg.id, slip.approval_id!, 'approved', 'once');
                  }}
                >
                  {copy.approveOnce}
                </button>
                {slip.risk_tier !== 'high' ? (
                  <button
                    type="button"
                    className="ailora-hit rounded-xl px-4 py-2 text-sm font-medium cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                    onClick={() => {
                      dismissSoon(msg.id);
                      onApproveSlip(msg.id, slip.approval_id!, 'approved', 'run');
                    }}
                  >
                    {copy.approveRun}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ailora-hit rounded-xl px-4 py-2 text-sm cursor-pointer"
                  style={{
                    background: 'transparent',
                    color: 'var(--ailora-text-secondary)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                  onClick={() => {
                    dismissSoon(msg.id);
                    onApproveSlip(msg.id, slip.approval_id!, 'denied', 'once');
                  }}
                >
                  {copy.denyBtn}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      );
    }

    const attachments = parsed.attachments ?? [];

    /* Pure serif dialogue bubble: zero per-message avatars, copy buttons, or timestamps */
    return (
      <div
        key={msg.id}
        data-index={index}
        ref={absoluteTop === undefined ? undefined : rowVirtualizer.measureElement}
        style={wrapperStyle}
      >
        <div
          className="bubble-row"
          data-role={msg.role === 'user' ? 'user' : 'ailora'}
          data-message-id={msg.id}
          data-highlighted={highlightedMessageId === msg.id ? 'true' : undefined}
        >
          <div className="bubble-paper">
            {attachments.length > 0 ? (
              <div className={parsed.text ? 'mb-2.5 flex flex-wrap gap-2' : 'flex flex-wrap gap-2'}>
                {attachments.map((att) => {
                  const isImg = att.mime_type.startsWith('image/');
                  const isVid = att.mime_type.startsWith('video/');
                  return isImg ? (
                    <button
                      key={att.library_item_id}
                      type="button"
                      onClick={() => onOpenAttachment?.(att.library_item_id)}
                      className="border-0 bg-transparent p-0 cursor-pointer rounded-xl overflow-hidden block"
                    >
                      <img
                        src={`/api/library/${encodeURIComponent(att.library_item_id)}/raw`}
                        alt={att.title}
                        className="max-h-48 max-w-[240px] object-cover rounded-xl block"
                      />
                    </button>
                  ) : (
                    <button
                      key={att.library_item_id}
                      type="button"
                      onClick={() => onOpenAttachment?.(att.library_item_id)}
                      className="inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs border-0 cursor-pointer"
                      style={{
                        background:
                          msg.role === 'user'
                            ? 'rgba(255, 255, 255, 0.14)'
                            : 'var(--ailora-surface-elevated)',
                        color: 'inherit',
                      }}
                    >
                      {isVid ? (
                        <Film size={13} aria-hidden="true" />
                      ) : (
                        <FileText size={13} aria-hidden="true" />
                      )}
                      <span className="truncate max-w-[180px]">{att.title}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {parsed.text ? renderLiteraryMarkdown(parsed.text) : null}
          </div>
          {msg.pending_sync ? (
            <span className="mt-1 px-1 text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.pendingSync}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <>
      <div
        id="chatScroll"
        ref={scrollRef}
        onScroll={handleScroll}
        className="chat-scroll"
        role="log"
        aria-live="polite"
        aria-label={copy.ribbonDialogue}
      >
        <div className="chapter-block">
          <span className="seal-chop" aria-hidden="true">
            {copy.chapterSeal}
          </span>
          <span className="ailora-serif">{formattedChapter}</span>
        </div>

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
            <div className="bubble-paper">
              {streamingText ? (
                renderLiteraryMarkdown(streamingText)
              ) : (
                <span className="text-sm opacity-65">…</span>
              )}
            </div>
          </div>
        ) : null}
      </div>

      {showScrollDown ? (
        <button
          type="button"
          onClick={jumpToBottom}
          aria-label={copy.scrollToBottom}
          className="scroll-to-bottom-btn"
        >
          <ArrowDown size={14} aria-hidden="true" />
          <span>{copy.scrollToBottom}</span>
        </button>
      ) : null}
    </>
  );
}
