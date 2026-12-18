import type { ElicitationField, ElicitationSchema, LocaleCode } from '../lib/types.js';
import { Select } from './ui/Select.js';
import { Switch } from './ui/Switch.js';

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
  const isEn = locale === 'en-US';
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
      errors.push(isEn ? `${label} is required` : `请填写「${label}」`);
    }
  }
  for (const [key, field] of Object.entries(schema.properties)) {
    const value = values[key];
    if (value === undefined || value === null) continue;
    const label = field.title?.trim() || key;
    if (field.type === 'string') {
      if (typeof value !== 'string') {
        errors.push(isEn ? `${label} must be text` : `「${label}」需要填写文字`);
        continue;
      }
      if (field.minLength !== undefined && value.length < field.minLength) {
        errors.push(
          isEn ? `${label} is too short` : `「${label}」太短了（至少 ${field.minLength} 字）`,
        );
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        errors.push(
          isEn ? `${label} is too long` : `「${label}」太长了（最多 ${field.maxLength} 字）`,
        );
      }
      if (field.enum && field.enum.length > 0 && !field.enum.includes(value)) {
        errors.push(isEn ? `Choose a valid ${label}` : `请选择有效的「${label}」`);
      }
      if (
        field.format === 'email' &&
        value.trim() &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
      ) {
        errors.push(isEn ? `${label} must be an email` : `「${label}」需要是邮箱地址`);
      }
      if (field.format === 'uri' && value.trim()) {
        try {
          new URL(value.trim());
        } catch {
          errors.push(isEn ? `${label} must be a URL` : `「${label}」需要是网址`);
        }
      }
    } else if (field.type === 'number' || field.type === 'integer') {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) {
        errors.push(isEn ? `${label} must be a number` : `「${label}」需要填写数字`);
        continue;
      }
      if (field.type === 'integer' && !Number.isInteger(num)) {
        errors.push(isEn ? `${label} must be a whole number` : `「${label}」需要是整数`);
      }
      if (field.minimum !== undefined && num < field.minimum) {
        errors.push(
          isEn ? `${label} is below the minimum` : `「${label}」不能小于 ${field.minimum}`,
        );
      }
      if (field.maximum !== undefined && num > field.maximum) {
        errors.push(
          isEn ? `${label} is above the maximum` : `「${label}」不能大于 ${field.maximum}`,
        );
      }
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push(isEn ? `${label} must be yes or no` : `「${label}」需要选择是或否`);
      }
    } else if (field.type === 'array') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        errors.push(isEn ? `${label} must be a list` : `「${label}」需要是列表`);
        continue;
      }
      if (field.minItems !== undefined && value.length < field.minItems) {
        errors.push(
          isEn
            ? `Choose at least ${field.minItems} for ${label}`
            : `「${label}」至少选择 ${field.minItems} 项`,
        );
      }
      if (field.maxItems !== undefined && value.length > field.maxItems) {
        errors.push(
          isEn
            ? `Choose at most ${field.maxItems} for ${label}`
            : `「${label}」最多选择 ${field.maxItems} 项`,
        );
      }
      const allowed = field.items?.enum;
      if (allowed && allowed.length > 0 && value.some((item) => !allowed.includes(item))) {
        errors.push(isEn ? `Choose valid ${label}` : `请选择有效的「${label}」`);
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
  const isEn = locale === 'en-US';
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
                <span>{value === true ? (isEn ? 'Yes' : '是') : isEn ? 'No' : '否'}</span>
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
                  placeholder={isEn ? 'Choose one' : '请选择'}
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
                  <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {choices.map((choice) => {
                      const active = selected.includes(choice.value);
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          className={`settings-btn settings-btn-small ${active ? 'settings-btn-primary' : ''}`}
                          aria-pressed={active}
                          disabled={disabled}
                          onClick={() => toggle(choice.value)}
                        >
                          {choice.label}
                        </button>
                      );
                    })}
                  </span>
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
                  placeholder={isEn ? 'Separate items with commas' : '多项请用逗号分隔'}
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
