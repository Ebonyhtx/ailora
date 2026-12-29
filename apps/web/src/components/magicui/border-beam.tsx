// Official Magic UI (`magicui.design/r/border-beam.json`) visual effect rebuilt as a strict
// outer ring behind an opaque inner pill (`p-[2px]` host wrapper).
// Physically impossible for any pixel of the gradient to leak inside the input box corners.
// User-preserved signature effect: keep enabled unless the user explicitly asks to remove it.
import type { CSSProperties } from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface BorderBeamProps {
  readonly duration?: number | undefined;
  readonly delay?: number | undefined;
  readonly colorFrom?: string | undefined;
  readonly colorTo?: string | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly reverse?: boolean | undefined;
}

export function BorderBeam({
  className,
  duration = 4.6,
  delay = 0,
  colorFrom = '#ffaa40',
  colorTo = '#9c40ff',
  style,
  reverse = false,
}: BorderBeamProps) {
  const { reduced } = useAiloraMotion();
  if (reduced) return null;

  return (
    <span
      aria-hidden="true"
      className={cn(
        'ailora-border-beam-fill pointer-events-none',
        reverse ? 'ailora-border-beam-reverse' : '',
        className,
      )}
      style={
        {
          '--bb-from': colorFrom,
          '--bb-to': colorTo,
          '--bb-duration': `${duration}s`,
          '--bb-delay': `${-delay}s`,
          ...style,
        } as CSSProperties
      }
    />
  );
}
