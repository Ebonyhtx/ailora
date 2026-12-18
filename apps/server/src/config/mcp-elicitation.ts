import { createHash } from 'node:crypto';
import { AiloraError } from '@ailora/protocol';

export interface ElicitationFieldProjection {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  readonly title?: string;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly enumNames?: readonly string[];
  readonly default?: string | number | boolean | readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: 'date' | 'uri' | 'email' | 'date-time';
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly items?: {
    readonly type: 'string';
    readonly enum?: readonly string[];
    readonly oneOf?: ReadonlyArray<{ readonly const: string; readonly title: string }>;
  };
}

export interface ElicitationSchemaProjection {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, ElicitationFieldProjection>>;
  readonly required: readonly string[];
}

export interface ElicitationProjection {
  readonly mode: 'form' | 'url';
  readonly message: string;
  readonly url?: string;
  readonly elicitation_id?: string;
  readonly requestedSchema: ElicitationSchemaProjection;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`)
    .join(',')}}`;
}

export function sha256HexText(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function clipText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function numberInRange(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function safeHttpUrl(raw: unknown): string | undefined {
  const text = clipText(raw, 1000);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.toString().slice(0, 1000);
  } catch {
    return undefined;
  }
}

function projectField(raw: unknown): ElicitationFieldProjection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = obj['type'];
  if (
    type !== 'string' &&
    type !== 'number' &&
    type !== 'integer' &&
    type !== 'boolean' &&
    type !== 'array'
  ) {
    return null;
  }
  const title = clipText(obj['title'], 120);
  const description = clipText(obj['description'], 400);
  const base = {
    type: type as ElicitationFieldProjection['type'],
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
  if (type === 'string') {
    const enumRaw = Array.isArray(obj['enum']) ? obj['enum'] : [];
    const enumValues = enumRaw
      .filter((v): v is string => typeof v === 'string')
      .slice(0, 50)
      .map((v) => v.slice(0, 200));
    const enumNamesRaw = Array.isArray(obj['enumNames']) ? obj['enumNames'] : [];
    const enumNames = enumNamesRaw
      .filter((v): v is string => typeof v === 'string')
      .slice(0, 50)
      .map((v) => v.slice(0, 120));
    const formatRaw = obj['format'];
    const format =
      formatRaw === 'date' ||
      formatRaw === 'uri' ||
      formatRaw === 'email' ||
      formatRaw === 'date-time'
        ? formatRaw
        : undefined;
    const minLength = numberInRange(obj['minLength'], 0, 5000);
    const maxLength = numberInRange(obj['maxLength'], 0, 5000);
    const def = typeof obj['default'] === 'string' ? obj['default'].slice(0, 500) : undefined;
    return {
      ...base,
      ...(enumValues.length > 0 ? { enum: enumValues } : {}),
      ...(enumNames.length > 0 ? { enumNames } : {}),
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(def !== undefined ? { default: def } : {}),
    };
  }
  if (type === 'number' || type === 'integer') {
    const minRaw = obj['minimum'];
    const maxRaw = obj['maximum'];
    const minimum = typeof minRaw === 'number' && Number.isFinite(minRaw) ? minRaw : undefined;
    const maximum = typeof maxRaw === 'number' && Number.isFinite(maxRaw) ? maxRaw : undefined;
    const def =
      typeof obj['default'] === 'number' && Number.isFinite(obj['default'])
        ? (obj['default'] as number)
        : undefined;
    return {
      ...base,
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(def !== undefined ? { default: def } : {}),
    };
  }
  if (type === 'boolean') {
    const def = typeof obj['default'] === 'boolean' ? obj['default'] : undefined;
    return { ...base, ...(def !== undefined ? { default: def } : {}) };
  }
  // array of strings
  const minItems = numberInRange(obj['minItems'], 0, 50);
  const maxItems = numberInRange(obj['maxItems'], 0, 50);
  const itemsRaw =
    obj['items'] && typeof obj['items'] === 'object' && !Array.isArray(obj['items'])
      ? (obj['items'] as Record<string, unknown>)
      : {};
  const itemEnum = Array.isArray(itemsRaw['enum'])
    ? itemsRaw['enum']
        .filter((v): v is string => typeof v === 'string')
        .slice(0, 50)
        .map((v) => v.slice(0, 200))
    : undefined;
  const oneOfRaw = Array.isArray(itemsRaw['oneOf'])
    ? itemsRaw['oneOf']
    : Array.isArray(itemsRaw['anyOf'])
      ? itemsRaw['anyOf']
      : [];
  const oneOf = oneOfRaw
    .filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object')
    .slice(0, 50)
    .map((v) => ({
      const: String(v['const'] ?? '').slice(0, 200),
      title: String(v['title'] ?? v['const'] ?? '').slice(0, 120),
    }))
    .filter((v) => v.const.length > 0);
  const def = Array.isArray(obj['default'])
    ? (obj['default'] as unknown[])
        .filter((v): v is string => typeof v === 'string')
        .slice(0, 50)
        .map((v) => v.slice(0, 200))
    : undefined;
  return {
    ...base,
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(def !== undefined ? { default: def } : {}),
    items: {
      type: 'string',
      ...(itemEnum && itemEnum.length > 0 ? { enum: itemEnum } : {}),
      ...(oneOf.length > 0 ? { oneOf } : {}),
    },
  };
}

/**
 * Redacted, bounded projection of an MCP elicitation request. External values are untrusted
 * data and retain only renderable form schema fields (no arbitrary extra keys).
 */
export function projectMcpElicitation(rawParams: unknown): ElicitationProjection {
  const params =
    rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};
  const message = clipText(params['message'], 2000) ?? 'MCP server requested additional input';
  const mode = params['mode'] === 'url' ? 'url' : 'form';
  if (mode === 'url') {
    const url = safeHttpUrl(params['url']);
    const elicitationId = clipText(params['elicitationId'], 200);
    return {
      mode: 'url',
      message,
      ...(url ? { url } : {}),
      ...(elicitationId ? { elicitation_id: elicitationId } : {}),
      requestedSchema: { type: 'object', properties: {}, required: [] },
    };
  }
  const rawSchema =
    params['requestedSchema'] &&
    typeof params['requestedSchema'] === 'object' &&
    !Array.isArray(params['requestedSchema'])
      ? (params['requestedSchema'] as Record<string, unknown>)
      : {};
  const rawProps =
    rawSchema['properties'] &&
    typeof rawSchema['properties'] === 'object' &&
    !Array.isArray(rawSchema['properties'])
      ? (rawSchema['properties'] as Record<string, unknown>)
      : {};
  const properties: Record<string, ElicitationFieldProjection> = {};
  for (const key of Object.keys(rawProps).sort().slice(0, 50)) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
    const field = projectField(rawProps[key]);
    if (field) properties[key] = field;
  }
  const requiredRaw = Array.isArray(rawSchema['required']) ? rawSchema['required'] : [];
  const required = requiredRaw
    .filter((v): v is string => typeof v === 'string' && Object.hasOwn(properties, v))
    .slice(0, 50);
  return {
    mode: 'form',
    message,
    requestedSchema: { type: 'object', properties, required },
  };
}

