import { useEffect, useId, useState } from 'react';
import { Slider } from '@base-ui/react/slider';
import type {
  DeclarativeAnswerPayload,
  DeclarativeAnswerRecord,
  DeclarativeUiComponent,
} from '@ailora/protocol';
import type { LocaleCode } from '../lib/types.js';
import type { ChatCopy } from '../lib/copy/chat.js';
import { formatChatCopy } from '../lib/copy/chat.js';
import { QuestionnaireChoice, QuestionnaireChoices } from './ui/questionnaire.js';

export interface DeclarativeBlockCardProps {
  readonly block: DeclarativeUiComponent;
  readonly existingAnswer?: DeclarativeAnswerRecord | undefined;
  readonly copy: ChatCopy;
  readonly locale: LocaleCode;
  readonly onSubmit?:
    ((input: DeclarativeAnswerPayload) => Promise<DeclarativeAnswerRecord>) | undefined;
}

function decimalPlaces(value: number): number {
  const text = value.toString();
  const [mantissa = text, exponentText] = text.split('e-');
  const dot = mantissa.indexOf('.');
  const mantissaDigits = dot < 0 ? 0 : mantissa.length - dot - 1;
  if (exponentText !== undefined) {
    const exponent = Number(exponentText);
    return (Number.isFinite(exponent) ? exponent : 0) + mantissaDigits;
  }
  return mantissaDigits;
}

function formatNumber(value: number, locale: LocaleCode, maximumFractionDigits = 6): string {
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value);
  } catch {
    return String(value);
  }
}

interface SubmissionFooterProps {
  readonly saving: boolean;
  readonly saved: boolean;
  readonly error: string | null;
  readonly submitLabel: string;
  readonly savedLabel: string;
  readonly copy: ChatCopy;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
}

function SubmissionFooter({
  saving,
  saved,
  error,
  submitLabel,
  savedLabel,
  copy,
  disabled,
  onSubmit,
}: SubmissionFooterProps) {
  return (
    <div className="declarative-block-footer">
      <button
        type="button"
        className="ailora-btn ailora-btn-pine declarative-submit"
        onClick={onSubmit}
        disabled={disabled || saving}
        aria-busy={saving ? 'true' : undefined}
      >
        {saving ? copy.declarativeSaving : saved ? savedLabel : submitLabel}
      </button>
      {disabled ? (
        <span className="declarative-status" role="status">
          {copy.declarativeUnavailable}
        </span>
      ) : error ? (
        <span className="declarative-status" data-tone="error" role="alert">
          {error}
        </span>
      ) : saved ? (
        <span className="declarative-status" role="status" aria-live="polite">
          {copy.declarativeSaved}
        </span>
      ) : null}
    </div>
  );
}

interface ComparisonTableCardProps {
  readonly block: Extract<DeclarativeUiComponent, { type: 'comparison_table' }>;
  readonly existingAnswer?: DeclarativeAnswerRecord | undefined;
  readonly copy: ChatCopy;
  readonly onSubmit?:
    ((input: DeclarativeAnswerPayload) => Promise<DeclarativeAnswerRecord>) | undefined;
}

