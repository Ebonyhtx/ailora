// Adapted from Magic UI (`magicui.design/r/magic-card.json`).
// Calm monochrome/warm cursor-following spotlight card mapped to Ailora's 4 themes.
import { useCallback, type CSSProperties, type ReactNode } from 'react';
import { m, useMotionTemplate, useMotionValue } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface MagicCardProps {
  readonly children?: ReactNode;
  readonly className?: string | undefined;
  readonly gradientSize?: number | undefined;
  readonly gradientOpacity?: number | undefined;
  readonly style?: CSSProperties | undefined;
}

export function MagicCard({
  children,
  className,
  gradientSize = 180,
  gradientOpacity = 0.09,
  style,
}: MagicCardProps) {
  const { reduced } = useAiloraMotion();
  const mouseX = useMotionValue(-gradientSize);
  const mouseY = useMotionValue(-gradientSize);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (reduced || e.pointerType !== 'mouse') return;
      const rect = e.currentTarget.getBoundingClientRect();
      mouseX.set(e.clientX - rect.left);
      mouseY.set(e.clientY - rect.top);
    },
    [mouseX, mouseY, reduced],
  );

  const handlePointerLeave = useCallback(() => {
    mouseX.set(-gradientSize);
    mouseY.set(-gradientSize);
  }, [gradientSize, mouseX, mouseY]);

  const bg = useMotionTemplate`radial-gradient(${gradientSize}px circle at ${mouseX}px ${mouseY}px, color-mix(in srgb, var(--ailora-text-primary) ${Math.round(gradientOpacity * 100)}%, transparent), transparent 72%)`;

  return (
    <div
      className={cn('group relative', className)}
      style={style}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
    >
      {!reduced ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
        >
          <m.div
            className="h-full w-full opacity-0 transition-opacity duration-200 group-hover:opacity-100"
            style={{ background: bg }}
          />
        </div>
      ) : null}
      <div className="relative z-[1] flex h-full w-full flex-col">{children}</div>
    </div>
  );
}
