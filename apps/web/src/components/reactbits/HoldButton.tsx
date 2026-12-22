// Official React Bits (`reactbits.dev/r/HoldButton-TS-TW.json`)
// adapted to Ailora's CSS variables & `useAiloraMotion()` (zero external deps, pure CSS wave clip).
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type HoldButtonSize = 'sm' | 'md' | 'lg';
export type HoldButtonDirection = 'right' | 'up';

export interface HoldButtonProps {
  readonly children?: ReactNode;
  readonly doneLabel?: ReactNode;
  readonly icon?: ReactNode;
  readonly doneIcon?: ReactNode;
  readonly backgroundColor?: string | undefined;
  readonly fillColor?: string | undefined;
  readonly textColor?: string | undefined;
  readonly fillTextColor?: string | undefined;
  readonly size?: HoldButtonSize | undefined;
  readonly radius?: number | undefined;
  readonly fillDirection?: HoldButtonDirection | undefined;
  readonly holdTime?: number | undefined;
  readonly releaseTime?: number | undefined;
  readonly pressScale?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly onHold?: (() => void) | undefined;
  readonly onTap?: (() => void) | undefined;
  readonly className?: string | undefined;
  readonly holdHint?: string | undefined;
  readonly ariaLabel?: string | undefined;
}

type Phase = 'idle' | 'holding' | 'done';

const SIZES: Record<HoldButtonSize, string> = {
  sm: 'min-h-[38px] h-[38px] px-3.5 text-[12.5px]',
  md: 'min-h-[44px] h-[44px] px-5 text-[13.5px]',
  lg: 'min-h-[48px] h-[48px] px-6 text-[14.5px]',
};

const STYLE = `
.hb-root{--hb-p:0}
.hb-fill{clip-path:inset(0 calc((1 - var(--hb-p)) * 100%) 0 0)}
.hb-root[data-direction=up] .hb-fill{clip-path:inset(calc((1 - var(--hb-p)) * 100%) 0 0 0)}
`;

