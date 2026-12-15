import { Switch as BaseSwitch } from '@base-ui/react/switch';

export interface SwitchProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/**
 * Accessible Base UI switch with Ailora's 44px paper track.
 * Base UI renders the control, hidden input, keyboard handling and ARIA state.
 */
export function Switch({ checked, onCheckedChange, ariaLabel, disabled, className }: SwitchProps) {
  return (
    <BaseSwitch.Root
      checked={checked}
      onCheckedChange={(next) => onCheckedChange(Boolean(next))}
      disabled={disabled}
      aria-label={ariaLabel}
      className={`ailora-switch ${className ?? ''}`.trim()}
    >
      <BaseSwitch.Thumb className="ailora-switch-thumb" />
    </BaseSwitch.Root>
  );
}
