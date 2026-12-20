import { resolve } from 'node:path';
import { z } from 'zod';
import {
  AiloraError,
  BundlePreviewModeSchema,
  DEFAULT_SANDBOX_IMAGE,
  normalizeA2aEndpoint,
} from '@ailora/protocol';
import {
  isBundleHostNamespace,
  parseBundleBaseOrigin,
  validateBundleBaseOriginForMain,
  type ParsedBundleOrigin,
} from './bundle-origin.js';

const BooleanEnvSchema = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    const lower = value.trim().toLowerCase();
    if (lower === '1') return true;
    if (lower === '0') return false;
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    return value;
  })
  .refine((value) => value === undefined || typeof value === 'boolean', {
    message: 'Expected a boolean value (true/false/1/0)',
  });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  AILORA_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  AILORA_HOST: z.string().min(1).default('127.0.0.1'),
  AILORA_DATA_DIR: z.string().min(1).default('./.ailora-data'),
  AILORA_MASTER_KEY: z.string().optional(),
  AILORA_SEAL_KEY_PATH: z.string().optional(),
  AILORA_BROKER_SECRET: z.string().optional(),
  AILORA_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  AILORA_MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).max(16).default(3),
  AILORA_DOMAIN: z.string().min(1).default('localhost'),
  AILORA_SANDBOX_BROKER_URL: z.string().url().optional(),
  AILORA_SANDBOX_IMAGE: z.string().min(1).max(200).optional(),
  LITESTREAM_METRICS_URL: z.string().url().optional(),
  AILORA_BROWSER_CDP_URL: z.string().url().optional(),
  AILORA_BROWSER_CDP_TOKEN: z.string().min(32).max(256).optional(),
  AILORA_BROWSER_ENABLED: BooleanEnvSchema,
  AILORA_BROWSER_BROKER_MANAGED: BooleanEnvSchema,
  AILORA_BUNDLE_ORIGIN: z.string().optional(),
  AILORA_BUNDLE_PREVIEW_MODE: BundlePreviewModeSchema.default('auto'),
  AILORA_BUNDLE_PREVIEW_SECRET: z.string().optional(),
  AILORA_PUBLIC_ORIGIN: z.string().url().optional(),
  AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: z.string().optional(),
  AILORA_PUBLIC_DIR: z.string().optional(),
  AILORA_RUNNER_ENABLED: BooleanEnvSchema,
  AILORA_A2A_ALLOWED_ENDPOINTS: z.string().optional(),
});

export interface ServerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly masterKey: string | undefined;
  /** Optional external per-user seal-file path (`AILORA_SEAL_KEY_PATH`). */
  readonly sealKeyPath: string | undefined;
  readonly brokerSecret: string | undefined;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  readonly maxConcurrentRuns: number;
  readonly domain: string;
  readonly sandboxBrokerUrl: string | undefined;
  readonly sandboxImage: string;
  /** Optional Litestream Prometheus/JSON status endpoint for `litestream_lag_sec` (ADR-0068). */
  readonly litestreamMetricsUrl: string | undefined;
  readonly browserCdpUrl: string | undefined;
  /** Shared control token for the browser sidecar CDP bridge (compose-generated secret). */
  readonly browserCdpToken: string | undefined;
  /** ADR-0069: browser sidecar verification is enabled by default; false yields honest unavailable. */
  readonly browserEnabled: boolean;
  /** Whether the browser sidecar is broker-managed (compose) or an external local CDP sidecar. */
  readonly browserBrokerManaged: boolean;
  /** Parsed per-bundle base origin (`AILORA_BUNDLE_ORIGIN` or local `*.bundle.localhost`). */
  readonly bundleOrigin: ParsedBundleOrigin | undefined;
  readonly bundlePreviewMode: 'per_bundle' | 'opaque_fallback' | 'auto';
  /** Optional HMAC secret for opaque fallback tokens; derived from master key/random when absent. */
  readonly bundlePreviewSecret: string | undefined;
  /** Origin of the main web app (used for bundle CSP `frame-ancestors`). */
  readonly publicOrigin: string;
  readonly allowPrivateEgressHosts: readonly string[];
  readonly publicDir: string | undefined;
  /** ADR-0071: outbound runner pairing/WebSocket endpoints are opt-in (default off). */
  readonly runnerEnabled: boolean;
  /** ADR-0071: explicit HTTPS-only allowlist for A2A endpoints (empty = A2A disabled). */
  readonly a2aAllowedEndpoints: readonly string[];
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Single validated entrypoint reading environment configuration (`docs/10-engineering-standards.md` Section 1).
 */
