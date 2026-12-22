// Adapted from Magic UI (`magicui.design/r/ripple-button.json`) + shadcn/ui base-nova (`button.tsx`).
// Standard button across Ailora: soft borderless tonal surface + Magic UI click ripple (zero grey wireframe box, zero solid pine/black fill).
import { cva, type VariantProps } from 'class-variance-authority';
import { RippleButton, type RippleButtonProps } from '@/components/magicui/ripple-button.js';
import { cn } from '@/lib/utils.js';

const buttonVariants = cva(
  'group/button inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[11px] border border-transparent bg-clip-padding text-[13.5px] font-medium tracking-[-0.005em] whitespace-nowrap outline-none select-none transition-[transform,opacity] duration-150 ease-out focus-visible:ring-3 focus-visible:ring-ring/55 active:scale-[0.975] disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-4',
  {
    variants: {
      variant: {
        default:
          'bg-[var(--ailora-accent-seal)] text-[var(--ailora-accent-seal-ink)] shadow-[0_1px_2px_rgba(25,24,22,0.14)] hover:bg-[color-mix(in_srgb,var(--ailora-accent-seal)_88%,var(--ailora-text-primary))]',
        outline:
          'bg-[var(--ailora-surface-paper)] text-foreground border-[var(--ailora-border-strong)] hover:bg-[var(--ailora-surface-subtle)]',
        secondary:
          'bg-[var(--ailora-surface-subtle)] text-secondary-foreground hover:bg-[color-mix(in_srgb,var(--ailora-surface-subtle)_88%,var(--ailora-text-primary))]',
        ghost:
          'bg-transparent text-muted-foreground hover:bg-[var(--ailora-surface-subtle)] hover:text-foreground',
        destructive:
          'bg-[color-mix(in_srgb,var(--ailora-accent-danger)_12%,var(--ailora-surface-paper))] text-destructive hover:bg-[color-mix(in_srgb,var(--ailora-accent-danger)_18%,var(--ailora-surface-paper))]',
        link: 'bg-transparent text-foreground underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-[36px] min-h-[36px] px-3.5',
        sm: 'h-8 min-h-[32px] rounded-[9px] px-2.5 text-[12.5px]',
        lg: 'h-10 min-h-[40px] rounded-[12px] px-4 text-[14px]',
        icon: 'size-[36px] min-h-[36px] min-w-[36px] p-0',
        'icon-sm': 'size-8 min-h-[32px] min-w-[32px] rounded-[8px] p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export type ButtonProps = RippleButtonProps & VariantProps<typeof buttonVariants>;

function Button({ className, variant = 'default', size = 'default', ...props }: ButtonProps) {
  return (
    <RippleButton
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
