// Official Aceternity UI (`ui.aceternity.com/registry/bento-grid.json`)
// adapted to Ailora's Cotton Paper theme tokens & balanced gallery density.
import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils.js';

export function BentoGrid({
  className,
  children,
}: {
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <div
      data-slot="bento-grid"
      className={cn(
        'mx-auto grid w-full grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-6 auto-rows-auto',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function BentoGridItem({
  className,
  style,
  title,
  description,
  header,
  icon,
  children,
}: {
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly header?: ReactNode;
  readonly icon?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div
      data-slot="bento-grid-item"
      style={style}
      className={cn(
        'group/bento flex flex-col justify-between gap-2.5 rounded-[20px] border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] p-3.5 transition-[transform,box-shadow,border-color] duration-200 hover:border-[color:var(--ailora-border-strong)] hover:shadow-[var(--ailora-shadow-card)]',
        className,
      )}
    >
      {header}
      {children ?? (
        <div className="transition-transform duration-200 group-hover/bento:translate-x-0.5">
          {icon}
          {title ? (
            <div className="mt-1.5 text-[14px] font-medium text-[color:var(--ailora-text-primary)]">
              {title}
            </div>
          ) : null}
          {description ? (
            <div className="mt-0.5 text-xs text-[color:var(--ailora-text-muted)]">
              {description}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
