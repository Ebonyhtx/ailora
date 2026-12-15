import { CircleNotch } from '@phosphor-icons/react';

export interface SpinnerProps {
  readonly size?: number;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * Shared busy indicator aligned with shadcn's Spinner contract, using Phosphor
 * and Ailora's reduced-motion rules.
 */
export function Spinner({ size = 16, className = '', label }: SpinnerProps) {
  return (
    <CircleNotch
      data-slot="spinner"
      size={size}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`animate-spin motion-reduce:animate-none shrink-0 ${className}`.trim()}
    />
  );
}
