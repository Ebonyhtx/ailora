// Official Motion Primitives (`motion-primitives.com/c/magnetic.json`)
// adapted to Ailora's LazyMotion `m` runtime, fine pointers & `full/soft/off` intensity.
import { useRef, type ReactNode } from 'react';
import { m, useMotionValue, useSpring } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface MagneticProps {
  readonly children: ReactNode;
  readonly intensity?: number | undefined;
  readonly className?: string | undefined;
}

export function Magnetic({ children, intensity = 0.22, className }: MagneticProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { reduced, intensity: motionIntensity } = useAiloraMotion();
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const sx = useSpring(x, { stiffness: 260, damping: 18, mass: 0.4 });
  const sy = useSpring(y, { stiffness: 260, damping: 18, mass: 0.4 });
  const active = !reduced && motionIntensity === 'full';

  return (
    <m.div
      ref={ref}
      data-slot="magnetic"
      {...(active ? { style: { x: sx, y: sy } } : {})}
      onPointerMove={(e) => {
        if (!active || e.pointerType !== 'mouse' || !ref.current) return;
        const rect = ref.current.getBoundingClientRect();
        x.set((e.clientX - (rect.left + rect.width / 2)) * intensity);
        y.set((e.clientY - (rect.top + rect.height / 2)) * intensity);
      }}
      onPointerLeave={() => {
        x.set(0);
        y.set(0);
      }}
      className={cn('inline-flex', className)}
    >
      {children}
    </m.div>
  );
}
