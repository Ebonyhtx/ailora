import { useEffect, useRef, useState } from 'react';
import { Check, Loader2, Square, X } from 'lucide-react';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type { LocaleCode, RunDetailPayload, SearchResultPayload } from '../lib/types.js';

export { SettingsDialog } from './SettingsDialog.js';

function useModalDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const onCancel = (e: React.SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    onClose();
  };

  const onClickBackdrop = (e: React.MouseEvent<HTMLDialogElement>) => {
    handleDialogBackdropDismiss(ref.current, e, onClose);
  };

  return { ref, onCancel, onClickBackdrop };
}

function ModalShell({
  open,
  title,
  onClose,
  closeLabel,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  closeLabel: string;
  children: React.ReactNode;
}) {
  const { ref, onCancel, onClickBackdrop } = useModalDialog(open, onClose);
  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="ailora-dialog"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col max-h-[86dvh]">
        <div
          className="flex items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h2 className="ailora-serif text-lg font-medium m-0">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="icon-btn min-w-[36px] min-h-[36px]"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll">{children}</div>
      </div>
    </dialog>
  );
}

export function SearchDialog({
  open,
  copy,
  onClose,
  onRunSearch,
  onSelectThread,
}: {
  open: boolean;
  copy: CopyBundle;
  onClose: () => void;
  onRunSearch: (q: string) => Promise<SearchResultPayload>;
  onSelectThread: (threadId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResultPayload | null>(null);
  const [searching, setSearching] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    try {
      const data = await onRunSearch(trimmed);
      setResult(data);
    } finally {
      setSearching(false);
    }
  };

  return (
    <ModalShell open={open} title={copy.navSearch} onClose={onClose} closeLabel={copy.closeLabel}>
      <form onSubmit={(e) => void handleSearch(e)} className="flex gap-2 mb-4">
        <div className="relative flex-1 min-w-0">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={copy.searchPlaceholder}
            autoFocus
            className="w-full rounded-xl pl-3.5 pr-9 py-2.5 text-sm outline-none"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
              color: 'var(--ailora-text-primary)',
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={() => {
                setQuery('');
                setResult(null);
              }}
              className="icon-btn min-w-[28px] min-h-[28px]"
              style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)' }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <button
          type="submit"
          disabled={searching}
          className="ailora-hit rounded-xl px-4 text-sm font-medium border-0 cursor-pointer shrink-0"
          style={{
            background: 'var(--ailora-accent-seal)',
            color: 'var(--ailora-accent-seal-ink)',
          }}
        >
          {copy.navSearch}
        </button>
      </form>

      {result ? (
        <div className="space-y-5">
          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchClaimsHeading}
            </h3>
            {result.claims.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.backLabel === 'Back' ? 'No matching memories yet.' : '没有找到相关的记忆片段'}
              </p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {result.claims.map((c) => (
                  <li
                    key={c.claim.id}
                    className="rounded-xl p-3 text-sm"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="ailora-serif">{c.claim.text}</div>
                    {c.claim.source_quote ? (
                      <div
                        className="mt-1 text-xs pl-2.5"
                        style={{
                          color: 'var(--ailora-text-muted)',
                          borderLeft: '2px solid var(--ailora-border-strong)',
                        }}
                      >
                        “{c.claim.source_quote}”
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchMessagesHeading}
            </h3>
            {result.messages.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.backLabel === 'Back' ? 'No matching messages found.' : '没有翻到匹配的对话'}
              </p>
            ) : (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {result.messages.map((m) => {
                  let txt = '';
                  try {
                    txt = (JSON.parse(m.content_json) as { text?: string }).text ?? '';
                  } catch {
                    txt = m.content_json;
                  }
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectThread(m.thread_id);
                          onClose();
                        }}
                        className="w-full rounded-xl p-3 text-left text-sm ailora-serif border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <div className="line-clamp-2">{txt}</div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </ModalShell>
  );
}

export function FootprintDetailDialog({
  open,
  detail,
  displayName,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
}: {
  open: boolean;
  detail: RunDetailPayload | null;
  displayName: string;
  copy: CopyBundle;
  locale: LocaleCode;
  timezone: string;
  onClose: () => void;
  onStopRun: (runId: string) => void;
}) {
  const run = detail?.run ?? null;
  const steps = detail?.steps ?? [];
  const isActive = run ? run.status === 'running' || run.status === 'queued' : false;

  const statusTextMap: Record<string, string> = {
    completed: locale === 'en-US' ? 'Completed' : '已办妥',
    running: locale === 'en-US' ? 'Working' : '进行中',
    queued: locale === 'en-US' ? 'Starting' : '准备中',
    awaiting_approval: locale === 'en-US' ? 'Waiting for you' : '等你点个头',
    failed: locale === 'en-US' ? 'Stopped early' : '中途受阻',
    cancelled: locale === 'en-US' ? 'Stopped' : '已停笔',
  };

  let summaryLine = '';
  if (detail?.latest_checkpoint?.state_json) {
    try {
      const parsed = JSON.parse(detail.latest_checkpoint.state_json) as { intent?: string };
      if (parsed.intent) summaryLine = parsed.intent;
    } catch {
      // Ignore unparseable checkpoint JSON
    }
  }

  return (
    <ModalShell
      open={open}
      title={run?.title ?? copy.companionTabTracks}
      onClose={onClose}
      closeLabel={copy.closeLabel}
    >
      {run ? (
        <div className="space-y-4 text-sm">
          <div
            className="rounded-2xl p-4 space-y-2"
            style={{ background: 'var(--ailora-surface-elevated)' }}
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className="rounded-full px-2.5 py-0.5 font-medium"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {statusTextMap[run.status] ?? run.status}
              </span>
              <span style={{ color: 'var(--ailora-text-muted)' }}>
                {formatDeskDate(run.updated_at, locale, timezone)}
              </span>
            </div>
            {summaryLine ? (
              <p
                className="ailora-serif text-sm m-0"
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                {summaryLine}
              </p>
            ) : null}
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {locale === 'en-US' ? `Handled by ${displayName}` : `执行同伴：${displayName}`}
            </div>
          </div>

          {steps.length > 0 ? (
            <ol className="space-y-2 list-none p-0 m-0">
              {steps.map((st) => (
                <li
                  key={st.id}
                  className="flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {st.status === 'running' ? (
                      <Loader2 size={13} className="animate-spin shrink-0" aria-hidden="true" />
                    ) : st.status === 'succeeded' ? (
                      <Check
                        size={13}
                        className="shrink-0"
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-accent-sage)' }}
                      />
                    ) : null}
                    <span className="truncate">{st.name}</span>
                  </span>
                </li>
              ))}
            </ol>
          ) : null}

          {isActive ? (
            <button
              type="button"
              onClick={() => onStopRun(run.id)}
              className="ailora-hit inline-flex items-center gap-2 rounded-xl px-4 text-xs font-medium border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-accent-seal)',
                color: 'var(--ailora-accent-seal-ink)',
              }}
            >
              <Square size={12} aria-hidden="true" />
              {copy.composerStop}
            </button>
          ) : null}
        </div>
      ) : null}
    </ModalShell>
  );
}
