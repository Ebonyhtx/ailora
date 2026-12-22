// Official Aceternity UI (`ui.aceternity.com/registry/stateful-button.json`)
// adapted to Ailora's `Button` (RippleButton), lucide-react icons & LazyMotion `m`.
import { AnimatePresence, m } from 'motion/react';
import { Check, LoaderCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button, type ButtonProps } from '../ui/button.js';
import { cn } from '@/lib/utils.js';

export type StatefulButtonState = 'idle' | 'loading' | 'success';

export interface StatefulButtonProps extends ButtonProps {
  readonly state?: StatefulButtonState | undefined;
  readonly loadingLabel?: ReactNode;
  readonly successLabel?: ReactNode;
}

export function StatefulButton({
  state = 'idle',
  loadingLabel,
  successLabel,
  children,
  disabled,
  className,
  ...props
}: StatefulButtonProps) {
  return (
    <Button
      data-slot="stateful-button"
      data-state={state}
      disabled={disabled || state === 'loading'}
      className={cn('relative overflow-hidden', className)}
      {...props}
    >
      <AnimatePresence mode="wait" initial={false}>
        {state === 'loading' ? (
          <m.span
            key="loading"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.14 }}
            className="inline-flex items-center gap-1.5"
          >
            <LoaderCircle
              size={14}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{loadingLabel ?? children}</span>
          </m.span>
        ) : state === 'success' ? (
          <m.span
            key="success"
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.16 }}
            className="inline-flex items-center gap-1.5"
          >
            <Check size={14} aria-hidden="true" />
            <span>{successLabel ?? children}</span>
          </m.span>
        ) : (
          <m.span
            key="idle"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.14 }}
            className="inline-flex items-center gap-1.5"
          >
            {children}
          </m.span>
        )}
      </AnimatePresence>
    </Button>
  );
}
