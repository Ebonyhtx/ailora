import type { ElicitationField, ElicitationSchema, LocaleCode } from '../lib/types.js';
import { getCopy } from '../lib/i18n.js';
import { formatChatCopy } from '../lib/copy/chat.js';
import { Select } from './ui/Select.js';
import { Switch } from './ui/Switch.js';
import { QuestionnaireChoice, QuestionnaireChoices } from './ui/questionnaire.js';

export type ElicitationValues = Record<string, unknown>;

function defaultForField(field: ElicitationField): unknown {
  if (field.default !== undefined) return field.default;
  if (field.type === 'boolean') return false;
  if (field.type === 'array') return [];
  return undefined;
}

export function initialElicitationValues(
  schema: ElicitationSchema | null | undefined,
): ElicitationValues {
  const out: ElicitationValues = {};
  if (!schema) return out;
  for (const [key, field] of Object.entries(schema.properties)) {
    const value = defaultForField(field);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function validateElicitationValues(
  schema: ElicitationSchema | null | undefined,
  values: ElicitationValues,
  locale: LocaleCode,
): string[] {
  if (!schema) return [];
  const chat = getCopy(locale).chat;
  const errors: string[] = [];
  for (const key of schema.required) {
    const field = schema.properties[key];
    if (!field) continue;
    const value = values[key];
    const empty =
      value === undefined ||
      value === null ||
      (typeof value === 'string' && value.trim() === '') ||
      (Array.isArray(value) && value.length === 0);
    if (empty) {
      const label = field.title?.trim() || key;
      errors.push(formatChatCopy(chat.elicitationRequired, { label }));
    }
  }
  for (const [key, field] of Object.entries(schema.properties)) {
    const value = values[key];
    if (value === undefined || value === null) continue;
    const label = field.title?.trim() || key;
    if (field.type === 'string') {
      if (typeof value !== 'string') {
        errors.push(formatChatCopy(chat.elicitationMustBeText, { label }));
        continue;
      }
      if (field.minLength !== undefined && value.length < field.minLength) {
        errors.push(formatChatCopy(chat.elicitationTooShort, { label, min: field.minLength }));
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        errors.push(formatChatCopy(chat.elicitationTooLong, { label, max: field.maxLength }));
      }
      if (field.enum && field.enum.length > 0 && !field.enum.includes(value)) {
        errors.push(formatChatCopy(chat.elicitationInvalidChoice, { label }));
      }
      if (
        field.format === 'email' &&
        value.trim() &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
      ) {
        errors.push(formatChatCopy(chat.elicitationMustBeEmail, { label }));
      }
      if (field.format === 'uri' && value.trim()) {
        try {
          new URL(value.trim());
        } catch {
          errors.push(formatChatCopy(chat.elicitationMustBeUrl, { label }));
        }
      }
    } else if (field.type === 'number' || field.type === 'integer') {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) {
        errors.push(formatChatCopy(chat.elicitationMustBeNumber, { label }));
        continue;
      }
      if (field.type === 'integer' && !Number.isInteger(num)) {
        errors.push(formatChatCopy(chat.elicitationMustBeInteger, { label }));
      }
      if (field.minimum !== undefined && num < field.minimum) {
        errors.push(formatChatCopy(chat.elicitationBelowMin, { label, min: field.minimum }));
      }
      if (field.maximum !== undefined && num > field.maximum) {
        errors.push(formatChatCopy(chat.elicitationAboveMax, { label, max: field.maximum }));
      }
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push(formatChatCopy(chat.elicitationMustBeBoolean, { label }));
      }
    } else if (field.type === 'array') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        errors.push(formatChatCopy(chat.elicitationMustBeList, { label }));
        continue;
      }
      if (field.minItems !== undefined && value.length < field.minItems) {
        errors.push(formatChatCopy(chat.elicitationMinItems, { label, min: field.minItems }));
      }
      if (field.maxItems !== undefined && value.length > field.maxItems) {
        errors.push(formatChatCopy(chat.elicitationMaxItems, { label, max: field.maxItems }));
      }
      const allowed = field.items?.enum;
      if (allowed && allowed.length > 0 && value.some((item) => !allowed.includes(item))) {
        errors.push(formatChatCopy(chat.elicitationInvalidChoicePlural, { label }));
      }
    }
  }
  return errors;
}

