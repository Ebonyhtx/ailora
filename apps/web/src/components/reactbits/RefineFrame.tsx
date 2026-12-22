// Official React Bits (`reactbits.dev/r/RefineFrame-TS-TW.json`)
// adapted to zero extra deps (uses Ailora theme vars, CSS progressive blur-to-sharp reveal,
// lucide-react icons, and respects `useAiloraMotion()` — zero WebGL memory overhead across large grids).
import type { ReactNode } from 'react';
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type RefineFrameStatus = 'queued' | 'loading' | 'ready' | 'error';

export interface RefineFrameProps {
  readonly status: RefineFrameStatus;
  readonly label?: string | undefined;
  readonly children?: ReactNode;
  readonly className?: string | undefined;
}

export function RefineFrame({ status, label, children, className }: RefineFrameProps) {
  const { reduced, intensity } = useAiloraMotion();
  const isReady = status === 'ready';
  const showSkeleton = status === 'queued' || status === 'loading';

  return (
    <div
      data-slot="refine-frame"
      data-status={status}
      aria-busy={showSkeleton || undefined}
      className={cn(
        'relative h-full w-full overflow-hidden bg-[var(--ailora-surface-subtle)]',
        className,
      )}
    >
      {/* Content layer: progressive blur-to-sharp reveal once ready */}
      <m.div
        initial={false}
        animate={
          reduced || intensity === 'off'
            ? { opacity: isReady ? 1 : 0 }
            : {
                opacity: isReady ? 1 : 0,
                scale: isReady ? 1 : 1.03,
                filter: isReady ? 'blur(0px)' : 'blur(8px)',
              }
        }
        transition={{
          duration: reduced || intensity === 'off' ? 0 : intensity === 'soft' ? 0.24 : 0.42,
          ease: [0.22, 1, 0.36, 1],
        }}
        className="h-full w-full"
      >
        {children}
      </m.div>

      {/* Shimmer skeleton overlay while queued / loading */}
      {showSkeleton ? (
        <div
          aria-hidden="true"
          className="ailora-refine-skeleton absolute inset-0 flex flex-col justify-between p-4"
        >
          <div className="space-y-2.5">
            <div className="h-2.5 w-16 rounded-full bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_9%,transparent)]" />
            <div className="h-4 w-3/4 rounded-md bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_11%,transparent)]" />
            <div className="h-2.5 w-full rounded-full bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_7%,transparent)]" />
            <div className="h-2.5 w-5/6 rounded-full bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_7%,transparent)]" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="h-5 w-14 rounded-full bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_8%,transparent)]" />
            {status === 'loading' && label ? (
              <span className="text-[10.5px] font-medium text-[color:var(--ailora-text-muted)]">
                {label}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {status === 'error' ? (
        <div className="absolute inset-0 flex items-center justify-center p-4 text-xs text-[color:var(--ailora-text-muted)]">
          {label ?? '—'}
        </div>
      ) : null}
    </div>
  );
}

export default RefineFrame;
