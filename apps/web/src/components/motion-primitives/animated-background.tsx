// Adapted from Motion Primitives (`motion-primitives.com/c/animated-background.json`).
// Smooth layoutId sliding indicator for segmented controls, nav groups, and tabs.
import {
  Children,
  cloneElement,
  isValidElement,
  useId,
  type ReactElement,
  type ReactNode,
} from 'react';
import { m, type Transition } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface AnimatedBackgroundItemProps {
  readonly 'data-id': string;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
  readonly onClick?: (() => void) | undefined;
}

export interface AnimatedBackgroundProps {
  readonly children:
    | ReadonlyArray<ReactElement<AnimatedBackgroundItemProps>>
    | ReactElement<AnimatedBackgroundItemProps>;
  readonly value: string;
  readonly className?: string | undefined;
  readonly transition?: Transition | undefined;
  readonly layoutIdPrefix?: string | undefined;
}

export function AnimatedBackground({
  children,
  value,
  className,
  transition,
  layoutIdPrefix,
}: AnimatedBackgroundProps) {
  const { reduced, spring } = useAiloraMotion();
  const autoId = useId();
  const idBase = layoutIdPrefix ?? autoId;

  return (
    <>
      {Children.map(children, (child) => {
        if (!isValidElement<AnimatedBackgroundItemProps>(child)) return child;
        const id = child.props['data-id'];
        const active = value === id;
        return cloneElement(
          child,
          {
            className: cn('relative', child.props.className),
          },
          <>
            {active ? (
              reduced ? (
                <span
                  key="mp-pill-static"
                  data-mp-pill="true"
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute inset-0 rounded-[inherit]',
                    className,
                  )}
                />
              ) : (
                <m.span
                  key="mp-pill-motion"
                  data-mp-pill="true"
                  aria-hidden="true"
                  layoutId={`mp-bg-${idBase}`}
                  className={cn(
                    'pointer-events-none absolute inset-0 rounded-[inherit]',
                    className,
                  )}
                  transition={transition ?? spring}
                  initial={false}
                  animate={{ opacity: 1 }}
                />
              )
            ) : null}
            <span className="relative z-[1] inline-flex items-center justify-center gap-1.5">
              {child.props.children}
            </span>
          </>,
        );
      })}
    </>
  );
}
