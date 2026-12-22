// Official React Bits (`reactbits.dev/r/SourceStack-TS-TW.json`)
// adapted to lucide-react icons, LazyMotion `m` & Ailora CSS vars.
import { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { ArrowUpRight, Bookmark, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SourceCitationItem {
  readonly id: string;
  readonly publisher: string;
  readonly title: string;
  readonly excerpt?: string | undefined;
  readonly href?: string | undefined;
}

export interface SourceStackProps {
  readonly sources: readonly SourceCitationItem[];
  readonly label?: string | undefined;
  readonly prevLabel?: string | undefined;
  readonly nextLabel?: string | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly className?: string | undefined;
}

export function SourceStack({
  sources,
  label = '',
  prevLabel = '‹',
  nextLabel = '›',
  defaultOpen = false,
  className,
}: SourceStackProps) {
  const { reduced } = useAiloraMotion();
  const [open, setOpen] = useState(defaultOpen);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  if (sources.length === 0) return null;
  const idx = Math.max(0, Math.min(activeIndex, sources.length - 1));
  const current = sources[idx]!;
  const trimmedHref = current.href?.trim();
  const safeHref =
    trimmedHref && /^(?:https?:\/\/|\/(?!\/))/i.test(trimmedHref) ? trimmedHref : undefined;

  return (
    <div ref={rootRef} data-slot="source-stack" className={cn('w-full max-w-[340px]', className)}>
      <div className="overflow-hidden rounded-[18px] border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] shadow-[var(--ailora-shadow-soft)]">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full min-h-[42px] items-center justify-between gap-2 border-0 bg-transparent px-3 py-1.5 text-[12.5px] font-medium text-[color:var(--ailora-text-primary)] cursor-pointer hover:bg-[var(--ailora-surface-subtle)]"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <span className="flex -space-x-2" aria-hidden="true">
              {sources.slice(0, 3).map((src) => (
                <span
                  key={src.id}
                  className="grid size-6 place-items-center rounded-full border border-[color:var(--ailora-surface-elevated)] bg-[var(--ailora-surface-subtle)] text-[color:var(--ailora-text-secondary)]"
                >
                  <Bookmark size={11} strokeWidth={2} aria-hidden="true" />
                </span>
              ))}
            </span>
            <span className="truncate tabular-nums">
              {sources.length} {label}
            </span>
          </span>
          <ChevronDown
            size={15}
            className={cn(
              'shrink-0 text-[color:var(--ailora-text-muted)] transition-transform duration-200',
              open && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </button>

        <AnimatePresence initial={false}>
          {open ? (
            <m.div
              id={panelId}
              initial={reduced ? { opacity: 1 } : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="border-t border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2 text-xs text-[color:var(--ailora-text-muted)] tabular-nums">
                <span className="truncate">{current.publisher}</span>
                {sources.length > 1 ? (
                  <span className="inline-flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={prevLabel}
                      onClick={() =>
                        setActiveIndex((prev) => (prev - 1 + sources.length) % sources.length)
                      }
                      className="relative grid size-7 place-items-center rounded-md border-0 bg-transparent text-inherit cursor-pointer hover:bg-[var(--ailora-surface-subtle)] after:absolute after:-inset-2 after:content-['']"
                    >
                      <ChevronLeft size={14} aria-hidden="true" />
                    </button>
                    <span>
                      {idx + 1} / {sources.length}
                    </span>
                    <button
                      type="button"
                      aria-label={nextLabel}
                      onClick={() => setActiveIndex((prev) => (prev + 1) % sources.length)}
                      className="relative grid size-7 place-items-center rounded-md border-0 bg-transparent text-inherit cursor-pointer hover:bg-[var(--ailora-surface-subtle)] after:absolute after:-inset-2 after:content-['']"
                    >
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </span>
                ) : null}
              </div>

              <div className="space-y-1">
                {safeHref ? (
                  <a
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-start gap-1 text-[13px] font-medium text-[color:var(--ailora-text-primary)] no-underline hover:underline"
                  >
                    <span>{current.title}</span>
                    <ArrowUpRight size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
                  </a>
                ) : (
                  <div className="text-[13px] font-medium text-[color:var(--ailora-text-primary)]">
                    {current.title}
                  </div>
                )}
                {current.excerpt ? (
                  <p className="m-0 text-xs leading-relaxed text-[color:var(--ailora-text-secondary)] line-clamp-3">
                    {current.excerpt}
                  </p>
                ) : null}
              </div>
            </m.div>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}
