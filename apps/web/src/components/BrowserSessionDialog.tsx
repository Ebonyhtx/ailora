import { useEffect, useRef } from 'react';
import { Compass, Hand, Play, Square, X } from '@phosphor-icons/react';
import type { CopyBundle } from '../lib/i18n.js';
import type { BrowserSessionRecord } from '../lib/types.js';

export interface BrowserSessionDialogProps {
  readonly session: BrowserSessionRecord | null;
  readonly copy: CopyBundle;
  readonly busy?: boolean | undefined;
  readonly onClose: () => void;
  readonly onAction: (sessionId: string, action: 'takeover' | 'handback' | 'stop') => void;
}

function sessionStateLabel(session: BrowserSessionRecord, copy: CopyBundle): string {
  if (session.state === 'closed') return copy.browserEnded;
  if (session.state === 'user_takeover') return copy.browserWaiting;
  if (session.state === 'paused') {
    return session.pause_reason === 'rate_limited' ? copy.browserPaused : copy.browserWaiting;
  }
  return copy.browserBrowsing;
}

/**
 * Clean detail view for a browser session opened from a live card or the mobile-only 浏览 tab.
 * Closing this dialog never stops the session; only the explicit 停止 button ends it.
 */
export function BrowserSessionDialog({
  session,
  copy,
  busy = false,
  onClose,
  onAction,
}: BrowserSessionDialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (session && !dialog.open) {
      dialog.showModal();
    } else if (!session && dialog.open) {
      dialog.close();
    }
  }, [session]);

  const title = session?.title || session?.site || copy.browserDialogTitle;

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="ailora-dialog ailora-dialog-browser"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {session ? (
        <div className="flex flex-col h-full min-h-0">
          <div
            className="flex items-start justify-between gap-3 px-6 py-4 shrink-0"
            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
          >
            <div className="min-w-0 space-y-1">
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <Compass size={16} aria-hidden="true" />
                {sessionStateLabel(session, copy)}
              </span>
              <h2 className="ailora-serif text-lg font-medium m-0 break-words">{title}</h2>
              <p className="m-0 text-xs truncate" style={{ color: 'var(--ailora-text-muted)' }}>
                {session.site || session.url}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn shrink-0"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-scroll space-y-4">
            {session.last_screenshot_path ? (
              <img
                src={`/api/browser/sessions/${encodeURIComponent(session.id)}/screenshot?t=${encodeURIComponent(session.updated_at)}`}
                alt={title}
                width={1280}
                height={800}
                loading="lazy"
                decoding="async"
                className="w-full rounded-2xl border"
                style={{ borderColor: 'var(--ailora-border-subtle)' }}
              />
            ) : (
              <div
                className="rounded-2xl px-4 py-8 text-xs text-center"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-muted)',
                }}
              >
                {session.url}
              </div>
            )}
            {session.pause_reason ? (
              <p className="m-0 text-xs" style={{ color: 'var(--ailora-accent-seal)' }}>
                {session.pause_reason === 'rate_limited' ? copy.browserPaused : copy.browserWaiting}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {session.state === 'closed' ? null : session.state === 'user_takeover' ? (
                <button
                  type="button"
                  disabled={busy}
                  className="ailora-hit rounded-xl px-4 py-2 text-sm font-medium cursor-pointer border-0 inline-flex items-center gap-1.5"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                  onClick={() => onAction(session.id, 'handback')}
                >
                  <Play size={16} aria-hidden="true" />
                  {copy.browserHandback}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  className="ailora-hit rounded-xl px-4 py-2 text-sm font-medium cursor-pointer border-0 inline-flex items-center gap-1.5"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                  onClick={() => onAction(session.id, 'takeover')}
                >
                  <Hand size={16} aria-hidden="true" />
                  {copy.browserTakeover}
                </button>
              )}
              {session.state === 'closed' ? null : (
                <button
                  type="button"
                  disabled={busy}
                  className="ailora-hit rounded-xl px-4 py-2 text-sm cursor-pointer inline-flex items-center gap-1.5"
                  style={{
                    background: 'transparent',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                  onClick={() => onAction(session.id, 'stop')}
                >
                  <Square size={16} aria-hidden="true" />
                  {copy.browserStop}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
