// Official React Bits (`reactbits.dev/r/SpringCheck-TS-TW.json`)
// adapted to lucide-react <Check /> & Ailora CSS variables (zero @hugeicons dep, zero hand-drawn SVG).
import { useState, type ReactNode } from 'react';
import { m } from 'motion/react';
import { Check } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SpringCheckProps {
  readonly label: ReactNode;
  readonly checked?: boolean | undefined;
  readonly defaultChecked?: boolean | undefined;
  readonly onChange?: ((checked: boolean) => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly boxSize?: number | undefined;
}

export function SpringCheck({
  label,
  checked,
  defaultChecked = false,
  onChange,
  disabled = false,
  ariaLabel,
  className,
  boxSize = 20,
}: SpringCheckProps) {
  const { reduced } = useAiloraMotion();
  const controlled = checked !== undefined;
  const [inner, setInner] = useState(defaultChecked);
  const on = controlled ? checked : inner;

  const toggle = () => {
    if (disabled) return;
    const next = !on;
    if (!controlled) setInner(next);
    onChange?.(next);
  };

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={toggle}
      className={cn(
        'group inline-flex min-h-[44px] items-center gap-2.5 border-0 bg-transparent p-0 text-left cursor-pointer select-none disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    >
      <m.span
        {...(!reduced ? { animate: { scale: on ? [1, 1.14, 1] : 1 } } : {})}
        transition={{ type: 'spring', stiffness: 460, damping: 22 }}
        className={cn(
          'grid shrink-0 place-items-center rounded-[7px] border transition-[background-color,border-color] duration-150',
          on
            ? 'border-[color:var(--ailora-text-primary)] bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_14%,var(--ailora-surface-paper))] text-[color:var(--ailora-text-primary)]'
            : 'border-[color:color-mix(in_srgb,var(--ailora-text-primary)_28%,transparent)] bg-transparent text-transparent group-hover:border-[color:color-mix(in_srgb,var(--ailora-text-primary)_50%,transparent)]',
        )}
        style={{ width: boxSize, height: boxSize }}
        aria-hidden="true"
      >
        <Check
          size={Math.round(boxSize * 0.68)}
          strokeWidth={2.5}
          className={cn(
            'transition-[transform,opacity] duration-150',
            on ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
          )}
        />
      </m.span>
      <span className="relative inline-block min-w-0">
        <span className={cn('transition-opacity duration-200', on ? 'opacity-55' : 'opacity-100')}>
          {label}
        </span>
        <m.span
          aria-hidden="true"
          initial={false}
          animate={{ scaleX: on ? 1 : 0 }}
          transition={reduced ? { duration: 0 } : { duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
          className="pointer-events-none absolute inset-x-0 top-1/2 h-[1.5px] -translate-y-1/2 origin-left rounded-full bg-current opacity-65"
        />
      </span>
    </button>
  );
}
