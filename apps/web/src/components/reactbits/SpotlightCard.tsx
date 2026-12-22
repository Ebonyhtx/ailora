// Adapted from React Bits (`reactbits.dev/r/SpotlightCard-TS-TW.json`).
// Lightweight CSS-only radial mouse spotlight for interactive cards (zero heavy RAF loop).
import { useCallback, type CSSProperties, type ReactNode } from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SpotlightCardProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly spotlightSize?: number | undefined;
  readonly style?: CSSProperties | undefined;
}

export function SpotlightCard({
  children,
  className,
  spotlightSize = 220,
  style,
}: SpotlightCardProps) {
  const { reduced } = useAiloraMotion();

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (reduced || e.pointerType !== 'mouse') return;
      const rect = e.currentTarget.getBoundingClientRect();
      e.currentTarget.style.setProperty('--rb-mx', `${e.clientX - rect.left}px`);
      e.currentTarget.style.setProperty('--rb-my', `${e.clientY - rect.top}px`);
    },
    [reduced],
  );

  return (
    <div
      className={cn('rb-spotlight-card group relative overflow-hidden', className)}
      style={{ '--rb-size': `${spotlightSize}px`, ...style } as CSSProperties}
      onPointerMove={onPointerMove}
    >
      <span aria-hidden="true" className="rb-spotlight-layer" />
      <div className="relative z-[1] h-full w-full">{children}</div>
    </div>
  );
}
