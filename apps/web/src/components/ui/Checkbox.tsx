import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Check } from '@phosphor-icons/react';

export interface CheckboxProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly ariaLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

export function Checkbox({ checked, onChange, ariaLabel, disabled, className }: CheckboxProps) {
  return (
    <BaseCheckbox.Root
      checked={checked}
      onCheckedChange={(next) => onChange(Boolean(next))}
      disabled={disabled}
      aria-label={ariaLabel}
      className={`ailora-checkbox ${className ?? ''}`.trim()}
    >
      <BaseCheckbox.Indicator className="ailora-checkbox-indicator">
        <Check size={12} weight="bold" aria-hidden="true" />
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
}
