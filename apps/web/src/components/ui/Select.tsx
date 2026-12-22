import { useEffect, useRef, useState } from 'react';
import { AnimatedChevronDown as CaretDown, AnimatedCheck as Check } from '../motion/icons/index.js';
import { Select as BaseSelect } from '@base-ui/react/select';

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface SelectProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly SelectOption[];
  readonly ariaLabel?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly triggerClassName?: string | undefined;
}

const EMPTY_VALUE = '__ailora_empty__';

export function Select({
  value,
  onChange,
  options,
  ariaLabel,
  placeholder,
  disabled,
  className,
  triggerClassName,
}: SelectProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setPortalContainer(triggerRef.current?.closest('dialog') ?? null);
  }, []);
  const hasEmptyOption = options.some((option) => option.value === '');
  const internalValue = value === '' ? EMPTY_VALUE : value;
  const items: Record<string, string> = {};
  for (const option of options) {
    items[option.value === '' ? EMPTY_VALUE : option.value] = option.label;
  }

  return (
    <BaseSelect.Root
      value={internalValue}
      onValueChange={(next) => {
        if (typeof next !== 'string') return;
        onChange(next === EMPTY_VALUE ? '' : next);
      }}
      items={items}
      disabled={disabled}
      modal={false}
    >
      <BaseSelect.Trigger
        ref={triggerRef}
        className={`ailora-select-trigger ${triggerClassName ?? ''}`.trim()}
        aria-label={ariaLabel}
      >
        <BaseSelect.Value placeholder={hasEmptyOption ? undefined : (placeholder ?? '')} />
        <BaseSelect.Icon className="ailora-select-icon">
          <CaretDown size={16} weight="regular" aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal {...(portalContainer ? { container: portalContainer } : {})}>
        <BaseSelect.Positioner
          sideOffset={6}
          alignItemWithTrigger={false}
          className={`ailora-select-positioner ${className ?? ''}`.trim()}
        >
          <BaseSelect.Popup className="ailora-select-popup">
            <BaseSelect.List className="ailora-select-list">
              {options.map((option) => {
                const itemValue = option.value === '' ? EMPTY_VALUE : option.value;
                return (
                  <BaseSelect.Item
                    key={itemValue}
                    value={itemValue}
                    disabled={option.disabled}
                    className="ailora-select-item"
                  >
                    <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                    <BaseSelect.ItemIndicator className="ailora-select-indicator">
                      <Check size={16} weight="regular" aria-hidden="true" />
                    </BaseSelect.ItemIndicator>
                  </BaseSelect.Item>
                );
              })}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
