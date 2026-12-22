// Adapted from Magic UI (`magicui.design/r/animated-theme-toggler.json`).
// Uses React `flushSync` so View Transition captures real BEFORE/AFTER theme frames for the circular wipe.
import { flushSync } from 'react-dom';

export function runAnimatedThemeTransition(
  event: { readonly currentTarget: EventTarget | null },
  applyTheme: () => void,
  reduced = false,
): void {
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { readonly ready: Promise<void> };
  };
  if (reduced || typeof doc.startViewTransition !== 'function') {
    applyTheme();
    return;
  }
  const el = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const rect = el?.getBoundingClientRect();
  const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
  const y = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
  const maxRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );

  const transition = doc.startViewTransition(() => {
    flushSync(() => {
      applyTheme();
    });
  });

  void transition.ready
    .then(() => {
      document.documentElement.animate(
        {
          clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${maxRadius}px at ${x}px ${y}px)`],
        },
        {
          duration: 520,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          pseudoElement: '::view-transition-new(root)',
        },
      );
    })
    .catch(() => {
      // Theme update already committed synchronously inside callback.
    });
}
