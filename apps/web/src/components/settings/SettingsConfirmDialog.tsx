import { useEffect, useRef } from 'react';
import { handleDialogBackdropDismiss } from '../../lib/motion.js';

export interface SettingsConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string | undefined;
  readonly tone?: 'default' | 'seal' | undefined;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/**
 * Quiet editorial confirmation used for settings that change Ailora's behavior.
 * Keeps one concise sentence of effect copy and never stacks extra options.
 */
export function SettingsConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  tone = 'seal',
  onConfirm,
  onCancel,
}: SettingsConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      if (typeof el.showModal === 'function') {
        el.showModal();
      } else {
        el.setAttribute('open', '');
      }
    } else if (!open && el.open) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="ailora-dialog ailora-dialog-switch-confirm"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      onClick={(e) => handleDialogBackdropDismiss(dialogRef.current, e, onCancel)}
    >
      {open ? (
        <div className="settings-confirm-body">
          <h3 className="ailora-serif text-lg font-medium m-0">{title}</h3>
          <p className="settings-confirm-copy">{body}</p>
          <div className="settings-confirm-actions">
            <button type="button" className="settings-btn" onClick={onCancel}>
              {cancelLabel ?? '取消'}
            </button>
            <button
              type="button"
              className={tone === 'seal' ? 'settings-btn settings-btn-primary' : 'settings-btn'}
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
