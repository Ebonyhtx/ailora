import { Minus } from 'lucide-react';
import { AnimatedPlus as Plus } from '../motion/icons/index.js';

export interface NumberFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onCommit?: ((value: string) => void) | undefined;
  readonly onBlur?: (() => void) | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly ariaLabel?: string | undefined;
  readonly decreaseLabel?: string | undefined;
  readonly increaseLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly inputClassName?: string | undefined;
  readonly width?: string | undefined;
}

export function NumberField({
  value,
  onChange,
  onCommit,
  onBlur,
  min,
  max,
  step = 1,
  ariaLabel,
  decreaseLabel = 'Decrease',
  increaseLabel = 'Increase',
  disabled,
  className,
  inputClassName,
  width,
}: NumberFieldProps) {
  const numeric = Number.parseFloat(value);
  const current = Number.isFinite(numeric) ? numeric : 0;

  const clamp = (next: number): number => {
    let resolved = next;
    if (min !== undefined) resolved = Math.max(min, resolved);
    if (max !== undefined) resolved = Math.min(max, resolved);
    return resolved;
  };

  const stepBy = (direction: 1 | -1) => {
    if (disabled) return;
    const next = String(clamp(current + direction * step));
    onChange(next);
    onCommit?.(next);
  };

  return (
    <span
      className={`ailora-number-field ${className ?? ''}`.trim()}
      style={width ? { width } : undefined}
    >
      <button
        type="button"
        className="ailora-number-step"
        aria-label={decreaseLabel}
        disabled={disabled || (min !== undefined && current <= min)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => stepBy(-1)}
      >
        <Minus size={16} aria-hidden="true" />
      </button>
      <input
        type="text"
        inputMode="decimal"
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onCommit?.(value);
            event.currentTarget.blur();
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            stepBy(1);
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            stepBy(-1);
          }
        }}
        className={`ailora-number-input ${inputClassName ?? ''}`.trim()}
      />
      <button
        type="button"
        className="ailora-number-step"
        aria-label={increaseLabel}
        disabled={disabled || (max !== undefined && current >= max)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => stepBy(1)}
      >
        <Plus size={16} weight="regular" aria-hidden="true" className="ailora-sig sig-plus" />
      </button>
    </span>
  );
}
