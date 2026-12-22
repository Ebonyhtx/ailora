import type { HTMLAttributes, ReactNode } from 'react';
import { useTiltSpotlight } from '../../lib/use-tilt-spotlight.js';

export interface TiltCardProps extends HTMLAttributes<HTMLDivElement> {
  readonly children: ReactNode;
}

/** Card shell combining desktop-only <=2.5deg tilt and React Bits spotlight (no border beam on cards). */
export function TiltCard({ className = '', children, ...rest }: TiltCardProps) {
  const tilt = useTiltSpotlight<HTMLDivElement>();
  return (
    <div
      {...rest}
      ref={tilt.ref}
      className={`tilt-spotlight rb-spotlight-card relative ${className}`.trim()}
      onPointerMove={(event) => {
        rest.onPointerMove?.(event);
        tilt.onPointerMove(event);
        if (event.pointerType === 'mouse') {
          const rect = event.currentTarget.getBoundingClientRect();
          event.currentTarget.style.setProperty('--rb-mx', `${event.clientX - rect.left}px`);
          event.currentTarget.style.setProperty('--rb-my', `${event.clientY - rect.top}px`);
        }
      }}
      onPointerLeave={(event) => {
        rest.onPointerLeave?.(event);
        tilt.onPointerLeave(event);
      }}
    >
      <span aria-hidden="true" className="rb-spotlight-layer" />
      {children}
    </div>
  );
}
