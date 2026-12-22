// Official Magic UI (`magicui.design/r/animated-list.json`)
// adapted to Ailora's LazyMotion `m` runtime & `useAiloraMotion()` (`full/soft/off`).
import React, { type ComponentPropsWithoutRef } from 'react';
import { AnimatePresence, m, type HTMLMotionProps } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface AnimatedListItemProps extends HTMLMotionProps<'li'> {
  readonly children: React.ReactNode;
  readonly className?: string | undefined;
}

export function AnimatedListItem({ children, className, ...props }: AnimatedListItemProps) {
  const { reduced, intensity } = useAiloraMotion();
  return (
    <m.li
      layout
      initial={
        reduced ? { opacity: 1 } : { scale: intensity === 'soft' ? 0.96 : 0.92, opacity: 0, y: -6 }
      }
      animate={{ scale: 1, opacity: 1, y: 0, originY: 0 }}
      exit={reduced ? { opacity: 0 } : { scale: 0.94, opacity: 0, y: -4 }}
      transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 360, damping: 32 }}
      className={cn('w-full list-none', className)}
      {...props}
    >
      {children}
    </m.li>
  );
}

export interface AnimatedListProps extends ComponentPropsWithoutRef<'div'> {
  readonly children: React.ReactNode;
}

export function AnimatedList({ children, className, ...props }: AnimatedListProps) {
  return (
    <div
      data-slot="animated-list"
      className={cn('flex flex-col gap-2 w-full', className)}
      {...props}
    >
      <AnimatePresence initial={false}>{children}</AnimatePresence>
    </div>
  );
}
