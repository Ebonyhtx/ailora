import { DESIGN_TOKENS } from '@ailora/design-tokens';
import { prefersReducedMotion } from './theme.js';

/** Converts a CSS duration token (for example `360ms`) to Motion's seconds unit. */
export function motionSeconds(value: string): number {
  const match = /^(\d+(?:\.\d+)?)ms$/.exec(value.trim());
  return match ? Number(match[1]) / 1000 : 0;
}

function cubicBezierTuple(value: string): [number, number, number, number] {
  const match = /^cubic-bezier\(([^)]+)\)$/.exec(value.trim());
  const parts = match?.[1]?.split(',').map((part) => Number(part.trim())) ?? [];
  const a = parts[0] ?? 0.16;
  const b = parts[1] ?? 1;
  const c = parts[2] ?? 0.3;
  const d = parts[3] ?? 1;
  return parts.length === 4 && [a, b, c, d].every(Number.isFinite)
    ? [a, b, c, d]
    : [0.16, 1, 0.3, 1];
}

export const MOTION_EASINGS = {
  springFallback: DESIGN_TOKENS.easing.springFallback,
  calm: DESIGN_TOKENS.easing.calm,
} as const;

/** Motion's JS transitions accept numeric cubic-bezier tuples, unlike CSS strings. */
export const MOTION_EASE_TUPLES = {
  springFallback: cubicBezierTuple(DESIGN_TOKENS.easing.springFallback),
  calm: cubicBezierTuple(DESIGN_TOKENS.easing.calm),
} as const;

export const MOTION_SECONDS = {
  micro: motionSeconds(DESIGN_TOKENS.duration.micro),
  fast: motionSeconds(DESIGN_TOKENS.duration.fast),
  base: motionSeconds(DESIGN_TOKENS.duration.base),
  gentle: motionSeconds(DESIGN_TOKENS.duration.gentle),
  panel: motionSeconds(DESIGN_TOKENS.duration.panel),
} as const;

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
    // Suppress AbortError rejections when a rapid user action supersedes an active transition.
    void transition.ready?.catch(() => undefined);
    void transition.updateCallbackDone?.catch(() => undefined);
    const finishedPromise = transition.finished?.catch(() => undefined);
    if (afterFinish) {
      if (finishedPromise) {
        void finishedPromise.finally(() => {
          afterFinish();
        });
      } else {
        afterFinish();
      }
    }
  } catch {
    update();
    afterFinish?.();
  }
}

/**
 * Backdrop light-dismiss for `<dialog>`. Browsers with native `closedBy` support
 * handle `closedby="any"` themselves (callers must check pointerdown origin to avoid
 * closing on drag-selections); older browsers fall back to this coordinate check.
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
