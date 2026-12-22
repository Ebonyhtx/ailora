// Adapted from Magic UI (`magicui.design/r/blur-fade.json`).
// GPU-friendly entrance wrapper using LazyMotion `m` and Ailora motion preferences.
import type { CSSProperties, ReactNode } from 'react';
import { m, type MotionStyle, type Variants } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface BlurFadeProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly duration?: number | undefined;
  readonly delay?: number | undefined;
  readonly offset?: number | undefined;
  readonly direction?: 'up' | 'down' | 'left' | 'right' | undefined;
  readonly blur?: string | undefined;
  readonly style?: CSSProperties | undefined;
}

export function BlurFade({
  children,
  className,
  duration,
  delay = 0,
  offset = 6,
  direction = 'up',
  blur = '3px',
  style,
}: BlurFadeProps) {
  const { reduced, soft } = useAiloraMotion();

  const effectiveOffset = soft ? Math.min(offset, 4) : offset;
  const effectiveDuration = duration ?? (soft ? 0.16 : 0.24);
  const axis = direction === 'left' || direction === 'right' ? 'x' : 'y';
  const sign = direction === 'right' || direction === 'down' ? -effectiveOffset : effectiveOffset;

  const variants: Variants = {
    hidden: reduced
      ? { x: 0, y: 0, opacity: 1, filter: 'none' }
      : axis === 'x'
        ? { x: sign, opacity: 0, filter: soft ? 'none' : `blur(${blur})` }
        : { y: sign, opacity: 0, filter: soft ? 'none' : `blur(${blur})` },
    visible:
      axis === 'x' ? { x: 0, opacity: 1, filter: 'none' } : { y: 0, opacity: 1, filter: 'none' },
  };

  return (
    <m.div
      initial={reduced ? false : 'hidden'}
      animate="visible"
      variants={variants}
      transition={
        reduced
          ? { duration: 0 }
          : {
              delay,
              duration: effectiveDuration,
              ease: [0.22, 1, 0.36, 1],
            }
      }
      className={cn(className)}
      {...(style ? { style: style as MotionStyle } : {})}
    >
      {children}
    </m.div>
  );
}
