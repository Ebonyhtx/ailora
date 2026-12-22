// Official Magic UI (`magicui.design/r/animated-beam.json`)
// adapted to Ailora's LazyMotion `m` runtime & `useAiloraMotion()` (`full/soft/off`).
import { useEffect, useId, useState, type RefObject } from 'react';
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface AnimatedBeamProps {
  readonly className?: string | undefined;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly fromRef: RefObject<HTMLElement | null>;
  readonly toRef: RefObject<HTMLElement | null>;
  readonly curvature?: number | undefined;
  readonly reverse?: boolean | undefined;
  readonly pathColor?: string | undefined;
  readonly pathWidth?: number | undefined;
  readonly pathOpacity?: number | undefined;
  readonly gradientStartColor?: string | undefined;
  readonly gradientStopColor?: string | undefined;
  readonly delay?: number | undefined;
  readonly duration?: number | undefined;
  readonly startXOffset?: number | undefined;
  readonly startYOffset?: number | undefined;
  readonly endXOffset?: number | undefined;
  readonly endYOffset?: number | undefined;
  readonly anchorMode?: 'center' | 'edge' | undefined;
}

export function AnimatedBeam({
  className,
  containerRef,
  fromRef,
  toRef,
  curvature = 0,
  reverse = false,
  duration = 3.2,
  delay = 0,
  pathColor = 'var(--ailora-border-strong)',
  pathWidth = 1.75,
  pathOpacity = 0.35,
  gradientStartColor = '#ffaa40',
  gradientStopColor = '#9c40ff',
  startXOffset = 0,
  startYOffset = 0,
  endXOffset = 0,
  endYOffset = 0,
  anchorMode = 'center',
}: AnimatedBeamProps) {
  const id = useId();
  const { reduced } = useAiloraMotion();
  const [pathD, setPathD] = useState('');
  const [coords, setCoords] = useState({ startX: 0, startY: 0, endX: 1, endY: 1 });
  const [svgDimensions, setSvgDimensions] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const updatePath = () => {
      const container = containerRef.current;
      const from = fromRef.current;
      const to = toRef.current;
      if (!container || !from || !to) return;
      const containerRect = container.getBoundingClientRect();
      const rectA = from.getBoundingClientRect();
      const rectB = to.getBoundingClientRect();
      if (containerRect.width === 0 || containerRect.height === 0) return;

      setSvgDimensions({ width: containerRect.width, height: containerRect.height });
      const startX =
        anchorMode === 'edge'
          ? rectA.right - containerRect.left + startXOffset
          : rectA.left - containerRect.left + rectA.width / 2 + startXOffset;
      const startY = rectA.top - containerRect.top + rectA.height / 2 + startYOffset;
      const endX =
        anchorMode === 'edge'
          ? rectB.left - containerRect.left + endXOffset
          : rectB.left - containerRect.left + rectB.width / 2 + endXOffset;
      const endY = rectB.top - containerRect.top + rectB.height / 2 + endYOffset;

      setCoords({ startX, startY, endX, endY });
      const midX = (startX + endX) / 2;
      if (anchorMode === 'edge') {
        setPathD(`M ${startX},${startY} C ${midX},${startY} ${midX},${endY} ${endX},${endY}`);
      } else {
        const controlY = (startY + endY) / 2 - curvature;
        setPathD(`M ${startX},${startY} Q ${midX},${controlY} ${endX},${endY}`);
      }
    };

    const observer = new ResizeObserver(updatePath);
    if (containerRef.current) observer.observe(containerRef.current);
    updatePath();
    return () => observer.disconnect();
  }, [
    anchorMode,
    containerRef,
    fromRef,
    toRef,
    curvature,
    startXOffset,
    startYOffset,
    endXOffset,
    endYOffset,
  ]);

  if (!pathD || svgDimensions.width === 0) return null;

  return (
    <svg
      aria-hidden="true"
      fill="none"
      width={svgDimensions.width}
      height={svgDimensions.height}
      xmlns="http://www.w3.org/2000/svg"
      className={cn('pointer-events-none absolute top-0 left-0 transform-gpu', className)}
      viewBox={`0 0 ${svgDimensions.width} ${svgDimensions.height}`}
    >
      <path
        d={pathD}
        stroke={pathColor}
        strokeWidth={pathWidth}
        strokeOpacity={pathOpacity}
        strokeLinecap="round"
      />
      <path
        d={pathD}
        strokeWidth={pathWidth + 0.6}
        stroke={`url(#${id})`}
        strokeOpacity="0.95"
        strokeLinecap="round"
      />
      <defs>
        <m.linearGradient
          id={id}
          gradientUnits="userSpaceOnUse"
          initial={{
            x1: coords.startX,
            x2: coords.startX + (coords.endX - coords.startX) * 0.45,
            y1: coords.startY,
            y2: coords.endY,
          }}
          animate={
            reduced
              ? { x1: coords.startX, x2: coords.endX, y1: coords.startY, y2: coords.endY }
              : reverse
                ? {
                    x1: [coords.endX, coords.startX],
                    x2: [coords.endX + 40, coords.startX - 40],
                    y1: [coords.endY, coords.startY],
                    y2: [coords.endY, coords.startY],
                  }
                : {
                    x1: [coords.startX - 24, coords.endX],
                    x2: [coords.startX + 36, coords.endX + 48],
                    y1: [coords.startY, coords.endY],
                    y2: [coords.startY, coords.endY],
                  }
          }
          transition={
            reduced
              ? { duration: 0 }
              : {
                  delay,
                  duration,
                  ease: [0.16, 1, 0.3, 1],
                  repeat: Infinity,
                  repeatDelay: 0.4,
                }
          }
        >
          <stop stopColor={gradientStartColor} stopOpacity="0" />
          <stop stopColor={gradientStartColor} />
          <stop offset="45%" stopColor={gradientStopColor} />
          <stop offset="100%" stopColor={gradientStopColor} stopOpacity="0" />
        </m.linearGradient>
      </defs>
    </svg>
  );
}
