// Official React Bits (`reactbits.dev/r/SwipeToast-TS-TW.json`)
// adapted to lucide-react icons, LazyMotion `m` & Ailora CSS vars.
import { useEffect, useRef, type ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { X } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SwipeToastProps {
  readonly open: boolean;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actionLabel?: string | undefined;
  readonly closeLabel: string;
  readonly onAction?: (() => void) | undefined;
  readonly onClose: () => void;
  readonly duration?: number | undefined;
  readonly className?: string | undefined;
}

export function SwipeToast({
  open,
  title,
  description,
  actionLabel,
  closeLabel,
  onAction,
  onClose,
  duration = 4500,
  className,
}: SwipeToastProps) {
  const { reduced } = useAiloraMotion();
  const fuseRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || duration <= 0) return;
    if (!reduced && fuseRef.current && typeof fuseRef.current.animate === 'function') {
      const anim = fuseRef.current.animate(
        [{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }],
        { duration, easing: 'linear', fill: 'forwards' },
      );
      anim.onfinish = () => onCloseRef.current();
      return () => anim.cancel();
    }
    timerRef.current = window.setTimeout(() => onCloseRef.current(), duration);
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [duration, open, reduced]);

  return (
    <AnimatePresence>
      {open ? (
        <m.div
          role="status"
          aria-live="polite"
          data-slot="swipe-toast"
          initial={reduced ? { opacity: 1 } : { opacity: 0, y: 20, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.96 }}
          transition={{ type: 'spring', stiffness: 360, damping: 28 }}
          drag={reduced ? false : 'y'}
          dragConstraints={{ top: 0, bottom: 80 }}
          dragElastic={0.2}
          onDragEnd={(_, info) => {
            if (info.offset.y > 42 || info.velocity.y > 260) onClose();
          }}
          className={cn(
            'fixed right-4 sm:right-6 bottom-[calc(76px+env(safe-area-inset-bottom,0px))] sm:bottom-6 z-[95] flex min-w-[280px] max-w-[calc(100vw-32px)] sm:max-w-[380px] items-center gap-3 overflow-hidden rounded-2xl border border-[color:var(--ailora-border-strong)] bg-[var(--ailora-surface-elevated)] px-3.5 py-2.5 text-xs text-[color:var(--ailora-text-primary)] shadow-[var(--ailora-shadow-lifted)]',
            className,
          )}
        >
          <div className="min-w-0 flex-1">
            <div className="font-medium truncate">{title}</div>
            {description ? (
              <div className="text-xs text-[color:var(--ailora-text-muted)] truncate">
                {description}
              </div>
            ) : null}
          </div>
          {actionLabel && onAction ? (
            <button
              type="button"
              onClick={() => {
                onAction();
                onClose();
              }}
              className="shrink-0 rounded-full border border-[color:var(--ailora-border-strong)] bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_8%,var(--ailora-surface-paper))] px-3 py-1 text-xs font-medium text-[color:var(--ailora-text-primary)] cursor-pointer hover:bg-[var(--ailora-surface-subtle)]"
            >
              {actionLabel}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={closeLabel}
            onClick={onClose}
            className="grid size-7 shrink-0 place-items-center rounded-lg border-0 bg-transparent text-[color:var(--ailora-text-muted)] cursor-pointer hover:bg-[var(--ailora-surface-subtle)] hover:text-[color:var(--ailora-text-primary)]"
          >
            <X size={14} aria-hidden="true" />
          </button>
          {duration > 0 ? (
            <span
              ref={fuseRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-[color:var(--ailora-accent-seal)]"
            />
          ) : null}
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
