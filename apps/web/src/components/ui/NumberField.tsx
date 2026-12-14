import { Minus, Plus } from '@phosphor-icons/react';

export interface NumberFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onBlur?: (() => void) | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly ariaLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly inputClassName?: string | undefined;
  readonly width?: string | undefined;
}

export function NumberField({
  value,
  onChange,
  onBlur,
  min,
  max,
  step = 1,
  ariaLabel,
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
    const next = clamp(current + direction * step);
    onChange(String(next));
  };

  return (
    <span
      className={`ailora-number-field ${className ?? ''}`.trim()}
      style={width ? { width } : undefined}
    >
      <button
        type="button"
        className="ailora-number-step"
        aria-label="Decrease"
        disabled={disabled || (min !== undefined && current <= min)}
        onClick={() => stepBy(-1)}
      >
        <Minus size={12} weight="bold" aria-hidden="true" />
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
          if (event.key === 'ArrowUp') {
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
        aria-label="Increase"
        disabled={disabled || (max !== undefined && current >= max)}
        onClick={() => stepBy(1)}
      >
        <Plus size={12} weight="bold" aria-hidden="true" />
      </button>
    </span>
  );
}
