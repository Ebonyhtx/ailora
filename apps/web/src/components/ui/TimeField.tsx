import { useEffect, useRef, useState } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { CaretDown, Clock } from '@phosphor-icons/react';

export interface TimeFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly ariaLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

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

export function TimeField({ value, onChange, ariaLabel, disabled, className }: TimeFieldProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => parseTime(value));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hourColumnRef = useRef<HTMLDivElement>(null);
  const minuteColumnRef = useRef<HTMLDivElement>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setPortalContainer(triggerRef.current?.closest('dialog') ?? null);
  }, []);

  useEffect(() => {
    if (!open) setDraft(parseTime(value));
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      hourColumnRef.current
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'center' });
      minuteColumnRef.current
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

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
        <CaretDown size={16} weight="bold" aria-hidden="true" className="ailora-time-caret" />
      </BasePopover.Trigger>
      <BasePopover.Portal {...(portalContainer ? { container: portalContainer } : {})}>
        <BasePopover.Positioner
          sideOffset={6}
          align="start"
          collisionPadding={12}
          className="ailora-time-positioner"
        >
          <BasePopover.Popup className="ailora-time-popup" aria-label={ariaLabel}>
            <div className="ailora-time-popup-head">
              <span className="ailora-time-popup-label">{ariaLabel}</span>
              <span className="ailora-time-preview">
                {draft.hour}:{draft.minute}
              </span>
            </div>
            <div className="ailora-time-columns">
              <div
                ref={hourColumnRef}
                className="ailora-time-column"
                role="listbox"
                aria-label="Hour"
              >
                {HOURS.map((hour) => (
                  <button
                    key={hour}
                    type="button"
                    role="option"
                    aria-selected={draft.hour === hour}
                    className="ailora-time-option"
                    onClick={() => commit({ ...draft, hour }, false)}
                  >
                    {hour}
                  </button>
                ))}
              </div>
              <span className="ailora-time-colon" aria-hidden="true">
                :
              </span>
              <div
                ref={minuteColumnRef}
                className="ailora-time-column"
                role="listbox"
                aria-label="Minute"
              >
                {MINUTES.map((minute) => (
                  <button
                    key={minute}
                    type="button"
                    role="option"
                    aria-selected={draft.minute === minute}
                    className="ailora-time-option"
                    onClick={() => commit({ ...draft, minute }, true)}
                  >
                    {minute}
                  </button>
                ))}
              </div>
            </div>
            <div className="ailora-time-popup-foot">
              <button type="button" className="ailora-time-now" onClick={pickNow}>
                此刻 · Now
              </button>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
