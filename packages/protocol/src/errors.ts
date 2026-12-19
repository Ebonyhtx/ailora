import { z } from 'zod';

/**
 * Canonical Ailora error taxonomy (`docs/10-engineering-standards.md` Section 2).
 */
export const AiloraErrorCodeSchema = z.enum([
  'ERR_AUTH_UNAUTHENTICATED',
  'ERR_AUTH_FORBIDDEN',
  'ERR_AUTH_ORIGIN_MISMATCH',
  'ERR_AUTH_INVITE_INVALID',
  'ERR_AUTH_INVITE_REVOKED',
  'ERR_AUTH_RATE_LIMITED',
  'ERR_APPROVAL_REQUIRED',
  'ERR_APPROVAL_EXPIRED',
  'ERR_APPROVAL_DENIED',
  'ERR_APPROVAL_MISMATCH',
  'ERR_APPROVAL_HIGH_RISK_SCOPE',
  'ERR_HUMAN_CHECKPOINT_REQUIRED',
  'ERR_PAYMENT_APPROVAL_EXPIRED',
  'ERR_VAULT_LOCKED',
  'ERR_VAULT_HANDLE_MISSING',
  'ERR_VAULT_CORRUPT',
  'ERR_VAULT_DECRYPT_FAILED',
  'ERR_MODEL_CONFIG_CORRUPT',
  'ERR_LLM_RATE_LIMIT',
  'ERR_CONNECTOR_RATE_LIMITED',
  'ERR_BROWSER_BRIDGE_UNAVAILABLE',
  'ERR_BROWSER_TAKEOVER_REQUIRED',
  'ERR_LLM_TIMEOUT',
  'ERR_LLM_AUTH',
  'ERR_LLM_INVALID',
  'ERR_SANDBOX_TIMEOUT',
  'ERR_SANDBOX_OOM',
  'ERR_SANDBOX_BROKER_UNAVAILABLE',
  'ERR_SANDBOX_IMAGE_MISSING',
  'ERR_SANDBOX_PATH_VIOLATION',
  'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
  'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
  'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
  'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
  'ERR_SYNC_CURSOR_EXPIRED',
  'ERR_VALIDATION',
  'ERR_NOT_FOUND',
  'ERR_CONFLICT',
  'ERR_SSRF_BLOCKED',
  'ERR_SKILL_UNTRUSTED',
  'ERR_TX_INVARIANT',
  'ERR_INTERNAL',
]);

export type AiloraErrorCode = z.infer<typeof AiloraErrorCodeSchema>;

