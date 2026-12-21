import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { useAiloraMotion } from '../../lib/motion-runtime.js';

export interface SlidingNumberProps {
  readonly value: number;
  readonly format: (value: number) => string;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/** Tabular rolling statistic; renders directly with zero animation at `off` / reduced motion. */
export function SlidingNumber({ value, format, className = '', label }: SlidingNumberProps) {
  const motion = useAiloraMotion();
  const [shown, setShown] = useState(value);
  const [direction, setDirection] = useState(1);
  const previousRef = useRef(value);

  useEffect(() => {
    if (value === previousRef.current) return;
    setDirection(value >= previousRef.current ? 1 : -1);
    previousRef.current = value;
    setShown(value);
  }, [value]);

  const formatted = format(value);
  if (motion.reduced) {
    return (
      <span className={`sliding-number tabular-nums ${className}`.trim()} aria-label={label}>
        {formatted}
      </span>
    );
  }

  return (
    <span
      className={`sliding-number tabular-nums ${className}`.trim()}
      aria-label={label ?? formatted}
    >
      <AnimatePresence mode="popLayout" initial={false} custom={direction}>
        <m.span
          key={shown}
          className="sliding-number-item"
          initial={{ y: `${direction * 0.72}em`, opacity: 0 }}
          animate={{ y: '0em', opacity: 1 }}
          exit={{ y: `${direction * -0.72}em`, opacity: 0 }}
          transition={motion.spring}
        >
          {format(shown)}
        </m.span>
      </AnimatePresence>
    </span>
  );
}
