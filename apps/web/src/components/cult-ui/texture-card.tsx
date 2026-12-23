// Adapted from Cult UI (`cult-ui.com/r/texture-card.json`).
// Dual-hairline tactile squircle container tuned for all 4 Ailora themes.
import type * as React from 'react';
import { cn } from '@/lib/utils.js';

export interface TextureCardProps extends React.HTMLAttributes<HTMLDivElement> {
  readonly innerClassName?: string | undefined;
}

export function TextureCardStyled({
  className,
  innerClassName,
  children,
  ...props
}: TextureCardProps) {
  return (
    <div
      className={cn(
        'rounded-medium border border-[color-mix(in_srgb,var(--ailora-text-primary)_8%,transparent)] bg-[var(--ailora-surface-elevated)] p-[1px] shadow-[0_1px_2px_rgba(0,0,0,0.03),0_4px_12px_-6px_rgba(0,0,0,0.06)]',
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          'w-full overflow-hidden rounded-medium border border-[color-mix(in_srgb,var(--ailora-surface-paper)_65%,transparent)] bg-[var(--ailora-surface-paper)] dark:border-white/[0.06]',
          innerClassName,
        )}
      >
        {children}
      </div>
    </div>
  );
}
