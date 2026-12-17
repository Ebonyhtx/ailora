import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

export interface SoftScrollAreaProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly shellClassName?: string | undefined;
  readonly ariaLabel?: string | undefined;
}

/**
 * Quiet scroll container: hides native scrollbars and shows a small, wordless
 * edge cue only when more content exists above/below. Motion is CSS-only and
 * respects prefers-reduced-motion.
 */
export function SoftScrollArea({
  children,
  className = '',
  shellClassName = '',
  ariaLabel,
}: SoftScrollAreaProps) {
  const viewRef = useRef<HTMLDivElement | null>(null);
  const lastRef = useRef({ up: false, down: false });
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const update = useCallback(() => {
    const el = viewRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    const up = el.scrollTop > 2;
    const down = max - el.scrollTop > 2 && max > 2;
    if (lastRef.current.up === up && lastRef.current.down === down) return;
    lastRef.current = { up, down };
    setCanScrollUp(up);
    setCanScrollDown(down);
  }, []);

  useEffect(() => {
    update();
  });

  useEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    let raf = 0;
    const schedule = () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      if (typeof requestAnimationFrame === 'function') {
        raf = requestAnimationFrame(update);
      } else {
        update();
      }
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    const observeChildren = () => {
      if (!ro) return;
      for (const child of Array.from(el.children)) {
        ro.observe(child);
      }
    };
    observeChildren();
    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            observeChildren();
            schedule();
          })
        : null;
    mo?.observe(el, { childList: true, subtree: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [update]);

  return (
    <div
      className={`soft-scroll-shell ${shellClassName}`.trim()}
      data-can-scroll-up={canScrollUp ? 'true' : 'false'}
      data-can-scroll-down={canScrollDown ? 'true' : 'false'}
    >
      <div
        ref={viewRef}
        className={`soft-scroll ${className}`.trim()}
        onScroll={update}
        {...(ariaLabel ? { 'aria-label': ariaLabel } : {})}
      >
        {children}
      </div>
      {canScrollUp ? (
        <span className="soft-scroll-cue soft-scroll-cue-up" aria-hidden="true" />
      ) : null}
      {canScrollDown ? (
        <span className="soft-scroll-cue soft-scroll-cue-down" aria-hidden="true" />
      ) : null}
    </div>
  );
}