export function HoldButton({
  children = '',
  doneLabel = '',
  icon = null,
  doneIcon = null,
  backgroundColor = 'var(--ailora-surface-elevated)',
  fillColor = 'var(--ailora-accent-danger)',
  textColor = 'var(--ailora-text-primary)',
  fillTextColor = '#ffffff',
  size = 'sm',
  radius = 999,
  fillDirection = 'up',
  holdTime = 1600,
  releaseTime = 180,
  pressScale = 0.97,
  disabled = false,
  onHold,
  onTap,
  className,
  holdHint,
  ariaLabel,
}: HoldButtonProps) {
  const { reduced } = useAiloraMotion();
  const [phase, setPhase] = useState<Phase>('idle');
  const phaseRef = useRef<Phase>('idle');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pointerIdRef = useRef<number | null>(null);
  const startRef = useRef(0);
  const rectRef = useRef<DOMRect | null>(null);
  const timersRef = useRef({ complete: 0, reset: 0 });
  const rafRef = useRef(0);
  const progressRef = useRef(0);
  const hintId = useId();

  const setPhaseSync = (next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  };

  const clearTimers = () => {
    window.clearTimeout(timersRef.current.complete);
    window.clearTimeout(timersRef.current.reset);
  };

  const drive = (to: number, duration: number, ease: (t: number) => number) => {
    window.cancelAnimationFrame(rafRef.current);
    const from = progressRef.current;
    const start = performance.now();
    const step = (now: number) => {
      const t = duration > 0 && !reduced ? Math.min(1, (now - start) / duration) : 1;
      progressRef.current = from + (to - from) * ease(t);
      buttonRef.current?.style.setProperty('--hb-p', progressRef.current.toFixed(4));
      if (t < 1) {
        rafRef.current = window.requestAnimationFrame(step);
        return;
      }
      rafRef.current = 0;
      if (to === 1) complete();
    };
    rafRef.current = window.requestAnimationFrame(step);
  };

  const complete = () => {
    if (phaseRef.current !== 'holding') return;
    clearTimers();
    setPhaseSync('done');
    onHold?.();
    timersRef.current.reset = window.setTimeout(() => {
      setPhaseSync('idle');
      drive(0, releaseTime, (t) => 1 - Math.pow(1 - t, 3));
    }, 1100);
  };

  const begin = () => {
    if (disabled || phaseRef.current !== 'idle') return false;
    startRef.current = performance.now();
    rectRef.current = buttonRef.current?.getBoundingClientRect() ?? null;
    setPhaseSync('holding');
    drive(1, holdTime, (t) => t);
    timersRef.current.complete = window.setTimeout(complete, holdTime + 80);
    return true;
  };

  const release = (drifted = false) => {
    if (phaseRef.current !== 'holding') return;
    clearTimers();
    pointerIdRef.current = null;
    const held = performance.now() - startRef.current;
    setPhaseSync('idle');
    drive(0, releaseTime, (t) => 1 - Math.pow(1 - t, 3));
    if (!drifted && held < 240) onTap?.();
  };

  useLayoutEffect(() => {
    return () => {
      clearTimers();
      window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  useEffect(() => {
    if (disabled) release(true);
  }, [disabled]);

  const handlePointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !e.isPrimary || pointerIdRef.current !== null) return;
    if (!begin()) return;
    pointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore unsupported pointer capture
    }
  };

  const endPointer = (e: PointerEvent<HTMLButtonElement>, drifted = false) => {
    if (e.pointerId !== pointerIdRef.current) return;
    pointerIdRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore unsupported pointer capture
    }
    release(drifted);
  };

  const labels = (
    <>
      <span
        className="[grid-area:1/1] inline-flex items-center gap-1.5 whitespace-nowrap transition-[opacity,transform] duration-200 group-data-[phase=done]:opacity-0"
        aria-hidden={phase === 'done'}
      >
        {icon}
        {children}
      </span>
      <span
        className="[grid-area:1/1] inline-flex items-center gap-1.5 whitespace-nowrap opacity-0 transition-[opacity,transform] duration-200 group-data-[phase=done]:opacity-100"
        aria-hidden={phase !== 'done'}
      >
        {doneIcon}
        {doneLabel}
      </span>
    </>
  );

  return (
    <button
      ref={buttonRef}
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      aria-describedby={hintId}
      data-phase={phase}
      data-direction={fillDirection}
      onPointerDown={handlePointerDown}
      onPointerUp={(e) => endPointer(e, false)}
      onPointerCancel={(e) => endPointer(e, true)}
      onLostPointerCapture={(e) => endPointer(e, true)}
      onPointerMove={(e) => {
        if (e.pointerId !== pointerIdRef.current || !rectRef.current) return;
        const r = rectRef.current;
        if (
          e.clientX < r.left - 12 ||
          e.clientX > r.right + 12 ||
          e.clientY < r.top - 12 ||
          e.clientY > r.bottom + 12
        ) {
          endPointer(e, true);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') release(true);
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault();
          begin();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          release(false);
        }
      }}
      className={cn(
        'hb-root group relative isolate inline-grid place-items-center overflow-hidden border border-[color:color-mix(in_srgb,var(--ailora-accent-danger)_42%,transparent)] font-medium cursor-pointer touch-manipulation select-none transition-transform duration-150 disabled:opacity-50 disabled:cursor-not-allowed',
        SIZES[size],
        className,
      )}
      style={
        {
          borderRadius: `${radius}px`,
          background: backgroundColor,
          color: textColor,
          transform: phase === 'holding' && !reduced ? `scale(${pressScale})` : undefined,
        } as CSSProperties
      }
    >
      <style>{STYLE}</style>
      <span className="relative z-[1] grid place-items-center">{labels}</span>
      <span
        aria-hidden="true"
        className="hb-fill pointer-events-none absolute inset-0 z-[2] grid place-items-center"
        style={{ background: fillColor, color: fillTextColor }}
      >
        <span className="grid place-items-center">{labels}</span>
      </span>
      {holdHint ? (
        <span id={hintId} className="sr-only">
          {holdHint}
        </span>
      ) : null}
    </button>
  );
}