export const ApiErrorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: AiloraErrorCodeSchema,
        message: z.string().min(1),
        retryable: z.boolean(),
        trace_id: z.string().min(1),
        details: z.record(z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

const RETRYABLE_ERROR_CODES = new Set<AiloraErrorCode>([
  'ERR_LLM_RATE_LIMIT',
  'ERR_LLM_TIMEOUT',
  'ERR_SANDBOX_TIMEOUT',
  'ERR_SANDBOX_OOM',
  'ERR_SANDBOX_BROKER_UNAVAILABLE',
]);

const DEFAULT_HTTP_STATUS: Readonly<Record<AiloraErrorCode, number>> = {
  ERR_AUTH_UNAUTHENTICATED: 401,
  ERR_AUTH_FORBIDDEN: 403,
  ERR_AUTH_ORIGIN_MISMATCH: 403,
  ERR_AUTH_INVITE_INVALID: 400,
  ERR_AUTH_INVITE_REVOKED: 403,
  ERR_AUTH_RATE_LIMITED: 429,
  ERR_APPROVAL_REQUIRED: 409,
  ERR_APPROVAL_EXPIRED: 409,
  ERR_APPROVAL_DENIED: 403,
  ERR_APPROVAL_MISMATCH: 403,
  ERR_APPROVAL_HIGH_RISK_SCOPE: 400,
  ERR_HUMAN_CHECKPOINT_REQUIRED: 409,
  ERR_PAYMENT_APPROVAL_EXPIRED: 409,
  ERR_VAULT_LOCKED: 423,
  ERR_VAULT_HANDLE_MISSING: 404,
  ERR_VAULT_CORRUPT: 500,
  ERR_VAULT_DECRYPT_FAILED: 403,
  ERR_MODEL_CONFIG_CORRUPT: 500,
  ERR_LLM_RATE_LIMIT: 429,
  ERR_CONNECTOR_RATE_LIMITED: 429,
  ERR_BROWSER_BRIDGE_UNAVAILABLE: 503,
  ERR_BROWSER_TAKEOVER_REQUIRED: 409,
  ERR_LLM_TIMEOUT: 504,
  ERR_LLM_AUTH: 401,
  ERR_LLM_INVALID: 400,
  ERR_SANDBOX_TIMEOUT: 504,
  ERR_SANDBOX_OOM: 507,
  ERR_SANDBOX_BROKER_UNAVAILABLE: 503,
  ERR_SANDBOX_IMAGE_MISSING: 503,
  ERR_SANDBOX_PATH_VIOLATION: 403,
  ERR_SANDBOX_PACKAGE_NETWORK_DISABLED: 403,
  ERR_SANDBOX_PACKAGE_REGISTRY_MISSING: 503,
  ERR_SANDBOX_PACKAGE_REGISTRY_INVALID: 503,
  ERR_SANDBOX_PACKAGE_CACHE_MISSING: 503,
  ERR_SYNC_CURSOR_EXPIRED: 410,
  ERR_VALIDATION: 400,
  ERR_NOT_FOUND: 404,
  ERR_CONFLICT: 409,
  ERR_SSRF_BLOCKED: 403,
  ERR_SKILL_UNTRUSTED: 403,
  ERR_TX_INVARIANT: 500,
  ERR_INTERNAL: 500,
};

export function isRetryableErrorCode(code: AiloraErrorCode): boolean {
  return RETRYABLE_ERROR_CODES.has(code);
}

export interface AiloraErrorOptions {
  retryable?: boolean | undefined;
  httpStatus?: number | undefined;
  traceId?: string | undefined;
  details?: Record<string, unknown> | undefined;
  cause?: unknown;
}

/**
 * Structured error carrying Ailora's domain taxonomy code and retryability metadata.
 */
export class AiloraError extends Error {
  readonly code: AiloraErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: number;
  readonly traceId: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: AiloraErrorCode, message: string, options: AiloraErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AiloraError';
    this.code = code;
    this.retryable = options.retryable ?? isRetryableErrorCode(code);
    this.httpStatus = options.httpStatus ?? DEFAULT_HTTP_STATUS[code];
    this.traceId = options.traceId;
    this.details = options.details;
  }

  toEnvelope(fallbackTraceId = 'unknown'): ApiErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        trace_id: this.traceId ?? fallbackTraceId,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_JSON_DEPTH = 64;

/**
 * Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`) in parsed JSON graphs.
 */
export function assertNoPrototypePollution(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new AiloraError('ERR_VALIDATION', `JSON payload exceeded max depth of ${MAX_JSON_DEPTH}`);
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPrototypePollution(item, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new AiloraError('ERR_VALIDATION', `Forbidden object key "${key}" in JSON payload`);
    }
    assertNoPrototypePollution(obj[key], depth + 1);
  }
}

/**
 * Parses raw JSON safely while blocking prototype-pollution keys and optionally validating via Zod.
 */
export function safeJsonParse<T = unknown>(raw: string, schema?: z.ZodType<T>): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AiloraError('ERR_VALIDATION', 'Malformed JSON payload', { cause: error });
  }

  assertNoPrototypePollution(parsed);

  if (!schema) {
    return parsed as T;
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new AiloraError('ERR_VALIDATION', 'Payload failed schema validation', {
      details: { issues: result.error.issues },
    });
  }
  return result.data;
}