export function loadServerConfig(rawEnv: NodeJS.ProcessEnv = process.env): ServerConfig {
  const normalizedInput: Record<string, string | undefined> = {
    NODE_ENV: emptyToUndefined(rawEnv['NODE_ENV']),
    AILORA_PORT: emptyToUndefined(rawEnv['AILORA_PORT']),
    AILORA_HOST: emptyToUndefined(rawEnv['AILORA_HOST']),
    AILORA_DATA_DIR: emptyToUndefined(rawEnv['AILORA_DATA_DIR']),
    AILORA_MASTER_KEY: emptyToUndefined(rawEnv['AILORA_MASTER_KEY']),
    AILORA_SEAL_KEY_PATH: emptyToUndefined(rawEnv['AILORA_SEAL_KEY_PATH']),
    AILORA_BROKER_SECRET: emptyToUndefined(rawEnv['AILORA_BROKER_SECRET']),
    AILORA_LOG_LEVEL: emptyToUndefined(rawEnv['AILORA_LOG_LEVEL']),
    AILORA_MAX_CONCURRENT_RUNS: emptyToUndefined(rawEnv['AILORA_MAX_CONCURRENT_RUNS']),
    AILORA_DOMAIN: emptyToUndefined(rawEnv['AILORA_DOMAIN']),
    AILORA_SANDBOX_BROKER_URL: emptyToUndefined(rawEnv['AILORA_SANDBOX_BROKER_URL']),
    AILORA_SANDBOX_IMAGE: emptyToUndefined(rawEnv['AILORA_SANDBOX_IMAGE']),
    LITESTREAM_METRICS_URL: emptyToUndefined(rawEnv['LITESTREAM_METRICS_URL']),
    AILORA_BROWSER_CDP_URL: emptyToUndefined(rawEnv['AILORA_BROWSER_CDP_URL']),
    AILORA_BROWSER_CDP_TOKEN: emptyToUndefined(rawEnv['AILORA_BROWSER_CDP_TOKEN']),
    AILORA_BROWSER_ENABLED: emptyToUndefined(rawEnv['AILORA_BROWSER_ENABLED']),
    AILORA_BROWSER_BROKER_MANAGED: emptyToUndefined(rawEnv['AILORA_BROWSER_BROKER_MANAGED']),
    AILORA_BUNDLE_ORIGIN: emptyToUndefined(rawEnv['AILORA_BUNDLE_ORIGIN']),
    AILORA_BUNDLE_PREVIEW_MODE: emptyToUndefined(rawEnv['AILORA_BUNDLE_PREVIEW_MODE']),
    AILORA_BUNDLE_PREVIEW_SECRET: emptyToUndefined(rawEnv['AILORA_BUNDLE_PREVIEW_SECRET']),
    AILORA_PUBLIC_ORIGIN: emptyToUndefined(rawEnv['AILORA_PUBLIC_ORIGIN']),
    AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: emptyToUndefined(
      rawEnv['AILORA_ALLOW_PRIVATE_EGRESS_HOSTS'],
    ),
    AILORA_PUBLIC_DIR: emptyToUndefined(rawEnv['AILORA_PUBLIC_DIR']),
    AILORA_RUNNER_ENABLED: emptyToUndefined(rawEnv['AILORA_RUNNER_ENABLED']),
    AILORA_A2A_ALLOWED_ENDPOINTS: emptyToUndefined(rawEnv['AILORA_A2A_ALLOWED_ENDPOINTS']),
  };

  const parsed = EnvSchema.safeParse(normalizedInput);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid server environment configuration', {
      details: { issues: parsed.error.issues },
    });
  }

  const data = parsed.data;
  if (data.NODE_ENV === 'production') {
    if (!data.AILORA_MASTER_KEY || data.AILORA_MASTER_KEY.length < 32) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Production mode requires AILORA_MASTER_KEY with at least 32 characters',
      );
    }
    if (!data.AILORA_BROKER_SECRET || data.AILORA_BROKER_SECRET.length < 32) {
      throw new AiloraError(
        'ERR_AUTH_UNAUTHENTICATED',
        'Production mode requires AILORA_BROKER_SECRET with at least 32 characters',
      );
    }
  }

  const allowPrivateEgressHosts = (data.AILORA_ALLOW_PRIVATE_EGRESS_HOSTS ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  const a2aAllowedEndpoints: string[] = [];
  for (const rawEndpoint of (data.AILORA_A2A_ALLOWED_ENDPOINTS ?? '').split(',')) {
    const trimmed = rawEndpoint.trim();
    if (!trimmed) continue;
    const normalized = normalizeA2aEndpoint(trimmed);
    if (!normalized) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'AILORA_A2A_ALLOWED_ENDPOINTS entries must be explicit https URLs without credentials/query',
      );
    }
    if (!a2aAllowedEndpoints.includes(normalized)) a2aAllowedEndpoints.push(normalized);
  }

  let bundleOrigin: ParsedBundleOrigin | undefined;
  if (data.AILORA_BUNDLE_ORIGIN) {
    bundleOrigin = validateBundleBaseOriginForMain(data.AILORA_BUNDLE_ORIGIN, data.AILORA_DOMAIN);
    if (data.NODE_ENV === 'production' && bundleOrigin.protocol !== 'https:') {
      throw new AiloraError('ERR_VALIDATION', 'Production AILORA_BUNDLE_ORIGIN must use https');
    }
  } else if (
    data.NODE_ENV === 'production' &&
    data.AILORA_DOMAIN !== 'localhost' &&
    !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(data.AILORA_DOMAIN) &&
    data.AILORA_DOMAIN.includes('.')
  ) {
    try {
      bundleOrigin = validateBundleBaseOriginForMain(
        `https://bundle.${data.AILORA_DOMAIN}`,
        data.AILORA_DOMAIN,
      );
    } catch {
      bundleOrigin = undefined;
    }
  } else if (data.NODE_ENV !== 'production') {
    bundleOrigin = parseBundleBaseOrigin(`http://bundle.localhost:${data.AILORA_PORT}`);
  }

  if (
    data.AILORA_BUNDLE_PREVIEW_SECRET !== undefined &&
    data.NODE_ENV === 'production' &&
    data.AILORA_BUNDLE_PREVIEW_SECRET.length < 32
  ) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Production AILORA_BUNDLE_PREVIEW_SECRET must be at least 32 characters',
    );
  }

  const defaultHost =
    data.AILORA_DOMAIN === 'localhost' && data.NODE_ENV !== 'production'
      ? `localhost:${data.AILORA_PORT}`
      : data.AILORA_DOMAIN;
  const defaultScheme = data.NODE_ENV === 'production' ? 'https' : 'http';
  const publicOrigin = data.AILORA_PUBLIC_ORIGIN
    ? parseHttpOrigin(data.AILORA_PUBLIC_ORIGIN, 'AILORA_PUBLIC_ORIGIN')
    : new URL(`${defaultScheme}://${defaultHost}`).origin;
  if (
    data.AILORA_RUNNER_ENABLED === true &&
    data.NODE_ENV === 'production' &&
    !publicOrigin.startsWith('https://')
  ) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_RUNNER_ENABLED requires an https public origin in production (wss only)',
    );
  }
  if (
    bundleOrigin &&
    isBundleHostNamespace(new URL(publicOrigin).hostname.toLowerCase(), bundleOrigin.hostname)
  ) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Public main origin host must differ from and not be under AILORA_BUNDLE_ORIGIN host',
    );
  }

  return {
    nodeEnv: data.NODE_ENV,
    port: data.AILORA_PORT,
    host: data.AILORA_HOST,
    dataDir: resolve(data.AILORA_DATA_DIR),
    masterKey: data.AILORA_MASTER_KEY,
    sealKeyPath: data.AILORA_SEAL_KEY_PATH,
    brokerSecret: data.AILORA_BROKER_SECRET,
    logLevel: data.AILORA_LOG_LEVEL,
    maxConcurrentRuns: data.AILORA_MAX_CONCURRENT_RUNS,
    domain: data.AILORA_DOMAIN,
    sandboxBrokerUrl: data.AILORA_SANDBOX_BROKER_URL,
    sandboxImage: data.AILORA_SANDBOX_IMAGE ?? DEFAULT_SANDBOX_IMAGE,
    litestreamMetricsUrl: data.LITESTREAM_METRICS_URL,
    browserCdpUrl: data.AILORA_BROWSER_CDP_URL,
    browserCdpToken: data.AILORA_BROWSER_CDP_TOKEN,
    browserEnabled: data.AILORA_BROWSER_ENABLED ?? true,
    browserBrokerManaged: data.AILORA_BROWSER_BROKER_MANAGED ?? true,
    bundleOrigin,
    bundlePreviewMode: data.AILORA_BUNDLE_PREVIEW_MODE,
    bundlePreviewSecret: data.AILORA_BUNDLE_PREVIEW_SECRET,
    publicOrigin,
    allowPrivateEgressHosts,
    publicDir: data.AILORA_PUBLIC_DIR ? resolve(data.AILORA_PUBLIC_DIR) : undefined,
    runnerEnabled: data.AILORA_RUNNER_ENABLED ?? false,
    a2aAllowedEndpoints,
  };
}

function parseHttpOrigin(raw: string, name: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AiloraError('ERR_VALIDATION', `${name} must be a valid http(s) origin`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', `${name} must use http or https`);
  }
  if (url.username || url.password) {
    throw new AiloraError('ERR_VALIDATION', `${name} must not include credentials`);
  }
  return url.origin;
}
