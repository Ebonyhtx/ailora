// Official React Bits (`reactbits.dev/r/TimeWheel-TS-TW.json`)
// adapted to Ailora's CSS vars, LazyMotion `m` & accessible spinbuttons.
import { useCallback, useEffect, useRef, useState } from 'react';
import { animate, m, useMotionValue, useMotionValueEvent, useTransform } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

const wrap = (n: number, count: number) => ((n % count) + count) % count;
const pad = (n: number) => String(n).padStart(2, '0');
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

export interface TimeWheelProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly minuteStep?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly hourLabel?: string | undefined;
  readonly minuteLabel?: string | undefined;
  readonly className?: string | undefined;
}

function WheelColumn({
  label,
  index,
  count,
  text,
  onSelect,
  disabled,
}: {
  readonly label: string;
  readonly index: number;
  readonly count: number;
  readonly text: (i: number) => string;
  readonly onSelect: (i: number) => void;
  readonly disabled: boolean;
}) {
  const { reduced } = useAiloraMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const position = useMotionValue(index);
  const [center, setCenter] = useState(index);
  const dragRef = useRef<{ id: number; startY: number; from: number } | null>(null);
  const rowH = 34;
  const rows = 5;

  useMotionValueEvent(position, 'change', (v) => setCenter(Math.round(v)));

  const snap = useCallback(
    (target: number) => {
      if (reduced) position.jump(target);
      else animate(position, target, { type: 'spring', duration: 0.28, bounce: 0.14 });
    },
    [position, reduced],
  );

  useEffect(() => {
    if (!dragRef.current) snap(index);
  }, [index, snap]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || disabled) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY) return;
      e.preventDefault();
      const next = wrap(index + (e.deltaY > 0 ? 1 : -1), count);
      onSelect(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [count, disabled, index, onSelect]);

  return (
    <div
      ref={rootRef}
      role="spinbutton"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={index}
      aria-valuetext={text(index)}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          onSelect(wrap(index + 1, count));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          onSelect(wrap(index - 1, count));
        } else if (e.key === 'Home') {
          e.preventDefault();
          onSelect(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          onSelect(count - 1);
        }
      }}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        position.stop();
        dragRef.current = { id: e.pointerId, startY: e.clientY, from: position.get() };
      }}
      onPointerMove={(e) => {
        const d = dragRef.current;
        if (!d || d.id !== e.pointerId) return;
        position.set(d.from + (d.startY - e.clientY) / rowH);
      }}
      onPointerUp={(e) => {
        const d = dragRef.current;
        if (!d || d.id !== e.pointerId) return;
        dragRef.current = null;
        const next = wrap(Math.round(position.get()), count);
        onSelect(next);
        snap(next);
      }}
      onPointerCancel={(e) => {
        const d = dragRef.current;
        if (!d || d.id !== e.pointerId) return;
        dragRef.current = null;
        snap(index);
      }}
      onLostPointerCapture={(e) => {
        const d = dragRef.current;
        if (!d || d.id !== e.pointerId) return;
        dragRef.current = null;
        snap(index);
      }}
      className="relative h-full flex-1 overflow-hidden rounded-xl cursor-grab active:cursor-grabbing select-none touch-none"
    >
      {Array.from({ length: rows + 2 }, (_, i) => {
        const slot = center + i - Math.floor(rows / 2) - 1;
        return (
          <WheelTick
            key={slot}
            slot={slot}
            position={position}
            rowH={rowH}
            label={text(wrap(slot, count))}
          />
        );
      })}
    </div>
  );
}

function WheelTick({
  slot,
  position,
  rowH,
  label,
}: {
  readonly slot: number;
  readonly position: ReturnType<typeof useMotionValue<number>>;
  readonly rowH: number;
  readonly label: string;
}) {
  const y = useTransform(position, (p) => (slot - p) * rowH);
  const scale = useTransform(position, (p) => clamp(1 - Math.abs(slot - p) * 0.12, 0.72, 1));
  const opacity = useTransform(position, (p) => clamp(1 - Math.abs(slot - p) * 0.36, 0.14, 1));

  return (
    <m.span
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-1/2 -mt-[17px] grid h-[34px] place-items-center text-[17px] font-medium tabular-nums"
      style={{ y, scale, opacity }}
    >
      {label}
    </m.span>
  );
}

export function TimeWheel({
  value,
  onChange,
  minuteStep = 1,
  disabled = false,
  ariaLabel = 'Time',
  hourLabel = 'Hour',
  minuteLabel = 'Minute',
  className,
}: TimeWheelProps) {
  const [hRaw, mRaw] = value.split(':').map(Number);
  const hour = clamp(Number.isFinite(hRaw) ? Math.trunc(hRaw!) : 9, 0, 23);
  const step = clamp(Math.round(minuteStep), 1, 30);
  const minuteCount = Math.ceil(60 / step);
  const minuteIdx = clamp(
    Math.round((Number.isFinite(mRaw) ? mRaw! : 0) / step),
    0,
    minuteCount - 1,
  );

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-slot="time-wheel"
      className={cn(
        'relative flex h-[178px] w-[158px] items-center rounded-2xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] px-2.5 py-1.5 text-[color:var(--ailora-text-primary)] shadow-[var(--ailora-shadow-soft)]',
        disabled && 'opacity-50',
        className,
      )}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-2 top-1/2 -mt-[17px] h-[34px] rounded-xl bg-[var(--ailora-surface-subtle)] border border-[color:var(--ailora-border-subtle)]"
      />
      <WheelColumn
        label={hourLabel}
        index={hour}
        count={24}
        text={pad}
        disabled={disabled}
        onSelect={(h) => onChange(`${pad(h)}:${pad(minuteIdx * step)}`)}
      />
      <span aria-hidden="true" className="relative px-0.5 text-sm font-medium opacity-55">
        :
      </span>
      <WheelColumn
        label={minuteLabel}
        index={minuteIdx}
        count={minuteCount}
        text={(i) => pad(i * step)}
        disabled={disabled}
        onSelect={(mi) => onChange(`${pad(hour)}:${pad(mi * step)}`)}
      />
    </div>
  );
}