export function elicitationFingerprint(projection: ElicitationProjection): string {
  return sha256HexText(
    stableJson({
      mode: projection.mode,
      message: projection.message,
      url: projection.url ?? null,
      elicitation_id: projection.elicitation_id ?? null,
      requestedSchema: projection.requestedSchema,
    }),
  );
}

function validateFieldValue(
  key: string,
  field: ElicitationFieldProjection,
  value: unknown,
): string | number | boolean | string[] {
  if (field.type === 'string') {
    if (typeof value !== 'string') {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a string`);
    }
    if (field.enum && !field.enum.includes(value)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be one of the allowed options`);
    }
    if (field.minLength !== undefined && value.length < field.minLength) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" is shorter than minLength`);
    }
    if (field.maxLength !== undefined && value.length > field.maxLength) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" is longer than maxLength`);
    }
    if (field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a valid email`);
    }
    if (field.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a date`);
    }
    if (
      field.format === 'date-time' &&
      (Number.isNaN(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T/.test(value))
    ) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be an ISO date-time`);
    }
    if (field.format === 'uri') {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a valid URI`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new AiloraError('ERR_VALIDATION', `Field "${key}" must use http or https`);
      }
    }
    return value.slice(0, 2000);
  }
  if (field.type === 'number' || field.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a number`);
    }
    if (field.type === 'integer' && !Number.isInteger(value)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be an integer`);
    }
    if (field.minimum !== undefined && value < field.minimum) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" is below minimum`);
    }
    if (field.maximum !== undefined && value > field.maximum) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" is above maximum`);
    }
    return value;
  }
  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be a boolean`);
    }
    return value;
  }
  if (!Array.isArray(value)) {
    throw new AiloraError('ERR_VALIDATION', `Field "${key}" must be an array`);
  }
  if (field.minItems !== undefined && value.length < field.minItems) {
    throw new AiloraError('ERR_VALIDATION', `Field "${key}" has too few items`);
  }
  if (field.maxItems !== undefined && value.length > field.maxItems) {
    throw new AiloraError('ERR_VALIDATION', `Field "${key}" has too many items`);
  }
  const allowed = field.items?.enum
    ? new Set(field.items.enum)
    : field.items?.oneOf
      ? new Set(field.items.oneOf.map((item) => item.const))
      : null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" items must be strings`);
    }
    if (allowed && !allowed.has(item)) {
      throw new AiloraError('ERR_VALIDATION', `Field "${key}" contains an invalid option`);
    }
    out.push(item.slice(0, 200));
  }
  return out.slice(0, 50);
}

