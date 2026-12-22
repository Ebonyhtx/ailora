// Official Magic UI (`magicui.design/r/animated-circular-progress-bar.json`)
// adapted to Ailora CSS vars & calm monochrome/theme styling (allowlisted percentage gauge).
import { cn } from '@/lib/utils.js';

export interface AnimatedCircularProgressBarProps {
  readonly max?: number | undefined;
  readonly min?: number | undefined;
  readonly value: number;
  readonly size?: number | undefined;
  readonly gaugePrimaryColor?: string | undefined;
  readonly gaugeSecondaryColor?: string | undefined;
  readonly className?: string | undefined;
}

export function AnimatedCircularProgressBar({
  max = 100,
  min = 0,
  value,
  size = 56,
  gaugePrimaryColor = 'var(--ailora-text-primary)',
  gaugeSecondaryColor = 'var(--ailora-border-subtle)',
  className,
}: AnimatedCircularProgressBarProps) {
  const safeSpan = Math.max(1, max - min);
  const pct = Math.max(0, Math.min(100, Math.round(((value - min) / safeSpan) * 100)));
  const r = 42;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference - (pct / 100) * circumference;

  return (
    <div
      data-slot="circular-progress"
      className={cn('relative inline-grid place-items-center tabular-nums', className)}
      style={{ width: size, height: size }}
    >
      <svg className="size-full -rotate-90" viewBox="0 0 100 100" fill="none" aria-hidden="true">
        <circle cx="50" cy="50" r={r} stroke={gaugeSecondaryColor} strokeWidth="9" />
        <circle
          cx="50"
          cy="50"
          r={r}
          stroke={gaugePrimaryColor}
          strokeWidth="9"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={{ transition: 'stroke-dashoffset 480ms cubic-bezier(0.22, 1, 0.36, 1)' }}
        />
      </svg>
      <span className="absolute text-[11px] font-semibold text-[color:var(--ailora-text-primary)]">
        {pct}%
      </span>
    </div>
  );
}
