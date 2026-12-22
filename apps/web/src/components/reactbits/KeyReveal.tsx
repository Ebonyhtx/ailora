// Official React Bits (`reactbits.dev/r/KeyReveal-TS-TW.json`)
// adapted to lucide-react icons, LazyMotion `m` & Ailora CSS vars.
import { useEffect, useState } from 'react';
import { m } from 'motion/react';
import { Check, Copy, Eye, EyeOff, KeyRound } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface KeyRevealProps {
  readonly value: string;
  readonly label?: string | undefined;
  readonly prefix?: number | undefined;
  readonly suffix?: number | undefined;
  readonly hideAfterMs?: number | undefined;
  readonly copyable?: boolean | undefined;
  readonly className?: string | undefined;
}

export function KeyReveal({
  value,
  label = '',
  prefix = 3,
  suffix = 4,
  hideAfterMs = 5000,
  copyable = true,
  className,
}: KeyRevealProps) {
  const { reduced } = useAiloraMotion();
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const hideTimer = window.setTimeout(() => setVisible(false), hideAfterMs);
    const onBlur = () => setVisible(false);
    window.addEventListener('blur', onBlur);
    return () => {
      window.clearTimeout(hideTimer);
      window.removeEventListener('blur', onBlur);
    };
  }, [hideAfterMs, visible]);

  const chars = Array.from(value);
  const start = Math.min(prefix, Math.max(0, chars.length - 1));
  const end = Math.max(start + 1, chars.length - suffix);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div
      data-slot="key-reveal"
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] py-1 pr-1.5 pl-3 text-[13px] text-[color:var(--ailora-text-primary)]',
        className,
      )}
    >
      <KeyRound size={15} className="shrink-0 opacity-60" aria-hidden="true" />
      <span className="flex flex-wrap items-center min-w-0 flex-1 ailora-mono text-xs select-none">
        {chars.map((char, idx) => {
          const masked = idx >= start && idx < end;
          return (
            <span key={idx} className="inline-flex w-[1.02ch] justify-center">
              {!masked ? (
                char
              ) : visible ? (
                <m.span
                  initial={reduced ? false : { opacity: 0, y: 4, filter: 'blur(2px)' }}
                  animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                  transition={{ duration: 0.16, delay: Math.min(0.24, (idx - start) * 0.014) }}
                >
                  {char}
                </m.span>
              ) : (
                <span className="size-1 rounded-full bg-current opacity-55" />
              )}
            </span>
          );
        })}
      </span>
      <button
        type="button"
        aria-label={visible ? `Hide ${label}` : `Reveal ${label}`}
        aria-pressed={visible}
        onClick={() => setVisible((v) => !v)}
        className="grid size-8 shrink-0 place-items-center rounded-lg border-0 bg-transparent text-[color:var(--ailora-text-secondary)] cursor-pointer hover:bg-[var(--ailora-surface-subtle)] hover:text-[color:var(--ailora-text-primary)]"
      >
        {visible ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
      </button>
      {copyable ? (
        <button
          type="button"
          aria-label={`Copy ${label}`}
          onClick={() => void handleCopy()}
          className="grid size-8 shrink-0 place-items-center rounded-lg border-0 bg-transparent text-[color:var(--ailora-text-secondary)] cursor-pointer hover:bg-[var(--ailora-surface-subtle)] hover:text-[color:var(--ailora-text-primary)]"
        >
          {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
        </button>
      ) : null}
    </div>
  );
}
