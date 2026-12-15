import { useEffect, useRef } from 'react';
import { handleDialogBackdropDismiss } from '../../lib/motion.js';

/**
 * Shared native `<dialog>` lifecycle: showModal/close sync, Esc cancel handling,
 * backdrop dismissal and the `closedby` attribute used across Ailora modals.
 */
export function useAiloraDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!target || !target.isConnected) return;
      const active = document.activeElement;
      const dialogEl = ref.current;
      if (
        !active ||
        active === document.body ||
        !active.isConnected ||
        (dialogEl && dialogEl.contains(active))
      ) {
        target.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handleMouseDown = (event: MouseEvent) => {
      pointerDownOnBackdropRef.current = event.target === el;
    };
    el.addEventListener('mousedown', handleMouseDown);
    return () => el.removeEventListener('mousedown', handleMouseDown);
  }, [open]);

  useEffect(() => {
    const el = ref.current;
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

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handleNativeClose = () => {
      if (open) onClose();
    };
    el.addEventListener('close', handleNativeClose);
    return () => el.removeEventListener('close', handleNativeClose);
  }, [open, onClose]);

  const onCancel = (e: React.SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    onClose();
  };

  const onClickBackdrop = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (!pointerDownOnBackdropRef.current) return;
    pointerDownOnBackdropRef.current = false;
    handleDialogBackdropDismiss(ref.current, e, onClose);
  };

  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return { ref, onCancel, onClickBackdrop, dialogProps };
}

/**
 * Focus trap + Escape dismissal + focus restoration for non-native overlay dialogs
 * (e.g. the fullscreen delivery board and image lightbox).
 */
export function useModalOverlay<T extends HTMLElement = HTMLDivElement>(
  active: boolean,
  onClose: () => void,
) {
  const ref = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    const container = ref.current;
    if (!container) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const getFocusable = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
    const first = getFocusable()[0] ?? container;
    first.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = getFocusable();
      if (items.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const currentIndex = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey) {
        if (currentIndex <= 0) {
          event.preventDefault();
          items[items.length - 1]?.focus({ preventScroll: true });
        }
      } else if (currentIndex === items.length - 1 || currentIndex === -1) {
        event.preventDefault();
        items[0]?.focus({ preventScroll: true });
      }
    };

    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('keydown', onKeyDown);
      previous?.focus({ preventScroll: true });
    };
  }, [active]);

  return ref;
}
