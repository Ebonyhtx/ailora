// Adapted from Aceternity UI (`ui.aceternity.com/registry/placeholders-and-vanish-input.json`).
// Minimalist cycling-placeholder search input with crisp vanish-on-submit dissolve for Ailora's 翻找 bar.
import { useEffect, useState, type FormEvent } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { ArrowRight, LoaderCircle as Loader2 } from 'lucide-react';
import { AnimatedMagnifyingGlass } from '../motion/icons/index.js';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface PlaceholdersAndVanishInputProps {
  readonly placeholders: ReadonlyArray<string>;
  readonly value: string;
  readonly ariaLabel: string;
  readonly busy?: boolean | undefined;
  readonly autoFocus?: boolean | undefined;
  readonly onChange: (next: string) => void;
  readonly onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  readonly className?: string | undefined;
}

export function PlaceholdersAndVanishInput({
  placeholders,
  value,
  ariaLabel,
  busy = false,
  autoFocus = true,
  onChange,
  onSubmit,
  className,
}: PlaceholdersAndVanishInputProps) {
  const { reduced } = useAiloraMotion();
  const [index, setIndex] = useState(0);
  const [vanishing, setVanishing] = useState(false);

  useEffect(() => {
    if (placeholders.length <= 1 || value || reduced) return;
    const timer = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % placeholders.length);
    }, 3200);
    return () => window.clearInterval(timer);
  }, [placeholders.length, reduced, value]);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!value.trim()) return;
    if (!reduced) {
      setVanishing(true);
      window.setTimeout(() => setVanishing(false), 320);
    }
    onSubmit(e);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className={cn(
        'relative flex h-[54px] w-full items-center gap-3 overflow-hidden rounded-full border border-border/80 bg-[var(--ailora-surface-paper)] px-5 shadow-[0_14px_40px_-14px_rgba(0,0,0,0.16),0_1px_0_rgba(255,255,255,0.6)_inset] transition-[box-shadow,border-color] duration-200 focus-within:border-foreground/30 focus-within:shadow-[0_18px_48px_-14px_rgba(0,0,0,0.22)]',
        className,
      )}
    >
      <span className="shrink-0 text-muted-foreground" aria-hidden="true">
        <AnimatedMagnifyingGlass size={18} weight="regular" />
      </span>

      <div className="relative flex min-w-0 flex-1 items-center">
        <input
          type="text"
          value={value}
          aria-label={ariaLabel}
          autoFocus={autoFocus}
          onChange={(e) => onChange(e.target.value)}
          className={cn(
            'relative z-[1] h-full w-full border-0 bg-transparent text-[15px] text-foreground outline-none transition-[opacity,transform,filter] duration-300',
            vanishing ? 'scale-[0.98] opacity-40 blur-[2px]' : 'opacity-100',
          )}
        />
        {!value ? (
          <div className="pointer-events-none absolute inset-y-0 left-0 right-0 flex items-center overflow-hidden">
            <AnimatePresence mode="wait">
              <m.span
                key={`ph-${index}`}
                initial={reduced ? false : { y: 8, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={reduced ? { opacity: 0 } : { y: -8, opacity: 0 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                className="truncate text-[15px] text-[var(--ailora-text-muted)]"
              >
                {placeholders[index] ?? ''}
              </m.span>
            </AnimatePresence>
          </div>
        ) : null}
      </div>

      <button
        type="submit"
        disabled={busy || !value.trim()}
        aria-label={ariaLabel}
        className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-secondary text-foreground transition-[transform,opacity,background-color] duration-150 hover:bg-[color-mix(in_srgb,var(--ailora-text-primary)_14%,var(--ailora-surface-subtle))] active:scale-95 disabled:cursor-default disabled:opacity-40"
      >
        {busy ? (
          <Loader2
            size={15}
            className="animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          <ArrowRight size={15} strokeWidth={2.1} aria-hidden="true" />
        )}
      </button>
    </form>
  );
}
