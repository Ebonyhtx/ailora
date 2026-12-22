// Adapted from React Bits (`reactbits.dev/r/StatusMark-TS-TW.json`) — 3-state animated step symbol:
// idle dashed ring -> running progress arc -> done crisp check / failed cross.
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type StatusMarkStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface StatusMarkProps {
  readonly status: StatusMarkStatus;
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

export function StatusMark({ status, size = 20, className }: StatusMarkProps) {
  const { reduced } = useAiloraMotion();
  const stroke =
    status === 'failed'
      ? 'var(--ailora-accent-danger)'
      : status === 'done'
        ? 'var(--ailora-text-primary)'
        : status === 'running'
          ? 'var(--ailora-text-primary)'
          : 'color-mix(in srgb, var(--ailora-text-primary) 34%, transparent)';

  return (
    <span
      data-status-mark={status}
      aria-hidden="true"
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center rounded-full',
        className,
      )}
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={cn(status === 'running' && !reduced ? 'animate-spin' : '')}
        style={status === 'running' && !reduced ? { animationDuration: '1.15s' } : undefined}
      >
        {status === 'pending' || status === 'cancelled' ? (
          <circle
            cx="12"
            cy="12"
            r="8.5"
            stroke={stroke}
            strokeWidth="1.75"
            strokeDasharray={status === 'pending' ? '3.5 3.5' : undefined}
            opacity={status === 'cancelled' ? 0.5 : 0.85}
          />
        ) : status === 'running' ? (
          <>
            <circle
              cx="12"
              cy="12"
              r="8.5"
              stroke="color-mix(in srgb, var(--ailora-text-primary) 24%, transparent)"
              strokeWidth="1.9"
            />
            <path
              d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"
              stroke={stroke}
              strokeWidth="2"
              strokeLinecap="round"
            />
          </>
        ) : (
          <circle
            cx="12"
            cy="12"
            r="8.5"
            fill={
              status === 'failed'
                ? 'color-mix(in srgb, var(--ailora-accent-danger) 10%, transparent)'
                : 'color-mix(in srgb, var(--ailora-text-primary) 7%, var(--ailora-surface-paper))'
            }
            stroke={stroke}
            strokeWidth="1.65"
          />
        )}
        {status === 'done' ? (
          <m.path
            d="M8.2 12.2l2.6 2.6 5.2-5.4"
            stroke={stroke}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced ? false : { pathLength: 0, opacity: 0.4 }}
            animate={{ pathLength: 1, opacity: 1 }}
            transition={reduced ? { duration: 0 } : { duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
          />
        ) : null}
        {status === 'failed' ? (
          <m.path
            d="M9 9l6 6M15 9l-6 6"
            stroke={stroke}
            strokeWidth="1.9"
            strokeLinecap="round"
            initial={reduced ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={reduced ? { duration: 0 } : { duration: 0.22, ease: 'easeOut' }}
          />
        ) : null}
      </svg>
    </span>
  );
}
