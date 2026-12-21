import { useEffect, useRef, type RefObject } from 'react';

export interface ScrollProgressHandles {
  readonly trackRef: RefObject<HTMLDivElement | null>;
  readonly barRef: RefObject<HTMLSpanElement | null>;
}

/**
 * Tracks the scroll progress of a scrolling surface and paints a scaleX-only hairline without
 * re-rendering React on scroll. Layout changes from lazy content/images also refresh the line.
 */
export function useScrollProgress(
  scrollerRef: RefObject<HTMLElement | null>,
): ScrollProgressHandles {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame: number | null = null;

    const paint = () => {
      frame = null;
      const track = trackRef.current;
      const bar = barRef.current;
      if (!track || !bar) return;
      const max = scroller.scrollHeight - scroller.clientHeight;
      // Near-viewport reading apps (e.g. a page-flip book whose iframe fits inside the
      // viewport) only have a small padding/header overflow; do not put a progress line there.
      const minScrollable = Math.max(96, scroller.clientHeight * 0.18);
      const scrollable = max > minScrollable;
      const progress = scrollable ? Math.min(1, Math.max(0, scroller.scrollTop / max)) : 0;
      scroller.dataset['scrolled'] = scroller.scrollTop > 2 ? 'true' : 'false';
      track.dataset['visible'] = scrollable && progress > 0.004 ? 'true' : 'false';
      bar.style.transform = `scaleX(${progress.toFixed(4)})`;
    };

    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(paint);
    };

    paint();
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);

    const resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    resizeObserver?.observe(scroller);
    for (const child of Array.from(scroller.children)) {
      if (child.classList.contains('reading-progress')) continue;
      resizeObserver?.observe(child);
    }

    const mutationObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null;
    mutationObserver?.observe(scroller, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['src', 'hidden', 'open'],
    });

    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [scrollerRef]);

  return { trackRef, barRef };
}
