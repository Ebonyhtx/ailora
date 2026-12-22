// Adapted from Magic UI (`magicui.design/r/animated-shiny-text.json`).
// Subtle calm ink shimmer for active working/checking status captions.
import type { ComponentPropsWithoutRef, CSSProperties } from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface AnimatedShinyTextProps extends ComponentPropsWithoutRef<'span'> {
  readonly shimmerWidth?: number | undefined;
}

export function AnimatedShinyText({
  children,
  className,
  shimmerWidth = 96,
  style,
  ...props
}: AnimatedShinyTextProps) {
  const { reduced } = useAiloraMotion();

  if (reduced) {
    return (
      <span className={cn(className)} style={style} {...props}>
        {children}
      </span>
    );
  }

  return (
    <span
      style={
        {
          '--shiny-width': `${shimmerWidth}px`,
          ...style,
        } as CSSProperties
      }
      className={cn(
        'ailora-shiny-text motion-reduce:animate-none motion-reduce:bg-none',
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}