export function cleanElicitationValues(
  schema: ElicitationSchema | null | undefined,
  values: ElicitationValues,
): ElicitationValues {
  const out: ElicitationValues = {};
  if (!schema) return out;
  for (const key of Object.keys(schema.properties)) {
    const value = values[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      if (value.trim() === '') continue;
      out[key] = value;
    } else if (Array.isArray(value)) {
      const list = value.filter(
        (item): item is string => typeof item === 'string' && item.trim() !== '',
      );
      if (list.length > 0) out[key] = list;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface ElicitationFieldsProps {
  readonly schema: ElicitationSchema;
  readonly values: ElicitationValues;
  readonly onChange: (next: ElicitationValues) => void;
  readonly disabled?: boolean | undefined;
  readonly locale: LocaleCode;
}

export function ElicitationFields({
  schema,
  values,
  onChange,
  disabled = false,
  locale,
}: ElicitationFieldsProps) {
  const chat = getCopy(locale).chat;
  const entries = Object.entries(schema.properties);
  if (entries.length === 0) return null;
  const setField = (key: string, value: unknown) => {
    onChange({ ...values, [key]: value });
  };
  return (
    <div className="slip-detail-list" data-elicitation-form="true">
      {entries.map(([key, field]) => {
        const label = field.title?.trim() || key;
        const value = values[key];
        const required = schema.required.includes(key);
        if (field.type === 'boolean') {
          return (
            <div key={key} className="slip-detail-row">
              <span className="slip-detail-label">
                {label}
                {required ? ' *' : ''}
              </span>
              <span
                className="slip-detail-value"
                style={{ display: 'flex', alignItems: 'center', gap: 8 }}
              >
                <Switch
                  checked={value === true}
                  onCheckedChange={(next) => setField(key, next)}
                  ariaLabel={label}
                  disabled={disabled}
                />
                <span>{value === true ? chat.yes : chat.no}</span>
              </span>
            </div>
          );
        }
        if (field.type === 'string' && field.enum && field.enum.length > 0) {
          const options = field.enum.map((item, index) => ({
            value: item,
            label: field.enumNames?.[index] ?? item,
          }));
          return (
            <div key={key} className="slip-detail-row">
              <span className="slip-detail-label">
                {label}
                {required ? ' *' : ''}
              </span>
              <span className="slip-detail-value">
                <Select
                  value={typeof value === 'string' ? value : ''}
                  onChange={(next) => setField(key, next)}
                  options={options}
                  ariaLabel={label}
                  disabled={disabled}
                  placeholder={chat.elicitationSelectPlaceholder}
                />
                {field.description ? (
                  <span className="settings-row-desc" style={{ display: 'block', marginTop: 4 }}>
                    {field.description}
                  </span>
                ) : null}
              </span>
            </div>
          );
        }
        if (field.type === 'array') {
          const choices =
            field.items?.oneOf?.map((item) => ({ value: item.const, label: item.title })) ??
            field.items?.enum?.map((item) => ({ value: item, label: item })) ??
            null;
          const selected = Array.isArray(value)
            ? value.filter((v): v is string => typeof v === 'string')
            : [];
          const toggle = (item: string) => {
            const next = selected.includes(item)
              ? selected.filter((v) => v !== item)
              : [...selected, item];
            setField(key, next);
          };
          if (choices && choices.length > 0) {
            return (
              <div key={key} className="slip-detail-row">
                <span className="slip-detail-label">
                  {label}
                  {required ? ' *' : ''}
                </span>
                <span className="slip-detail-value">
                  <QuestionnaireChoices className="gap-1.5">
                    {choices.map((choice) => {
                      const active = selected.includes(choice.value);
                      return (
                        <QuestionnaireChoice
                          key={choice.value}
                          type="checkbox"
                          value={choice.value}
                          checked={active}
                          disabled={disabled}
                          onCheckedChange={() => toggle(choice.value)}
                        >
                          {choice.label}
                        </QuestionnaireChoice>
                      );
                    })}
                  </QuestionnaireChoices>
                </span>
              </div>
            );
          }
          return (
            <div key={key} className="slip-detail-row">
              <span className="slip-detail-label">
                {label}
                {required ? ' *' : ''}
              </span>
              <span className="slip-detail-value">
                <input
                  type="text"
                  className="ailora-field"
                  aria-label={label}
                  disabled={disabled}
                  value={selected.join(', ')}
                  placeholder={chat.elicitationSeparateItems}
                  onChange={(e) =>
                    setField(
                      key,
                      e.target.value
                        .split(/[,，]/)
                        .map((item) => item.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </span>
            </div>
          );
        }
        if (field.type === 'number' || field.type === 'integer') {
          return (
            <div key={key} className="slip-detail-row">
              <span className="slip-detail-label">
                {label}
                {required ? ' *' : ''}
              </span>
              <span className="slip-detail-value">
                <input
                  type="number"
                  className="ailora-field"
                  aria-label={label}
                  disabled={disabled}
                  min={field.minimum}
                  max={field.maximum}
                  step={field.type === 'integer' ? 1 : 'any'}
                  value={value === undefined || value === null ? '' : String(value)}
                  onChange={(e) =>
                    setField(key, e.target.value === '' ? undefined : Number(e.target.value))
                  }
                />
                {field.description ? (
                  <span className="settings-row-desc" style={{ display: 'block', marginTop: 4 }}>
                    {field.description}
                  </span>
                ) : null}
              </span>
            </div>
          );
        }
        const inputType =
          field.format === 'date'
            ? 'date'
            : field.format === 'email'
              ? 'email'
              : field.format === 'uri'
                ? 'url'
                : field.format === 'date-time'
                  ? 'datetime-local'
                  : 'text';
        return (
          <div key={key} className="slip-detail-row">
            <span className="slip-detail-label">
              {label}
              {required ? ' *' : ''}
            </span>
            <span className="slip-detail-value">
              <input
                type={inputType}
                className="ailora-field"
                aria-label={label}
                disabled={disabled}
                minLength={field.minLength}
                maxLength={field.maxLength}
                value={typeof value === 'string' ? value : ''}
                onChange={(e) => setField(key, e.target.value)}
              />
              {field.description ? (
                <span className="settings-row-desc" style={{ display: 'block', marginTop: 4 }}>
                  {field.description}
                </span>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
