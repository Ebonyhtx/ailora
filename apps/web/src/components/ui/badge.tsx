// Adapted from shadcn/ui base-nova (`@base-ui/react/merge-props` + `use-render`)
// Styled calmly with hairline monochrome borders (zero solid black/green badges).
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils.js';

const badgeVariants = cva(
  'group/badge inline-flex h-[22px] w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border px-2.5 py-0.5 text-[12px] leading-none font-medium whitespace-nowrap transition-colors [&>svg]:pointer-events-none [&>svg]:size-3',
  {
    variants: {
      variant: {
        default:
          'border-[var(--ailora-border-subtle)] bg-[var(--ailora-surface-subtle)] text-foreground',
        secondary:
          'border-[var(--ailora-border-subtle)] bg-[var(--ailora-surface-subtle)] text-[var(--ailora-text-secondary)]',
        outline:
          'border-[var(--ailora-border-strong)] bg-[var(--ailora-surface-paper)] text-[var(--ailora-text-secondary)]',
        success:
          'border-[color-mix(in_srgb,var(--ailora-accent)_26%,var(--ailora-accent-soft))] bg-[var(--ailora-accent-soft)] text-[var(--ailora-accent)]',
        warning:
          'border-[color-mix(in_srgb,var(--ailora-accent-amber)_28%,var(--ailora-surface-paper))] bg-[color-mix(in_srgb,var(--ailora-accent-amber)_12%,var(--ailora-surface-paper))] text-[var(--ailora-accent-amber)]',
        destructive:
          'border-[color-mix(in_srgb,var(--ailora-accent-danger)_28%,var(--ailora-surface-paper))] bg-[color-mix(in_srgb,var(--ailora-accent-danger)_12%,var(--ailora-surface-paper))] text-destructive',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export type BadgeProps = useRender.ComponentProps<'span'> & VariantProps<typeof badgeVariants>;

function Badge({ className, variant = 'default', render, ...props }: BadgeProps) {
  return useRender({
    defaultTagName: 'span',
    props: mergeProps<'span'>(
      {
        className: cn(badgeVariants({ variant }), className),
      },
      props,
    ),
    render,
    state: {
      slot: 'badge',
      variant,
    },
  });
}

export { Badge, badgeVariants };
