// Official React Bits (`reactbits.dev/r/Shredder-TS-TW.json`) visual paper-strip clear effect
// adapted safely to LazyMotion `m` CSS strips (zero canvas/foreignObject XSS surface, respects reduced motion).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Trash2 } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface ShredderProps {
  readonly label: string;
  readonly onShred: () => void;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly icon?: ReactNode;
  readonly 'aria-label'?: string | undefined;
}

export function ShredderButton({
  label,
  onShred,
  disabled = false,
  className,
  icon,
  'aria-label': ariaLabel,
}: ShredderProps) {
  const { reduced } = useAiloraMotion();
  const [shredding, setShredding] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const trigger = () => {
    if (disabled) return;
    // Dispatch immediately so optimistic row exit & slot-preserving rollback stay synchronous;
    // paper-strip shred particles play alongside without delaying state transitions or retries.
    onShred();
    if (reduced) return;
    setShredding(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setShredding(false);
    }, 420);
  };

  return (
    <button
      type="button"
      data-slot="shredder-button"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={trigger}
      className={cn(
        'relative inline-flex items-center gap-1 overflow-visible rounded-full border-0 bg-transparent px-2 py-1 text-xs font-medium text-[color:var(--ailora-text-muted)] cursor-pointer transition-colors hover:bg-[var(--ailora-surface-subtle)] hover:text-[color:var(--ailora-text-primary)] disabled:opacity-50',
        className,
      )}
    >
      {icon ?? <Trash2 size={12} aria-hidden="true" />}
      {label ? <span>{label}</span> : null}
      <AnimatePresence>
        {shredding ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -inset-x-1 top-full z-30 flex justify-between gap-0.5 pt-0.5"
          >
            {[0, 1, 2, 3, 4, 5].map((strip) => (
              <m.span
                key={strip}
                initial={{ y: -4, opacity: 0.96, rotate: 0, scaleY: 1 }}
                animate={{
                  y: 26 + (strip % 3) * 8,
                  opacity: 0,
                  rotate: (strip % 2 === 0 ? -1 : 1) * (12 + strip * 4),
                  scaleY: 0.65,
                }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.42, delay: strip * 0.025, ease: [0.4, 0, 1, 1] }}
                className="h-4 w-2 rounded-[2px] border border-[color:var(--ailora-border-subtle)] bg-[color:var(--ailora-surface-elevated)] shadow-sm"
              />
            ))}
          </span>
        ) : null}
      </AnimatePresence>
    </button>
  );
}
