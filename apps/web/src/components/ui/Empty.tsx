import type { ComponentPropsWithoutRef, HTMLAttributes } from 'react';

function classes(base: string, className?: string): string {
  return className ? `${base} ${className}` : base;
}

export function Empty({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div data-slot="empty" className={classes('ailora-empty', className)} {...props} />;
}

export function EmptyHeader({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      data-slot="empty-header"
      className={classes('ailora-empty-header', className)}
      {...props}
    />
  );
}

export interface EmptyMediaProps extends HTMLAttributes<HTMLDivElement> {
  readonly variant?: 'default' | 'icon';
}

export function EmptyMedia({ className, variant = 'default', ...props }: EmptyMediaProps) {
  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      className={classes(
        variant === 'icon' ? 'ailora-empty-media ailora-empty-media-icon' : 'ailora-empty-media',
        className,
      )}
      {...props}
    />
  );
}

export function EmptyTitle({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return (
    <div data-slot="empty-title" className={classes('ailora-empty-title', className)} {...props} />
  );
}

export function EmptyDescription({ className, ...props }: ComponentPropsWithoutRef<'p'>) {
  return (
    <p
      data-slot="empty-description"
      className={classes('ailora-empty-description', className)}
      {...props}
    />
  );
}

export function EmptyContent({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={classes('ailora-empty-content', className)}
      {...props}
    />
  );
}