/**
 * Validates submitted elicitation content against the stored requestedSchema. Values are
 * returned sanitized and must never be logged or echoed into conversation history.
 */
export function validateElicitationContent(
  projection: ElicitationProjection,
  rawContent: unknown,
): Record<string, unknown> {
  if (!rawContent || typeof rawContent !== 'object' || Array.isArray(rawContent)) {
    throw new AiloraError('ERR_VALIDATION', 'elicitation_content must be an object');
  }
  const obj = rawContent as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > 50) {
    throw new AiloraError('ERR_VALIDATION', 'elicitation_content contains too many fields');
  }
  const serialized = JSON.stringify(obj);
  if (serialized.length > 16 * 1024) {
    throw new AiloraError('ERR_VALIDATION', 'elicitation_content exceeds size limit');
  }
  if (projection.mode === 'url') {
    if (keys.length > 0) {
      throw new AiloraError('ERR_VALIDATION', 'URL elicitations do not accept form content');
    }
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const field = projection.requestedSchema.properties[key];
    if (!field) {
      throw new AiloraError('ERR_VALIDATION', `Unknown elicitation field "${key}"`);
    }
    out[key] = validateFieldValue(key, field, obj[key]);
  }
  for (const requiredKey of projection.requestedSchema.required) {
    if (!(requiredKey in out)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Missing required elicitation field "${requiredKey}"`,
      );
    }
  }
  return out;
}

export function elicitationContentHandle(approvalId: string): string {
  return `cred://mcp-elicitation-${approvalId.replace(/[^a-z0-9._-]/gi, '').toLowerCase()}`;
}

export function projectionFromStoredContext(row: {
  readonly mode: string | null;
  readonly url: string | null;
  readonly requested_schema_json: string;
  readonly message: string;
}): ElicitationProjection {
  let requestedSchema: ElicitationSchemaProjection = {
    type: 'object',
    properties: {},
    required: [],
  };
  try {
    const parsed = JSON.parse(row.requested_schema_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj['type'] === 'object' && obj['properties'] && typeof obj['properties'] === 'object') {
        requestedSchema = obj as unknown as ElicitationSchemaProjection;
      }
    }
  } catch {
    // keep empty schema
  }
  return {
    mode: row.mode === 'url' ? 'url' : 'form',
    message: row.message,
    ...(row.url ? { url: row.url } : {}),
    requestedSchema,
  };
}
