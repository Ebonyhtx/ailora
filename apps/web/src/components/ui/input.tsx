// Adapted from shadcn/ui base-nova (`@base-ui/react/input`).
import type * as React from 'react';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { cn } from '@/lib/utils.js';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        'h-[38px] min-h-[38px] w-full min-w-0 rounded-[10px] border border-border bg-[var(--ailora-surface-paper)] px-3 text-[13.5px] text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.025)] transition-[border-color,box-shadow,background-color] duration-150 outline-none placeholder:text-[var(--ailora-text-muted)] hover:border-line-strong focus-visible:border-foreground/36 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20',
        className,
      )}
      {...props}
    />
  );
}

export { Input };
