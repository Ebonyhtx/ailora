import { prefersReducedMotion } from './theme.js';

/**
 * Runs a state transition inside `document.startViewTransition` when supported and allowed by
 * user motion preferences, gracefully falling back to synchronous DOM update otherwise.
 */
export function runCalmViewTransition(update: () => void, afterFinish?: () => void): void {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || prefersReducedMotion() || typeof doc.startViewTransition !== 'function') {
    update();
    afterFinish?.();
    return;
  }

  try {
    const transition = doc.startViewTransition(() => {
      update();
    });
    if (afterFinish) {
      void transition.finished.finally(() => {
        afterFinish();
      });
    }
  } catch {
    update();
    afterFinish?.();
  }
}

/**
 * Light-dismiss fallback for browsers without native `<dialog closedby="any">` support (e.g. Safari).
 */
export function handleDialogBackdropDismiss(
  dialog: HTMLDialogElement | null,
  event: React.MouseEvent<HTMLDialogElement>,
  onClose: () => void,
): void {
  if (!dialog) return;
  if ('closedBy' in HTMLDialogElement.prototype) return;
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  const insideContent =
    rect.top <= event.clientY &&
    event.clientY <= rect.top + rect.height &&
    rect.left <= event.clientX &&
    event.clientX <= rect.left + rect.width;
  if (!insideContent) {
    onClose();
  }
}
