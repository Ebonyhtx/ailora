// Official React Bits (`reactbits.dev/r/CodeSlots-TS-TW.json`)
// adapted to Ailora's LazyMotion `m` runtime, CSS vars & lucide-react <Check />.
import { useEffect, useId, useRef, useState } from 'react';
import { m } from 'motion/react';
import { Check } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type CodeSlotsStatus = 'idle' | 'error' | 'success';

export interface CodeSlotsProps {
  readonly length?: number | undefined;
  readonly value: string;
  readonly onChange?: ((code: string) => void) | undefined;
  readonly onComplete?: ((code: string) => void) | undefined;
  readonly status?: CodeSlotsStatus | undefined;
  readonly readOnly?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
}

export function CodeSlots({
  length = 6,
  value,
  onChange,
  onComplete,
  status = 'idle',
  readOnly = false,
  disabled = false,
  ariaLabel = '',
  className,
}: CodeSlotsProps) {
  const uid = useId();
  const { reduced } = useAiloraMotion();
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);

  const clean = value.replace(/\D/g, '').slice(0, length);
  const slots = Array.from({ length }, (_, i) => clean[i] ?? '');
  const activeIdx = Math.min(clean.length, length - 1);

  useEffect(() => {
    if (clean.length === length) onComplete?.(clean);
  }, [clean, length, onComplete]);

  return (
    <div
      data-slot="code-slots"
      data-status={status}
      onClick={() => {
        if (!disabled && !readOnly) inputRef.current?.focus();
      }}
      className={cn(
        'relative inline-flex items-center gap-1.5 rounded-2xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] p-1.5',
        !readOnly && !disabled && 'cursor-text',
        focused && 'border-[color:var(--ailora-border-strong)] shadow-[var(--ailora-shadow-soft)]',
        disabled && 'opacity-50',
        className,
      )}
    >
      {!readOnly ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          value={clean}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-describedby={`${uid}-status`}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => {
            const next = e.target.value.replace(/\D/g, '').slice(0, length);
            onChange?.(next);
          }}
          className="absolute inset-0 z-10 size-full cursor-inherit opacity-0 m-0 border-0"
        />
      ) : null}

      {slots.map((ch, idx) => {
        const isActive = !readOnly && focused && idx === activeIdx;
        return (
          <m.span
            key={`${idx}-${ch}`}
            initial={reduced || !ch ? false : { y: 6, opacity: 0.4, scale: 0.92 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            transition={{ type: 'spring', stiffness: 420, damping: 24 }}
            aria-hidden="true"
            className={cn(
              'grid h-11 w-9 place-items-center rounded-xl border text-[19px] font-semibold tabular-nums ailora-mono transition-colors',
              status === 'error'
                ? 'border-[color:var(--ailora-accent-danger)] text-[color:var(--ailora-accent-danger)] bg-[color-mix(in_srgb,var(--ailora-accent-danger)_8%,var(--ailora-surface-paper))]'
                : status === 'success'
                  ? 'border-[color:var(--ailora-accent-sage)] text-[color:var(--ailora-text-primary)] bg-[color-mix(in_srgb,var(--ailora-accent-sage)_10%,var(--ailora-surface-paper))]'
                  : isActive
                    ? 'border-[color:var(--ailora-text-primary)] bg-[var(--ailora-surface-elevated)] text-[color:var(--ailora-text-primary)]'
                    : 'border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-subtle)] text-[color:var(--ailora-text-primary)]',
            )}
          >
            {status === 'success' && idx === length - 1 && !ch ? (
              <Check size={16} aria-hidden="true" />
            ) : ch ? (
              ch
            ) : (
              <span className="h-[2px] w-2 rounded-full bg-current opacity-25" />
            )}
          </m.span>
        );
      })}
      <span id={`${uid}-status`} className="sr-only" aria-live="polite">
        {clean.length} / {length}
      </span>
    </div>
  );
}
