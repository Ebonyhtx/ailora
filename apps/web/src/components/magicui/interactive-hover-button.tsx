// Official Magic UI (`magicui.design/r/interactive-hover-button.json`) adapted for Ailora's calm height & themes.
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { cn } from '@/lib/utils.js';

export interface InteractiveHoverButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly icon?: ReactNode;
}

export function InteractiveHoverButton({
  children,
  className,
  icon,
  type = 'button',
  ...props
}: InteractiveHoverButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'group ailora-ihb relative inline-flex h-[34px] min-h-[34px] w-auto shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-full border border-border bg-[var(--ailora-surface-paper)] px-3.5 text-[12.5px] font-medium whitespace-nowrap text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors duration-200 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/55 disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <span className="relative z-[1] inline-flex items-center gap-1.5 transition-all duration-300 ease-out group-hover:translate-x-8 group-hover:opacity-0">
        {icon ? <span className="inline-flex shrink-0 items-center">{icon}</span> : null}
        <span>{children}</span>
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-[1] flex -translate-x-8 items-center justify-center gap-1 rounded-full bg-foreground text-[12.5px] font-medium text-[var(--ailora-surface-paper)] opacity-0 transition-all duration-300 ease-out group-hover:translate-x-0 group-hover:opacity-100"
      >
        <span>{children}</span>
        <ArrowRight size={13} strokeWidth={2.2} />
      </span>
    </button>
  );
}
