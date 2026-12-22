// Official React Bits (`reactbits.dev/r/BellToggle-TS-TW.json`)
// adapted to lucide-react <Bell /> / <BellOff />, LazyMotion `m` & Ailora CSS vars.
import { m } from 'motion/react';
import { Bell, BellOff } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface BellToggleProps {
  readonly pressed: boolean;
  readonly onChange: (next: boolean) => void;
  readonly onLabel: string;
  readonly offLabel: string;
  readonly count?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

export function BellToggle({
  pressed,
  onChange,
  onLabel,
  offLabel,
  count = 0,
  disabled = false,
  className,
}: BellToggleProps) {
  const { reduced } = useAiloraMotion();

  return (
    <button
      type="button"
      data-slot="bell-toggle"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={() => onChange(!pressed)}
      className={cn(
        'inline-flex h-[34px] min-h-[34px] items-center gap-1.5 rounded-full border px-3 text-xs font-medium cursor-pointer transition-colors disabled:opacity-50',
        pressed
          ? 'border-[color:var(--ailora-border-strong)] bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_9%,var(--ailora-surface-paper))] text-[color:var(--ailora-text-primary)]'
          : 'border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] text-[color:var(--ailora-text-secondary)] hover:text-[color:var(--ailora-text-primary)]',
        className,
      )}
    >
      <m.span
        key={String(pressed)}
        initial={reduced ? false : { rotate: pressed ? -18 : 0, scale: 0.9 }}
        {...(!reduced
          ? { animate: { rotate: pressed ? [0, 14, -10, 6, -3, 0] : 0, scale: 1 } }
          : {})}
        transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
        className="inline-flex shrink-0"
        aria-hidden="true"
      >
        {pressed ? <Bell size={14} /> : <BellOff size={14} />}
      </m.span>
      <span>{pressed ? onLabel : offLabel}</span>
      {pressed && count > 0 ? (
        <span className="rounded-full bg-[color:var(--ailora-accent-seal)] px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums">
          {count > 9 ? '9+' : count}
        </span>
      ) : null}
    </button>
  );
}