function ComparisonTableCard({ block, existingAnswer, copy, onSubmit }: ComparisonTableCardProps) {
  const headingId = useId();
  const groupId = useId();
  const selectionMode = block.selection_mode ?? 'single';
  const maxSelections =
    selectionMode === 'single' ? 1 : (block.max_selections ?? block.columns.length);
  const [selected, setSelected] = useState<string[]>(() =>
    existingAnswer?.type === 'comparison_table' ? existingAnswer.selected_column_ids : [],
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(() => existingAnswer?.type === 'comparison_table');
  const [error, setError] = useState<string | null>(null);

  const persistedReceipt = existingAnswer?.receipt_id ?? null;
  const persistedSelected =
    existingAnswer?.type === 'comparison_table'
      ? existingAnswer.selected_column_ids.join('\u0000')
      : null;
  useEffect(() => {
    if (persistedReceipt && persistedSelected !== null) {
      setSelected(persistedSelected ? persistedSelected.split('\u0000') : []);
      setSaved(true);
    }
  }, [persistedReceipt, persistedSelected]);

  const toggle = (columnId: string, checked: boolean) => {
    setError(null);
    setSaved(false);
    if (selectionMode === 'single') {
      setSelected([columnId]);
      return;
    }
    if (checked) {
      if (selected.includes(columnId)) return;
      if (selected.length >= maxSelections) {
        setError(formatChatCopy(copy.declarativeChoiceAtMost, { max: maxSelections }));
        return;
      }
      setSelected([...selected, columnId]);
    } else {
      setSelected(selected.filter((id) => id !== columnId));
    }
  };

  const handleSubmit = async () => {
    if (selected.length === 0) {
      setError(copy.declarativeChoiceRequired);
      return;
    }
    if (selected.length > maxSelections) {
      setError(formatChatCopy(copy.declarativeChoiceAtMost, { max: maxSelections }));
      return;
    }
    if (!onSubmit) {
      setError(copy.declarativeUnavailable);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        schema_version: '1.1',
        type: 'comparison_table',
        selected_column_ids: selected,
      });
      setSaved(true);
    } catch {
      setError(copy.declarativeSaveFailed);
    } finally {
      setSaving(false);
    }
  };

  const prompt =
    selectionMode === 'single'
      ? copy.declarativeComparisonPromptSingle
      : formatChatCopy(copy.declarativeComparisonPromptMulti, { max: maxSelections });

  return (
    <section className="content-block-card declarative-block" aria-labelledby={headingId}>
      <div className="declarative-block-head">
        <h4 id={headingId} className="declarative-block-title ailora-serif">
          {block.title}
        </h4>
        {block.description ? <p className="declarative-block-desc">{block.description}</p> : null}
      </div>
      <div className="declarative-table-wrap" role="region" aria-label={block.title} tabIndex={0}>
        <table className="declarative-table">
          <thead>
            <tr>
              <th scope="col" className="declarative-table-corner" aria-hidden="true" />
              {block.columns.map((column) => (
                <th key={column.id} scope="col">
                  <span className="declarative-col-label">{column.label}</span>
                  {column.hint ? <span className="declarative-col-hint">{column.hint}</span> : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">{row.label}</th>
                {row.cells.map((cell, cellIndex) => (
                  <td key={`${row.id}-${block.columns[cellIndex]?.id ?? cellIndex}`}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <fieldset className="declarative-choice-fieldset">
        <legend className="declarative-choice-legend">{prompt}</legend>
        <QuestionnaireChoices>
          {block.columns.map((column) => {
            const checked = selected.includes(column.id);
            return (
              <QuestionnaireChoice
                key={column.id}
                type={selectionMode === 'single' ? 'radio' : 'checkbox'}
                name={`declarative-${block.id}-${groupId}`}
                value={column.id}
                checked={checked}
                onCheckedChange={(next) => toggle(column.id, next)}
              >
                {column.label}
              </QuestionnaireChoice>
            );
          })}
        </QuestionnaireChoices>
      </fieldset>
      <SubmissionFooter
        saving={saving}
        saved={saved}
        error={error}
        submitLabel={copy.declarativeSubmitChoice}
        savedLabel={copy.declarativeUpdateChoice}
        copy={copy}
        disabled={!onSubmit}
        onSubmit={() => {
          void handleSubmit();
        }}
      />
    </section>
  );
}

interface SliderCardProps {
  readonly block: Extract<DeclarativeUiComponent, { type: 'slider' }>;
  readonly existingAnswer?: DeclarativeAnswerRecord | undefined;
  readonly copy: ChatCopy;
  readonly locale: LocaleCode;
  readonly onSubmit?:
    ((input: DeclarativeAnswerPayload) => Promise<DeclarativeAnswerRecord>) | undefined;
}

function SliderCard({ block, existingAnswer, copy, locale, onSubmit }: SliderCardProps) {
  const headingId = useId();
  const [value, setValue] = useState<number>(() =>
    existingAnswer?.type === 'slider' ? existingAnswer.value : (block.default_value ?? block.min),
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(() => existingAnswer?.type === 'slider');
  const [error, setError] = useState<string | null>(null);

  const persistedReceipt = existingAnswer?.receipt_id ?? null;
  const persistedValue = existingAnswer?.type === 'slider' ? existingAnswer.value : null;
  useEffect(() => {
    if (persistedReceipt && persistedValue !== null) {
      setValue(persistedValue);
      setSaved(true);
    }
  }, [persistedReceipt, persistedValue]);

  const handleSubmit = async () => {
    if (!onSubmit) {
      setError(copy.declarativeUnavailable);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        schema_version: '1.1',
        type: 'slider',
        value,
      });
      setSaved(true);
    } catch {
      setError(copy.declarativeSaveFailed);
    } finally {
      setSaving(false);
    }
  };

  const fractionDigits = Math.min(
    12,
    Math.max(6, decimalPlaces(block.step), decimalPlaces(block.min), decimalPlaces(block.max)),
  );
  const unitSuffix = block.unit
    ? ['%', '‰', '℃'].includes(block.unit)
      ? block.unit
      : ` ${block.unit}`
    : '';

  return (
    <section className="content-block-card declarative-block" aria-labelledby={headingId}>
      <div className="declarative-block-head">
        <h4 id={headingId} className="declarative-block-title ailora-serif">
          {block.title}
        </h4>
        {block.description ? <p className="declarative-block-desc">{block.description}</p> : null}
      </div>
      <div className="declarative-slider-readout" aria-hidden="true">
        <span className="declarative-slider-value">
          {formatNumber(value, locale, fractionDigits)}
          {block.unit ? <span className="declarative-slider-unit">{block.unit}</span> : null}
        </span>
      </div>
      <Slider.Root
        value={value}
        min={block.min}
        max={block.max}
        step={block.step}
        locale={locale}
        format={{ maximumFractionDigits: fractionDigits }}
        onValueChange={(next) => {
          if (typeof next === 'number') {
            setValue(next);
            setSaved(false);
            setError(null);
          }
        }}
        className="declarative-slider-root"
      >
        <Slider.Control className="declarative-slider-control">
          <Slider.Track className="declarative-slider-track">
            <Slider.Indicator className="declarative-slider-indicator" />
            <Slider.Thumb
              aria-label={block.title}
              getAriaValueText={(formatted) =>
                formatChatCopy(copy.declarativeSliderValueAria, {
                  value: formatted,
                  unit: unitSuffix,
                })
              }
              className="declarative-slider-thumb"
            />
          </Slider.Track>
        </Slider.Control>
      </Slider.Root>
      <div className="declarative-slider-bounds" aria-hidden="true">
        <span>{formatNumber(block.min, locale, fractionDigits)}</span>
        <span>{formatNumber(block.max, locale, fractionDigits)}</span>
      </div>
      <SubmissionFooter
        saving={saving}
        saved={saved}
        error={error}
        submitLabel={copy.declarativeSubmitSlider}
        savedLabel={copy.declarativeUpdateSlider}
        copy={copy}
        disabled={!onSubmit}
        onSubmit={() => {
          void handleSubmit();
        }}
      />
    </section>
  );
}

interface RatingCardProps {
  readonly block: Extract<DeclarativeUiComponent, { type: 'rating' }>;
  readonly existingAnswer?: DeclarativeAnswerRecord | undefined;
  readonly copy: ChatCopy;
  readonly locale: LocaleCode;
  readonly onSubmit?:
    ((input: DeclarativeAnswerPayload) => Promise<DeclarativeAnswerRecord>) | undefined;
}

function RatingCard({ block, existingAnswer, copy, locale, onSubmit }: RatingCardProps) {
  const headingId = useId();
  const groupId = useId();
  const endsId = useId();
  const [value, setValue] = useState<number | null>(() =>
    existingAnswer?.type === 'rating' ? existingAnswer.value : (block.default_value ?? null),
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(() => existingAnswer?.type === 'rating');
  const [error, setError] = useState<string | null>(null);

  const persistedReceipt = existingAnswer?.receipt_id ?? null;
  const persistedValue = existingAnswer?.type === 'rating' ? existingAnswer.value : null;
  useEffect(() => {
    if (persistedReceipt && persistedValue !== null) {
      setValue(persistedValue);
      setSaved(true);
    }
  }, [persistedReceipt, persistedValue]);

  const handleSubmit = async () => {
    if (value === null) {
      setError(copy.declarativeChoiceRequired);
      return;
    }
    if (!onSubmit) {
      setError(copy.declarativeUnavailable);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        schema_version: '1.1',
        type: 'rating',
        value,
      });
      setSaved(true);
    } catch {
      setError(copy.declarativeSaveFailed);
    } finally {
      setSaving(false);
    }
  };

  const scale = Array.from({ length: block.max }, (_, index) => index + 1);

  return (
    <section className="content-block-card declarative-block" aria-labelledby={headingId}>
      <div className="declarative-block-head">
        <h4 id={headingId} className="declarative-block-title ailora-serif">
          {block.title}
        </h4>
        {block.description ? <p className="declarative-block-desc">{block.description}</p> : null}
      </div>
      <QuestionnaireChoices
        className="declarative-rating-choices"
        role="radiogroup"
        aria-labelledby={headingId}
        aria-describedby={block.min_label || block.max_label ? endsId : undefined}
      >
        {scale.map((n) => (
          <QuestionnaireChoice
            key={n}
            type="radio"
            name={`declarative-${block.id}-${groupId}`}
            value={String(n)}
            checked={value === n}
            ariaLabel={formatChatCopy(copy.declarativeRatingOption, {
              value: formatNumber(n, locale),
              max: formatNumber(block.max, locale),
            })}
            onCheckedChange={() => {
              setValue(n);
              setSaved(false);
              setError(null);
            }}
          >
            {n}
          </QuestionnaireChoice>
        ))}
      </QuestionnaireChoices>
      {block.min_label || block.max_label ? (
        <div id={endsId} className="declarative-rating-ends">
          <span>{block.min_label ?? ''}</span>
          <span>{block.max_label ?? ''}</span>
        </div>
      ) : null}
      <SubmissionFooter
        saving={saving}
        saved={saved}
        error={error}
        submitLabel={copy.declarativeSubmitRating}
        savedLabel={copy.declarativeUpdateRating}
        copy={copy}
        disabled={!onSubmit}
        onSubmit={() => {
          void handleSubmit();
        }}
      />
    </section>
  );
}

export function DeclarativeBlockCard(props: DeclarativeBlockCardProps) {
  switch (props.block.type) {
    case 'comparison_table':
      return (
        <ComparisonTableCard
          block={props.block}
          existingAnswer={props.existingAnswer}
          copy={props.copy}
          onSubmit={props.onSubmit}
        />
      );
    case 'slider':
      return <SliderCard {...props} block={props.block} />;
    case 'rating':
      return <RatingCard {...props} block={props.block} />;
  }
}
