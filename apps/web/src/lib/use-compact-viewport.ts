import { useEffect, useState } from 'react';

/**
 * Tracks whether the viewport matches the canonical Compact breakpoint (`<= 639px`).
 * Returns `false` on desktop or when `window.matchMedia` is unavailable so mobile-only
 * navigation and modal controls do not duplicate desktop accessibility landmarks.
 */
export function useIsCompactViewport(): boolean {
  const [isCompact, setIsCompact] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width:639px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width:639px)');
    setIsCompact(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setIsCompact(event.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return isCompact;
}
