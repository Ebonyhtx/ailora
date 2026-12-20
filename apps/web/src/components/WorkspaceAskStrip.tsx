import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  ChatCircle,
  CircleNotch as Loader2,
} from '@phosphor-icons/react';
import { ailoraApi } from '../lib/api.js';
import type { CopyBundle } from '../lib/i18n.js';
import type { LocaleCode, MessageRecord } from '../lib/types.js';

export interface WorkspaceAskStripProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly title: string;
  readonly hint: string;
  readonly threadId: string | null;
  readonly onEnsureThread: () => Promise<string | null>;
  readonly onThreadResolved?: ((threadId: string) => void) | undefined;
}

interface AskMessageView {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

function parseMessageText(contentJson: string): string {
  try {
    const parsed = JSON.parse(contentJson) as unknown;
    if (typeof parsed === 'string') return parsed.trim();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const nested = record['text'] ?? record['content'];
      return typeof nested === 'string' ? nested.trim() : '';
    }
    return '';
  } catch {
    return '';
  }
}

function toAskMessageViews(items: readonly MessageRecord[]): AskMessageView[] {
  const views: AskMessageView[] = [];
  for (const item of items) {
    if (item.role !== 'user' && item.role !== 'ailora') continue;
    const text = parseMessageText(item.content_json);
    if (!text) continue;
    views.push({
      id: item.id,
      role: item.role === 'user' ? 'user' : 'assistant',
      text,
    });
  }
  return views.slice(-8);
}

/**
 * Minimal collapsible conversation strip for an owner's hidden workspace thread.
 * It never appears in the main thread list and only polls while expanded.
 */
export function WorkspaceAskStrip({
  copy,
  title,
  hint,
  threadId,
  onEnsureThread,
  onThreadResolved,
}: WorkspaceAskStripProps) {
  const [open, setOpen] = useState(false);
  const [resolvedThreadId, setResolvedThreadId] = useState<string | null>(threadId);
  const [ensuring, setEnsuring] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [messages, setMessages] = useState<AskMessageView[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(false);
  const onEnsureThreadRef = useRef(onEnsureThread);
  const onThreadResolvedRef = useRef(onThreadResolved);

  useEffect(() => {
    if (threadId) setResolvedThreadId(threadId);
  }, [threadId]);

  useEffect(() => {
    onEnsureThreadRef.current = onEnsureThread;
    onThreadResolvedRef.current = onThreadResolved;
  }, [onEnsureThread, onThreadResolved]);

  const ensureThread = useCallback(async (): Promise<string | null> => {
    setEnsuring(true);
    setLoadError(false);
    try {
      const id = await onEnsureThreadRef.current();
      if (id) {
        setResolvedThreadId(id);
        onThreadResolvedRef.current?.(id);
      }
      return id;
    } catch {
      setLoadError(true);
      return null;
    } finally {
      setEnsuring(false);
    }
  }, []);

  const loadMessages = useCallback(async (workspaceThreadId: string, initial: boolean) => {
    if (initial) setLoading(true);
    try {
      const res = await ailoraApi.listMessages(workspaceThreadId);
      setMessages(toAskMessageViews(res.items));
      setLoadError(false);
      setLoadedOnce(true);
    } catch {
      if (initial) setLoadError(true);
    } finally {
      if (initial) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      if (!resolvedThreadId) {
        // ensureThread updates resolvedThreadId; the re-run of this effect loads messages once.
        const ensured = await ensureThread();
        if (!ensured || cancelled) return;
        return;
      }
      await loadMessages(resolvedThreadId, true);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, resolvedThreadId, ensureThread, loadMessages]);

  useEffect(() => {
    if (!open || !resolvedThreadId) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadMessages(resolvedThreadId, false);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [open, resolvedThreadId, loadMessages]);

  const handleSend = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending || ensuring) return;
    setSendError(false);
    let targetThreadId = resolvedThreadId;
    if (!targetThreadId) {
      targetThreadId = await ensureThread();
      if (!targetThreadId) {
        setSendError(true);
        return;
      }
    }
    setSending(true);
    try {
      await ailoraApi.postMessage(targetThreadId, { text });
      setDraft('');
      await loadMessages(targetThreadId, false);
    } catch {
      setSendError(true);
    } finally {
      setSending(false);
    }
  };

  const busy = ensuring || (loading && !loadedOnce && messages.length === 0);

  return (
    <section
      className="rounded-2xl overflow-hidden"
      style={{
        background: 'var(--ailora-surface-elevated)',
        border: '1px solid var(--ailora-border-subtle)',
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setSendError(false);
          setOpen((value) => !value);
        }}
        className="w-full min-h-[44px] flex items-center gap-2 px-3.5 py-2.5 text-left border-0 bg-transparent cursor-pointer"
        style={{ color: 'var(--ailora-text-primary)' }}
      >
        <ChatCircle
          size={16}
          aria-hidden="true"
          className="shrink-0"
          style={{ color: 'var(--ailora-text-muted)' }}
        />
        <span className="flex-1 min-w-0 truncate text-xs font-medium">{title}</span>
        {open ? (
          <ChevronDown size={16} aria-hidden="true" style={{ color: 'var(--ailora-text-muted)' }} />
        ) : (
          <ChevronRight
            size={16}
            aria-hidden="true"
            style={{ color: 'var(--ailora-text-muted)' }}
          />
        )}
      </button>
      {open ? (
        <div
          className="px-3.5 pb-3 pt-2 space-y-2"
          style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
        >
          <p
            className="text-[11px] leading-relaxed m-0"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {hint}
          </p>
          {busy ? (
            <div
              role="status"
              aria-busy="true"
              aria-label={copy.common.workspaceAskConversationLabel}
              className="py-2 flex items-center justify-center"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <Loader2
                size={14}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            </div>
          ) : loadError ? (
            <p
              role="alert"
              className="text-xs m-0"
              style={{ color: 'var(--ailora-accent-danger)' }}
            >
              {copy.common.workspaceAskLoadFailed}
            </p>
          ) : messages.length === 0 ? (
            <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.common.workspaceAskEmpty}
            </p>
          ) : (
            <div
              role="log"
              aria-label={copy.common.workspaceAskConversationLabel}
              className="space-y-1.5 max-h-56 overflow-y-auto ailora-scroll pr-0.5"
            >
              {messages.map((message) => (
                <div
                  key={message.id}
                  className={
                    message.role === 'user'
                      ? 'ml-6 rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words'
                      : 'mr-6 rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words'
                  }
                  style={{
                    background:
                      message.role === 'user'
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-surface-paper)',
                    border:
                      message.role === 'user'
                        ? '1px solid transparent'
                        : '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {message.text}
                </div>
              ))}
            </div>
          )}
          <form onSubmit={(event) => void handleSend(event)} className="flex items-center gap-1.5">
            <input
              type="text"
              value={draft}
              aria-label={title}
              placeholder={copy.common.workspaceAskPlaceholder}
              onChange={(event) => setDraft(event.target.value)}
              disabled={sending}
              className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            />
            <button
              type="submit"
              disabled={sending || ensuring || !draft.trim()}
              aria-label={sending ? copy.common.workspaceAskSending : copy.common.workspaceAskSend}
              className="icon-btn shrink-0 disabled:opacity-45"
            >
              {sending ? (
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <ArrowUp size={16} aria-hidden="true" />
              )}
            </button>
          </form>
          {sendError ? (
            <p
              role="alert"
              className="text-xs m-0"
              style={{ color: 'var(--ailora-accent-danger)' }}
            >
              {copy.common.workspaceAskSendFailed}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
