import type { ComponentPropsWithoutRef } from 'react';

function classes(base: string, className?: string): string {
  return className ? `${base} ${className}` : base;
}

export interface FieldProps extends ComponentPropsWithoutRef<'div'> {
  readonly orientation?: 'vertical' | 'horizontal';
  readonly invalid?: boolean | undefined;
}

export function Field({ className, orientation = 'vertical', invalid, ...props }: FieldProps) {
  return (
    <div
      role="group"
      data-slot="field"
      data-orientation={orientation}
      data-invalid={invalid ? 'true' : undefined}
      className={classes(
        orientation === 'horizontal'
          ? 'ailora-field-stack ailora-field-stack-row'
          : 'ailora-field-stack',
        className,
      )}
      {...props}
    />
  );
}

export function FieldLabel({ className, ...props }: ComponentPropsWithoutRef<'label'>) {
  return (
    <label
      data-slot="field-label"
      className={classes('ailora-field-label', className)}
      {...props}
    />
  );
}

export function FieldDescription({ className, ...props }: ComponentPropsWithoutRef<'p'>) {
  return (
    <p
      data-slot="field-description"
      className={classes('ailora-field-description', className)}
      {...props}
    />
  );
}

export function FieldError({ className, ...props }: ComponentPropsWithoutRef<'p'>) {
  return (
    <p
      role="alert"
      data-slot="field-error"
      className={classes('ailora-field-error', className)}
      {...props}
    />
  );
}
