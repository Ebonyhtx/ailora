import { useEffect, useState } from 'react';
import { Clock } from '@phosphor-icons/react';

export interface TimeFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly ariaLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

function normalizeTime(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):?(\d{2})?$/.exec(trimmed);
  if (!match) return null;
  const hour = Number.parseInt(match[1] ?? '', 10);
  const minute = Number.parseInt(match[2] ?? '00', 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function TimeField({ value, onChange, ariaLabel, disabled, className }: TimeFieldProps) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const commit = () => {
    const normalized = normalizeTime(draft);
    if (!normalized) {
      setDraft(value);
      return;
    }
    setDraft(normalized);
    if (normalized !== value) onChange(normalized);
  };

  return (
    <span className={`ailora-time-field ${className ?? ''}`.trim()}>
      <Clock size={14} aria-hidden="true" className="ailora-time-icon" />
      <input
        type="text"
        inputMode="numeric"
        value={draft}
        disabled={disabled}
        aria-label={ariaLabel}
        placeholder="HH:MM"
        maxLength={5}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            const normalized = normalizeTime(draft) ?? value;
            const [hStr, mStr] = normalized.split(':');
            const total = Number.parseInt(hStr ?? '0', 10) * 60 + Number.parseInt(mStr ?? '0', 10);
            const delta = (event.key === 'ArrowUp' ? 30 : -30) * 2;
            const nextTotal = (((total + delta) % 1440) + 1440) % 1440;
            const next = `${String(Math.floor(nextTotal / 60)).padStart(2, '0')}:${String(nextTotal % 60).padStart(2, '0')}`;
            setDraft(next);
            onChange(next);
          }
        }}
      />
    </span>
  );
}
