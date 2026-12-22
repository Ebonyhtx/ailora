// Adapted from Motion Primitives (`motion-primitives.com/c/transition-panel.json`).
import type * as React from 'react';
import { AnimatePresence, m, type Transition, type Variant } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface TransitionPanelProps {
  readonly children: ReadonlyArray<React.ReactNode>;
  readonly activeIndex: number;
  readonly className?: string | undefined;
  readonly transition?: Transition | undefined;
  readonly variants?:
    { readonly enter: Variant; readonly center: Variant; readonly exit: Variant } | undefined;
}

export function TransitionPanel({
  children,
  activeIndex,
  className,
  transition,
  variants,
}: TransitionPanelProps) {
  const { reduced, soft } = useAiloraMotion();

  if (reduced) {
    return <div className={cn('relative', className)}>{children[activeIndex]}</div>;
  }

  const effectiveVariants = variants ?? {
    enter: { opacity: 0, y: soft ? 4 : 8, filter: soft ? 'none' : 'blur(2px)' },
    center: { opacity: 1, y: 0, filter: 'blur(0px)' },
    exit: { opacity: 0, y: soft ? -3 : -6, filter: soft ? 'none' : 'blur(2px)' },
  };

  return (
    <div className={cn('relative', className)}>
      <AnimatePresence initial={false} mode="wait">
        <m.div
          key={activeIndex}
          variants={effectiveVariants}
          initial="enter"
          animate="center"
          exit="exit"
          transition={
            transition ?? {
              duration: soft ? 0.14 : 0.2,
              ease: [0.22, 1, 0.36, 1],
            }
          }
        >
          {children[activeIndex]}
        </m.div>
      </AnimatePresence>
    </div>
  );
}
