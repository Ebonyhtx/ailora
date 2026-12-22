// Official React Bits (`reactbits.dev/r/FlipCard-TS-TW.json`)
// adapted to Ailora's motion runtime (`full/soft/off`) & responsive grid sizing.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type FlipCardAxis = 'x' | 'y';

export interface FlipCardProps {
  readonly front?: ReactNode;
  readonly back?: ReactNode;
  readonly flipped?: boolean | undefined;
  readonly defaultFlipped?: boolean | undefined;
  readonly onFlipChange?: ((flipped: boolean) => void) | undefined;
  readonly axis?: FlipCardAxis | undefined;
  readonly tilt?: boolean | undefined;
  readonly tiltMax?: number | undefined;
  readonly glare?: boolean | undefined;
  readonly glareOpacity?: number | undefined;
  readonly perspective?: number | undefined;
  readonly stiffness?: number | undefined;
  readonly damping?: number | undefined;
  readonly radius?: number | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}

export function FlipCard({
  front = null,
  back = null,
  flipped,
  defaultFlipped = false,
  onFlipChange,
  axis = 'y',
  glareOpacity = 0.16,
  perspective = 1100,
  stiffness = 190,
  damping = 22,
  radius = 20,
  className,
  style,
}: FlipCardProps) {
  const { reduced } = useAiloraMotion();
  const controlled = flipped !== undefined;
  const [inner, setInner] = useState(defaultFlipped);
  const shown = controlled ? flipped : inner;
  const prevShownRef = useRef(shown);

  useEffect(() => {
    if (prevShownRef.current === shown) return;
    prevShownRef.current = shown;
    if (!controlled) {
      setInner(shown);
      onFlipChange?.(shown);
    }
  }, [shown, controlled, onFlipChange]);

  return (
    <div
      className={cn('relative w-full h-full select-none', className)}
      data-slot="flip-card"
      data-flipped={shown ? 'true' : 'false'}
      style={
        {
          '--fc-radius': `${radius}px`,
          '--fc-glare': glareOpacity,
          ...style,
        } as CSSProperties
      }
    >
      <m.div
        className="relative w-full h-full"
        animate={{
          rotateY: axis === 'y' && shown ? 180 : 0,
          rotateX: axis === 'x' && shown ? 180 : 0,
        }}
        transition={reduced ? { duration: 0 } : { type: 'spring', stiffness, damping }}
        style={{
          transformPerspective: perspective,
          transformStyle: 'preserve-3d',
        }}
      >
        <div
          className={cn(
            'relative w-full h-full overflow-hidden rounded-[var(--fc-radius)] [backface-visibility:hidden] [-webkit-backface-visibility:hidden]',
            shown && 'pointer-events-none',
          )}
          aria-hidden={shown}
          inert={shown}
        >
          {front}
        </div>
        <div
          className={cn(
            'absolute inset-0 overflow-hidden rounded-[var(--fc-radius)] [backface-visibility:hidden] [-webkit-backface-visibility:hidden]',
            !shown && 'pointer-events-none',
          )}
          style={{ transform: axis === 'x' ? 'rotateX(180deg)' : 'rotateY(180deg)' }}
          aria-hidden={!shown}
          inert={!shown}
        >
          {back}
        </div>
      </m.div>
    </div>
  );
}

export default FlipCard;
