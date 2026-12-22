// Adapted from Aceternity UI (`ui.aceternity.com/registry/glowing-effect.json`).
// Calm monochrome mouse-proximity edge luminance (zero neon rainbow glow).
import { memo, useCallback, useEffect, useRef } from 'react';
import { animate } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface GlowingEffectProps {
  readonly inactiveZone?: number | undefined;
  readonly proximity?: number | undefined;
  readonly spread?: number | undefined;
  readonly className?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly movementDuration?: number | undefined;
  readonly borderWidth?: number | undefined;
}

export const GlowingEffect = memo(function GlowingEffect({
  inactiveZone = 0.65,
  proximity = 48,
  spread = 28,
  className,
  movementDuration = 1.4,
  borderWidth = 1,
  disabled = false,
}: GlowingEffectProps) {
  const { reduced } = useAiloraMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const lastPos = useRef({ x: 0, y: 0 });
  const rafRef = useRef(0);
  const isInactive = disabled || reduced;

  const handleMove = useCallback(
    (e?: { readonly x: number; readonly y: number }) => {
      const el = containerRef.current;
      if (!el || isInactive) return;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);

      rafRef.current = requestAnimationFrame(() => {
        const { left, top, width, height } = el.getBoundingClientRect();
        const mouseX = e?.x ?? lastPos.current.x;
        const mouseY = e?.y ?? lastPos.current.y;
        if (e) lastPos.current = { x: mouseX, y: mouseY };

        const cx = left + width * 0.5;
        const cy = top + height * 0.5;
        const dist = Math.hypot(mouseX - cx, mouseY - cy);
        const minR = 0.5 * Math.min(width, height) * inactiveZone;
        if (dist < minR) {
          el.style.setProperty('--active', '0');
          return;
        }
        const active =
          mouseX > left - proximity &&
          mouseX < left + width + proximity &&
          mouseY > top - proximity &&
          mouseY < top + height + proximity;
        el.style.setProperty('--active', active ? '1' : '0');
        if (!active) return;

        const currentAngle = Number.parseFloat(el.style.getPropertyValue('--start')) || 0;
        const targetAngle = (180 * Math.atan2(mouseY - cy, mouseX - cx)) / Math.PI + 90;
        const diff = ((targetAngle - currentAngle + 180) % 360) - 180;
        animate(currentAngle, currentAngle + diff, {
          duration: movementDuration,
          ease: [0.16, 1, 0.3, 1],
          onUpdate: (v) => el.style.setProperty('--start', String(v)),
        });
      });
    },
    [inactiveZone, isInactive, movementDuration, proximity],
  );

  useEffect(() => {
    if (isInactive) return;
    if (typeof window.matchMedia === 'function' && !window.matchMedia('(pointer: fine)').matches) {
      return;
    }
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      handleMove({ x: e.clientX, y: e.clientY });
    };
    document.body.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      document.body.removeEventListener('pointermove', onPointerMove);
    };
  }, [handleMove, isInactive]);

  if (isInactive) return null;

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      style={
        {
          '--spread': spread,
          '--start': '0',
          '--active': '0',
          '--glowingeffect-border-width': `${borderWidth}px`,
        } as React.CSSProperties
      }
      className={cn(
        'pointer-events-none absolute inset-0 rounded-[inherit] opacity-100 transition-opacity',
        className,
      )}
    >
      <div
        className={cn(
          'glow-ring h-full w-full rounded-[inherit]',
          'after:content-[""] after:absolute after:inset-[calc(-1*var(--glowingeffect-border-width))] after:rounded-[inherit]',
          'after:[border:var(--glowingeffect-border-width)_solid_transparent]',
          'after:[background:repeating-conic-gradient(from_calc(var(--start)*1deg)_at_50%_50%,color-mix(in_srgb,var(--ailora-text-primary)_36%,transparent)_0deg,color-mix(in_srgb,var(--ailora-text-primary)_8%,transparent)_calc(var(--spread)*1deg),transparent_calc(var(--spread)*2deg))]',
          'after:opacity-[var(--active)] after:transition-opacity after:duration-300',
          'after:[mask-clip:padding-box,border-box] after:[mask-composite:intersect] after:[mask-image:linear-gradient(#0000,#0000),linear-gradient(#000,#000)]',
        )}
      />
    </div>
  );
});
