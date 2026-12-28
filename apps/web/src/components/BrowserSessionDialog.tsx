import { AnimatedX as X } from './motion/icons/index.js';
import type { CopyBundle } from '../lib/i18n.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type { BrowserSessionRecord } from '../lib/types.js';
import { BrowserLiveStage } from './BrowserLiveStage.js';

export interface BrowserSessionDialogProps {
  readonly session: BrowserSessionRecord | null;
  readonly copy: CopyBundle;
  readonly busy?: boolean | undefined;
  readonly savingLogin?: boolean | undefined;
  readonly savedOrigins?: ReadonlySet<string> | undefined;
  readonly onClose: () => void;
  readonly onAction: (
    sessionId: string,
    action: 'takeover' | 'handback' | 'stop',
    options?: { readonly remember_login?: boolean | undefined },
  ) => void;
  readonly onSaveLogin?: ((sessionId: string) => void) | undefined;
  readonly onOpenWorkspace?: ((sessionId: string) => void) | undefined;
}

/**
 * Clean live detail dialog for a browser session opened from an inline chat slip card.
 * Reuses `BrowserLiveStage` flush inside the dialog frame for real-time screencast + takeover
 * and offers a 1-click jump to the full-width `浏览` workspace. Closing never stops the session.
 */
export function BrowserSessionDialog({
  session,
  copy,
  busy = false,
  savingLogin = false,
  savedOrigins,
  onClose,
  onAction,
  onSaveLogin,
  onOpenWorkspace,
}: BrowserSessionDialogProps) {
  const {
    ref,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(session !== null, onClose);
  const title = session?.title || session?.site || copy.browserDialogTitle;

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="ailora-dialog ailora-dialog-browser"
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      {session ? (
        <div className="flex flex-col h-full min-h-0">
          <div
            className="flex items-center justify-between gap-3 px-5 py-3 shrink-0"
            style={{
              background: 'var(--ailora-surface-subtle)',
              borderBottom: '1px solid var(--ailora-border-subtle)',
            }}
          >
            <div className="min-w-0 flex items-baseline gap-2.5">
              <h2 className="ailora-serif text-base font-medium m-0 truncate">{title}</h2>
              <span className="text-xs truncate" style={{ color: 'var(--ailora-text-muted)' }}>
                {session.site || session.url}
              </span>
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

          <div className="flex-1 min-h-0 flex flex-col overflow-y-auto ailora-scroll">
            <BrowserLiveStage
              session={session}
              copy={copy}
              busy={busy}
              savingLogin={savingLogin}
              savedOrigins={savedOrigins}
              compact
              onAction={onAction}
              onSaveLogin={onSaveLogin}
              onOpenWorkspace={
                onOpenWorkspace
                  ? () => {
                      const sid = session.id;
                      onClose();
                      onOpenWorkspace(sid);
                    }
                  : undefined
              }
            />
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
