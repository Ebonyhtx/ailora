import { useEffect, useId, useRef, useState } from 'react';
import { AnimatedChevronDown as CaretDown, AnimatedClock as Clock } from '../motion/icons/index.js';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { TimeWheel } from '../reactbits/TimeWheel.js';

export interface TimeFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly ariaLabel?: string | undefined;
  readonly hourLabel?: string | undefined;
  readonly minuteLabel?: string | undefined;
  readonly nowLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

function parseTime(raw: string): { hour: string; minute: string } {
  const match = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (match) {
    const h = Number.parseInt(match[1] ?? '0', 10);
    const m = Number.parseInt(match[2] ?? '0', 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour: String(h).padStart(2, '0'), minute: String(m).padStart(2, '0') };
    }
  }
  return { hour: '23', minute: '00' };
}

export function TimeField({
  value,
  onChange,
  ariaLabel,
  hourLabel = 'Hour',
  minuteLabel = 'Minute',
  nowLabel = 'Now',
  disabled,
  className,
}: TimeFieldProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => parseTime(value));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const baseId = useId();

  useEffect(() => {
    setPortalContainer(triggerRef.current?.closest('dialog') ?? null);
  }, []);

  useEffect(() => {
    if (!open) setDraft(parseTime(value));
  }, [open, value]);

  const commit = (next: { hour: string; minute: string }, close: boolean) => {
    setDraft(next);
    const formatted = `${next.hour}:${next.minute}`;
    if (formatted !== value) onChange(formatted);
    if (close) setOpen(false);
  };

  const pickNow = () => {
    const now = new Date();
    commit(
      {
        hour: String(now.getHours()).padStart(2, '0'),
        minute: String(now.getMinutes()).padStart(2, '0'),
      },
      true,
    );
  };

  return (
    <BasePopover.Root open={open} onOpenChange={setOpen} modal={false}>
      <BasePopover.Trigger
        ref={triggerRef}
        className={`ailora-time-trigger ${className ?? ''}`.trim()}
        aria-label={ariaLabel}
        disabled={disabled}
      >
        <Clock size={16} aria-hidden="true" className="ailora-time-icon" />
        <span className="ailora-time-value">{value}</span>
        <CaretDown size={16} weight="regular" aria-hidden="true" className="ailora-time-caret" />
      </BasePopover.Trigger>
      <BasePopover.Portal {...(portalContainer ? { container: portalContainer } : {})}>
        <BasePopover.Positioner
          sideOffset={6}
          align="start"
          collisionPadding={12}
          className="ailora-time-positioner"
        >
          <BasePopover.Popup id={baseId} className="ailora-time-popup" aria-label={ariaLabel}>
            <div className="ailora-time-popup-head">
              <span className="ailora-time-popup-label">{ariaLabel}</span>
              <span className="ailora-time-preview">
                {draft.hour}:{draft.minute}
              </span>
            </div>
            <div className="flex justify-center py-2">
              <TimeWheel
                value={`${draft.hour}:${draft.minute}`}
                ariaLabel={ariaLabel}
                hourLabel={hourLabel}
                minuteLabel={minuteLabel}
                disabled={disabled}
                onChange={(next) => commit(parseTime(next), false)}
              />
            </div>
            <div className="ailora-time-popup-foot">
              <button type="button" className="ailora-time-now" onClick={pickNow}>
                {nowLabel}
              </button>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
