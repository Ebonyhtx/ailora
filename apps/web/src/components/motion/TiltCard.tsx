import type { HTMLAttributes, ReactNode } from 'react';
import { useTiltSpotlight } from '../../lib/use-tilt-spotlight.js';

export interface TiltCardProps extends HTMLAttributes<HTMLDivElement> {
  readonly children: ReactNode;
}

/** Card shell combining desktop-only <=2.5deg tilt with a restrained warm pointer spotlight. */
export function TiltCard({ className = '', children, ...rest }: TiltCardProps) {
  const tilt = useTiltSpotlight<HTMLDivElement>();
  return (
    <div
      {...rest}
      ref={tilt.ref}
      className={`tilt-spotlight ${className}`.trim()}
      onPointerMove={(event) => {
        rest.onPointerMove?.(event);
        tilt.onPointerMove(event);
      }}
      onPointerLeave={(event) => {
        rest.onPointerLeave?.(event);
        tilt.onPointerLeave(event);
      }}
    >
      {children}
    </div>
  );
}
