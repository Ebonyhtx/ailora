// Official shadcn/ui base-nova (`ui.shadcn.com/r/styles/base-nova/questionnaire.json`)
// adapted to Ailora's existing @base-ui/react + Tailwind v4 theme variables (zero new deps).
import * as React from 'react';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils.js';
import { Button, type ButtonProps } from './button.js';

function Questionnaire({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="questionnaire"
      className={cn('flex w-full min-w-0 flex-col gap-3.5', className)}
      {...props}
    />
  );
}

function QuestionnaireProgress({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="questionnaire-progress"
      className={cn(
        'min-h-[1lh] w-fit min-w-[10ch] text-xs font-medium text-muted-foreground tabular-nums',
        className,
      )}
      {...props}
    />
  );
}

function QuestionnaireItem({ className, ...props }: React.ComponentProps<'fieldset'>) {
  return (
    <fieldset
      data-slot="questionnaire-item"
      className={cn('m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0 outline-none', className)}
      {...props}
    />
  );
}

function QuestionnaireTitle({ className, ...props }: React.ComponentProps<'legend'>) {
  return (
    <legend
      data-slot="questionnaire-title"
      className={cn(
        'w-full text-[14.5px] leading-snug font-medium text-foreground text-pretty',
        className,
      )}
      {...props}
    />
  );
}

function QuestionnaireDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="questionnaire-description"
      className={cn(
        'm-0 text-[12.5px] leading-relaxed text-pretty text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

function QuestionnaireChoices({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="questionnaire-choices"
      className={cn('group/questionnaire-choices grid min-w-0 gap-2', className)}
      {...props}
    />
  );
}

export interface QuestionnaireChoiceProps {
  readonly type: 'radio' | 'checkbox';
  readonly name?: string | undefined;
  readonly value: string;
  readonly checked: boolean;
  readonly disabled?: boolean | undefined;
  readonly description?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly className?: string | undefined;
  readonly children: React.ReactNode;
}

function QuestionnaireChoice({
  type,
  name,
  value,
  checked,
  disabled = false,
  description,
  shortcut,
  ariaLabel,
  onCheckedChange,
  className,
  children,
}: QuestionnaireChoiceProps) {
  return (
    <label
      data-slot="questionnaire-choice"
      data-type={type}
      data-checked={checked ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      className={cn(
        'group/questionnaire-choice relative flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-start text-[13.5px] transition-[background-color,border-color,transform] duration-150 outline-none select-none',
        'border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] text-[color:var(--ailora-text-primary)]',
        'hover:border-[color:var(--ailora-border-strong)] hover:bg-[var(--ailora-surface-subtle)]',
        'has-[>input:focus-visible]:border-[color:var(--ailora-text-primary)] has-[>input:focus-visible]:ring-2 has-[>input:focus-visible]:ring-[color-mix(in_srgb,var(--ailora-text-primary)_18%,transparent)]',
        checked &&
          'border-[color:color-mix(in_srgb,var(--ailora-text-primary)_46%,transparent)] bg-[color-mix(in_srgb,var(--ailora-text-primary)_6%,var(--ailora-surface-paper))] shadow-[inset_0_1px_0_rgba(255,255,255,0.45)]',
        disabled && 'pointer-events-none cursor-not-allowed opacity-50',
        className,
      )}
    >
      <input
        type={type}
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onCheckedChange(e.target.checked)}
        data-slot="questionnaire-choice-input"
        className="absolute inset-0 z-10 size-full cursor-pointer opacity-0 m-0"
      />
      <span
        aria-hidden="true"
        data-slot="questionnaire-choice-indicator"
        className={cn(
          'pointer-events-none relative flex size-4 shrink-0 items-center justify-center border transition-[background-color,border-color,transform] duration-150',
          type === 'radio' ? 'rounded-full' : 'rounded-[5px]',
          checked
            ? 'border-[color:var(--ailora-text-primary)] bg-[color:color-mix(in_srgb,var(--ailora-text-primary)_14%,var(--ailora-surface-paper))] text-[color:var(--ailora-text-primary)] scale-105'
            : 'border-[color:color-mix(in_srgb,var(--ailora-text-primary)_26%,transparent)] bg-transparent',
        )}
      >
        {type === 'radio' ? (
          <span
            data-slot="questionnaire-choice-indicator-dot"
            className={cn(
              'size-2 rounded-full bg-[color:var(--ailora-text-primary)] transition-transform duration-150',
              checked ? 'scale-100' : 'scale-0',
            )}
          />
        ) : (
          <Check
            size={12}
            strokeWidth={2.4}
            className={cn(
              'transition-[transform,opacity] duration-150',
              checked ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
            )}
          />
        )}
      </span>
      <span
        data-slot="questionnaire-choice-label"
        className="flex min-w-0 flex-1 flex-col gap-0.5 leading-snug"
      >
        <span className="font-normal">{children}</span>
        {description ? (
          <QuestionnaireChoiceDescription>{description}</QuestionnaireChoiceDescription>
        ) : null}
      </span>
      {shortcut ? (
        <span
          data-slot="questionnaire-choice-shortcut"
          className="pointer-events-none ms-auto inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] font-mono text-[10px] leading-none font-medium text-[color:var(--ailora-text-muted)]"
        >
          {shortcut}
        </span>
      ) : null}
    </label>
  );
}

function QuestionnaireChoiceDescription({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="questionnaire-choice-description"
      className={cn('text-xs text-[color:var(--ailora-text-muted)]', className)}
      {...props}
    />
  );
}

function QuestionnaireInput({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <div data-slot="questionnaire-input-wrapper" className="relative w-full min-w-0">
      <input
        data-slot="questionnaire-input"
        className={cn(
          'min-h-11 w-full min-w-0 rounded-xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] px-3 py-2 text-[14px] text-[color:var(--ailora-text-primary)] placeholder:text-[color:var(--ailora-text-muted)] transition-[color,box-shadow,border-color] outline-none',
          'focus-visible:border-[color:color-mix(in_srgb,var(--ailora-text-primary)_46%,transparent)] focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--ailora-text-primary)_14%,transparent)]',
          'disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    </div>
  );
}

function QuestionnaireError({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="questionnaire-error"
      role="alert"
      className={cn('m-0 mt-1 text-xs text-[color:var(--ailora-accent-danger)]', className)}
      {...props}
    />
  );
}

function QuestionnaireActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="questionnaire-actions"
      className={cn('flex min-h-11 w-full flex-wrap items-center justify-end gap-2', className)}
      {...props}
    />
  );
}

function QuestionnairePrevious({
  children,
  className,
  size = 'sm',
  variant = 'outline',
  ...props
}: ButtonProps) {
  return (
    <Button
      type="button"
      data-slot="questionnaire-previous"
      size={size}
      variant={variant}
      className={cn('min-h-[38px] rounded-full px-3.5 me-auto', className)}
      {...props}
    >
      {children ?? null}
    </Button>
  );
}

function QuestionnaireSkip({
  children,
  className,
  size = 'sm',
  variant = 'ghost',
  ...props
}: ButtonProps) {
  return (
    <Button
      type="button"
      data-slot="questionnaire-skip"
      size={size}
      variant={variant}
      className={cn('min-h-[38px] rounded-full px-3.5', className)}
      {...props}
    >
      {children ?? null}
    </Button>
  );
}

function QuestionnaireNext({
  children,
  className,
  size = 'sm',
  variant = 'default',
  ...props
}: ButtonProps) {
  return (
    <Button
      type="button"
      data-slot="questionnaire-next"
      size={size}
      variant={variant}
      className={cn('min-h-[38px] rounded-full px-4', className)}
      {...props}
    >
      {children ?? null}
    </Button>
  );
}

function QuestionnaireSubmit({
  children,
  className,
  size = 'sm',
  variant = 'default',
  ...props
}: ButtonProps) {
  return (
    <Button
      type="button"
      data-slot="questionnaire-submit"
      size={size}
      variant={variant}
      className={cn('min-h-[38px] rounded-full px-4 font-medium', className)}
      {...props}
    >
      {children ?? null}
    </Button>
  );
}

export {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
};
