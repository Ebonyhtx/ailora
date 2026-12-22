// Adapted from Motion Primitives (`motion-primitives.com/c/border-trail.json`).
import type * as React from 'react';
import { m, type MotionStyle, type Transition } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface BorderTrailProps {
  readonly className?: string | undefined;
  readonly size?: number | undefined;
  readonly transition?: Transition | undefined;
  readonly style?: MotionStyle | undefined;
}

export function BorderTrail({ className, size = 56, transition, style }: BorderTrailProps) {
  const { reduced } = useAiloraMotion();
  if (reduced) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 rounded-[inherit] border border-transparent [mask-clip:padding-box,border-box] [mask-composite:intersect] [mask-image:linear-gradient(transparent,transparent),linear-gradient(#000,#000)]"
    >
      <m.div
        className={cn(
          'absolute aspect-square bg-[color-mix(in_srgb,var(--ailora-text-primary)_46%,transparent)]',
          className,
        )}
        style={{
          width: size,
          offsetPath: `rect(0 auto auto 0 round ${size}px)`,
          ...style,
        }}
        animate={{ offsetDistance: ['0%', '100%'] }}
        transition={
          transition ?? {
            repeat: Infinity,
            duration: 5.2,
            ease: 'linear',
          }
        }
      />
    </div>
  );
}
