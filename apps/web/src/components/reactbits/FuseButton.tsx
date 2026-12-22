// Official React Bits (`reactbits.dev/r/FuseButton-TS-TW.json`)
// adapted to lucide-react icons, Ailora CSS vars & `useAiloraMotion()` (zero hand-drawn SVG).
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Archive, Check, Undo2 } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export type FusePhase = 'idle' | 'armed' | 'settled';

export interface FuseButtonProps {
  readonly label: string;
  readonly undoLabel?: string | undefined;
  readonly doneLabel?: string | undefined;
  readonly icon?: ReactNode;
  readonly undoWindow?: number | undefined;
  readonly commitOn?: 'press' | 'fuseEnd' | undefined;
  readonly disabled?: boolean | undefined;
  readonly onCommit?: (() => void) | undefined;
  readonly onUndo?: (() => void) | undefined;
  readonly className?: string | undefined;
}

export function FuseButton({
  label,
  undoLabel = '',
  doneLabel = '',
  icon,
  undoWindow = 4000,
  commitOn = 'fuseEnd',
  disabled = false,
  onCommit,
  onUndo,
  className,
}: FuseButtonProps) {
  const { reduced } = useAiloraMotion();
  const [phase, setPhase] = useState<FusePhase>('idle');
  const [remainingSec, setRemainingSec] = useState(Math.ceil(undoWindow / 1000));
  const timerRef = useRef<number | null>(null);
  const lineRef = useRef<HTMLSpanElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const statusId = useId();

  const stop = () => {
    animRef.current?.cancel();
    animRef.current = null;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => stop, []);

  const arm = () => {
    if (disabled || phase !== 'idle') return;
    if (commitOn === 'press') onCommit?.();
    setRemainingSec(Math.ceil(undoWindow / 1000));
    setPhase('armed');
    if (reduced) {
      timerRef.current = window.setTimeout(() => {
        if (commitOn === 'fuseEnd') onCommit?.();
        setPhase('settled');
      }, undoWindow);
      return;
    }
    const start = Date.now();
    timerRef.current = window.setInterval(() => {
      const left = Math.max(0, undoWindow - (Date.now() - start));
      setRemainingSec(Math.max(1, Math.ceil(left / 1000)));
    }, 120);
    window.requestAnimationFrame(() => {
      if (!lineRef.current) return;
      const anim = lineRef.current.animate(
        [{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }],
        { duration: undoWindow, easing: 'linear', fill: 'forwards' },
      );
      animRef.current = anim;
      anim.onfinish = () => {
        stop();
        if (commitOn === 'fuseEnd') onCommit?.();
        setPhase('settled');
      };
    });
  };

  const undo = () => {
    if (phase !== 'armed') return;
    stop();
    onUndo?.();
    setPhase('idle');
  };

  return (
    <span
      data-slot="fuse-button"
      data-phase={phase}
      className={cn(
        'relative inline-flex h-[34px] min-h-[34px] items-center overflow-hidden rounded-full border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] text-xs font-medium text-[color:var(--ailora-text-primary)] select-none',
        disabled && 'opacity-50',
        className,
      )}
    >
      {phase === 'idle' ? (
        <button
          type="button"
          disabled={disabled}
          onClick={arm}
          className="inline-flex h-full items-center gap-1.5 border-0 bg-transparent px-3 text-inherit cursor-pointer hover:bg-[var(--ailora-surface-subtle)]"
        >
          {icon ?? <Archive size={13} aria-hidden="true" />}
          <span>{label}</span>
        </button>
      ) : phase === 'armed' ? (
        <button
          type="button"
          aria-describedby={statusId}
          onClick={undo}
          className="inline-flex h-full items-center gap-1.5 border-0 bg-transparent px-3 text-inherit cursor-pointer hover:bg-[var(--ailora-surface-subtle)]"
        >
          <Undo2 size={13} aria-hidden="true" />
          <span>{undoLabel}</span>
          <span className="tabular-nums opacity-65">{remainingSec}s</span>
        </button>
      ) : (
        <span className="inline-flex h-full items-center gap-1.5 px-3 opacity-75">
          <Check size={13} aria-hidden="true" />
          <span>{doneLabel}</span>
        </span>
      )}
      {phase === 'armed' ? (
        <span
          ref={lineRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-[color:var(--ailora-accent-seal)]"
        />
      ) : null}
      <span id={statusId} role="status" className="sr-only">
        {phase === 'armed' ? `${undoLabel} ${remainingSec}s` : phase === 'settled' ? doneLabel : ''}
      </span>
    </span>
  );
}
