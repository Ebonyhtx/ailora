// Adapted from React Bits (`reactbits.dev/r/SquishSwitch-TS-TW.json`).
// Tactile stretchy-thumb switch using LazyMotion `m` and Ailora's 44px accessible hit target.
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SquishSwitchProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

export function SquishSwitch({
  checked,
  onCheckedChange,
  ariaLabel,
  disabled,
  className,
}: SquishSwitchProps) {
  const { reduced } = useAiloraMotion();

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-slot="switch"
      data-checked={checked ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      onClick={() => {
        if (!disabled) onCheckedChange(!checked);
      }}
      className={cn(
        'ailora-squish-switch group relative inline-flex h-[44px] w-[48px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/55 focus-visible:rounded-full disabled:cursor-default disabled:opacity-50',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'relative flex h-[22px] w-[40px] items-center rounded-full border p-[2px]',
          checked
            ? 'border-[var(--ailora-accent-seal)] bg-[var(--ailora-accent-seal)]'
            : 'border-[var(--ailora-border-strong)] bg-[var(--ailora-surface-subtle)]',
        )}
      >
        <m.span
          aria-hidden="true"
          data-checked={checked ? '' : undefined}
          className="ailora-squish-switch-thumb block h-[16px] w-[16px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.2)]"
          initial={false}
          animate={
            reduced
              ? { x: checked ? 18 : 0, scaleX: 1, scaleY: 1 }
              : {
                  x: checked ? 18 : 0,
                  scaleX: [1, 1.28, 0.94, 1],
                  scaleY: [1, 0.86, 1.05, 1],
                }
          }
          transition={
            reduced
              ? { duration: 0 }
              : {
                  x: { type: 'spring', stiffness: 520, damping: 32, mass: 0.7 },
                  scaleX: { duration: 0.3, ease: [0.22, 1, 0.36, 1] },
                  scaleY: { duration: 0.3, ease: [0.22, 1, 0.36, 1] },
                }
          }
        />
      </span>
    </button>
  );
}
