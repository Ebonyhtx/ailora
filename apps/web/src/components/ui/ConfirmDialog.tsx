import { useAiloraDialog } from './useAiloraDialog.js';

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly confirmDisabled?: boolean | undefined;
  readonly tone?: 'default' | 'seal' | undefined;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/**
 * Quiet editorial confirmation dialog shared by settings and workspace destructive actions.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  confirmDisabled = false,
  tone = 'seal',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const {
    ref,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onCancel);

  return (
    <dialog
      ref={ref}
      className="ailora-dialog ailora-dialog-switch-confirm"
      aria-label={title}
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      {open ? (
        <div className="settings-confirm-body">
          <h3 className="ailora-serif text-lg font-medium m-0">{title}</h3>
          <p className="settings-confirm-copy">{body}</p>
          <div className="settings-confirm-actions">
            <button type="button" className="settings-btn" onClick={onCancel}>
              {cancelLabel}
            </button>
            <button
              type="button"
              className={tone === 'seal' ? 'ailora-btn ailora-btn-seal' : 'settings-btn'}
              disabled={confirmDisabled}
              onClick={onConfirm}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
