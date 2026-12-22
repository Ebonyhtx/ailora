// Adapted from shadcn/ui base-nova (`empty.tsx`), preserving Ailora's `.ailora-empty*` contract.
import type * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils.js';

function Empty({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty"
      className={cn(
        'ailora-empty flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-3 rounded-[16px] border border-dashed border-border bg-[var(--ailora-surface-paper)]/60 p-6 text-center text-balance',
        className,
      )}
      {...props}
    />
  );
}

function EmptyHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-header"
      className={cn('ailora-empty-header flex max-w-sm flex-col items-center gap-1.5', className)}
      {...props}
    />
  );
}

const emptyMediaVariants = cva(
  'ailora-empty-media mb-1 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-transparent text-muted-foreground',
        icon: 'ailora-empty-media-icon flex size-10 shrink-0 items-center justify-center rounded-[12px] border border-border bg-secondary/70 text-foreground [&_svg:not([class*="size-"])]:size-4',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function EmptyMedia({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof emptyMediaVariants>) {
  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      className={cn(emptyMediaVariants({ variant, className }))}
      {...props}
    />
  );
}

function EmptyTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-title"
      className={cn(
        'ailora-empty-title text-[14px] font-medium tracking-[-0.01em] text-foreground',
        className,
      )}
      {...props}
    />
  );
}

function EmptyDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="empty-description"
      className={cn(
        'ailora-empty-description text-[13px] leading-relaxed text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

function EmptyContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={cn('ailora-empty-content flex flex-col items-center gap-2', className)}
      {...props}
    />
  );
}

export { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription, EmptyContent };
