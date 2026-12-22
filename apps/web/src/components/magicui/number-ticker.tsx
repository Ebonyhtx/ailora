// Adapted from Magic UI (`magicui.design/r/number-ticker.json`).
// Smooth spring roll-up for KPI totals in UsageSection (respects reduced motion).
import { useEffect, useRef } from 'react';
import { useMotionValue, useSpring } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface NumberTickerProps {
  readonly value: number;
  readonly startValue?: number | undefined;
  readonly decimalPlaces?: number | undefined;
  readonly prefix?: string | undefined;
  readonly suffix?: string | undefined;
  readonly className?: string | undefined;
}

export function NumberTicker({
  value,
  startValue,
  decimalPlaces = 0,
  prefix = '',
  suffix = '',
  className,
}: NumberTickerProps) {
  const { reduced } = useAiloraMotion();
  const initial = startValue ?? value;
  const ref = useRef<HTMLSpanElement | null>(null);
  const motionValue = useMotionValue(reduced ? value : initial);
  const springValue = useSpring(motionValue, { damping: 42, stiffness: 180 });

  const formatNum = (n: number) =>
    `${prefix}${Intl.NumberFormat('en-US', {
      minimumFractionDigits: decimalPlaces,
      maximumFractionDigits: decimalPlaces,
    }).format(Number(n.toFixed(decimalPlaces)))}${suffix}`;

  useEffect(() => {
    if (reduced) {
      if (ref.current) ref.current.textContent = formatNum(value);
      return;
    }
    motionValue.set(value);
  }, [motionValue, reduced, value, decimalPlaces, prefix, suffix]);

  useEffect(() => {
    if (reduced) return;
    return springValue.on('change', (latest) => {
      if (ref.current) {
        ref.current.textContent = formatNum(latest);
      }
    });
  }, [springValue, reduced, decimalPlaces, prefix, suffix]);

  return (
    <span ref={ref} className={cn('inline-block tabular-nums', className)}>
      {formatNum(reduced ? value : initial)}
    </span>
  );
}
