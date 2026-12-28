import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  AiloraError,
  BundlePreviewModeSchema,
  DEFAULT_SANDBOX_IMAGE,
  normalizeA2aEndpoint,
  parseIpv4Int,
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

const BrowserDisplayModeSchema = z.enum(['auto', 'xvfb', 'headless']);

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
  AILORA_SANDBOX_ENABLED: BooleanEnvSchema,
  AILORA_SANDBOX_BROKER_URL: z.string().url().optional(),
  AILORA_SANDBOX_IMAGE: z.string().min(1).max(200).optional(),
  AILORA_LOCAL_EXEC_ENABLED: BooleanEnvSchema,
  LITESTREAM_METRICS_URL: z.string().url().optional(),
  AILORA_BROWSER_CDP_URL: z.string().url().optional(),
  AILORA_BROWSER_CDP_TOKEN: z.string().min(32).max(256).optional(),
  AILORA_BROWSER_ENABLED: BooleanEnvSchema,
  AILORA_BROWSER_BROKER_MANAGED: BooleanEnvSchema,
  AILORA_BROWSER_EXECUTABLE: z.string().min(1).max(1024).optional(),
  AILORA_BROWSER_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(3_600_000)
    .default(300_000),
  AILORA_BROWSER_NO_SANDBOX: BooleanEnvSchema,
  AILORA_BROWSER_DISPLAY_MODE: BrowserDisplayModeSchema.default('auto'),
  AILORA_BROWSER_PROXY_URL: z
    .string()
    .max(2048)
    .transform((raw, ctx) => {
      const normalized = normalizeHttpProxyUrl(raw);
      if (!normalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'AILORA_BROWSER_PROXY_URL must be a valid http:// proxy URL',
        });
        return z.NEVER;
      }
      return normalized;
    })
    .optional(),
  AILORA_BROWSER_TIMEZONE: z
    .string()
    .max(128)
    .transform((raw, ctx) => {
      const normalized = normalizeBrowserTimezone(raw);
      if (!normalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'AILORA_BROWSER_TIMEZONE must be a valid canonical IANA timezone ID',
        });
        return z.NEVER;
      }
      return normalized;
    })
    .optional(),
  AILORA_BROWSER_LOCALE: z
    .string()
    .max(64)
    .transform((raw, ctx) => {
      const normalized = normalizeBrowserLocale(raw);
      if (!normalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'AILORA_BROWSER_LOCALE must be a valid canonical BCP-47 locale tag',
        });
        return z.NEVER;
      }
      return normalized;
    })
    .optional(),
  AILORA_BUNDLE_ORIGIN: z.string().optional(),
  AILORA_BUNDLE_PREVIEW_MODE: BundlePreviewModeSchema.default('auto'),
  AILORA_BUNDLE_PREVIEW_SECRET: z.string().optional(),
  AILORA_PUBLIC_ORIGIN: z.string().url().optional(),
  AILORA_ALLOWED_ORIGINS: z.string().optional(),
  AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: z.string().optional(),
  AILORA_PUBLIC_DIR: z.string().optional(),
  AILORA_RUNNER_ENABLED: BooleanEnvSchema,
  AILORA_A2A_ALLOWED_ENDPOINTS: z.string().optional(),
  AILORA_VOICE_PYTHON_BIN: z.string().min(1).max(1024).optional(),
  AILORA_VOICE_SIDECAR_CMD: z.string().min(1).max(1024).optional(),
  AILORA_VOICE_SIDECAR_ARGS: z.string().max(4096).optional(),
  AILORA_VOICE_MAX_SESSIONS: z.coerce.number().int().min(1).max(8).default(2),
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
  /** True when both bind host and domain target loopback-only local use (ADR-0092). */
  readonly isLocalLoopback: boolean;
  /** True when Docker sandbox-broker isolation is active (`AILORA_SANDBOX_ENABLED` / broker URL). */
  readonly sandboxEnabled: boolean;
  /** True when zero-Docker local workspace executor is enabled (default true when Docker broker is absent; ADR-0096). */
  readonly localExecEnabled: boolean;
  readonly sandboxBrokerUrl: string | undefined;
  readonly sandboxImage: string;
  /** Optional Litestream Prometheus/JSON status endpoint for `litestream_lag_sec` (ADR-0068). */
  readonly litestreamMetricsUrl: string | undefined;
  readonly browserCdpUrl: string | undefined;
  /** Shared control token for the browser sidecar CDP bridge (compose-generated secret). */
  readonly browserCdpToken: string | undefined;
  /** ADR-0069/0092: managed browser is enabled by default; false yields honest unavailable. */
  readonly browserEnabled: boolean;
  /** Whether the browser sidecar is broker-managed (compose) or an external local CDP sidecar. */
  readonly browserBrokerManaged: boolean;
  /** Optional explicit Chromium/Chrome/Edge binary path for local on-demand browser (ADR-0092). */
  readonly browserExecutablePath: string | undefined;
  /** Idle timeout before reclaiming an on-demand local Chromium instance (ms; default 5 min). */
  readonly browserIdleTimeoutMs: number;
  /** Opt-in flag to disable Chromium's OS sandbox only in restricted container environments. */
  readonly browserNoSandbox: boolean;
  /** Cloud browser display mode on Linux (`auto` uses on-demand Xvfb headed Chrome when installed; ADR-0105). */
  readonly browserDisplayMode: 'auto' | 'xvfb' | 'headless';
  /** Optional browser-only upstream HTTP proxy URL (`AILORA_BROWSER_PROXY_URL`), chained strictly after SSRF checks. */
  readonly browserProxyUrl: string | undefined;
  /** Optional browser-only canonical IANA timezone override (`AILORA_BROWSER_TIMEZONE`, ADR-0107). */
  readonly browserTimezone: string | undefined;
  /** Optional browser-only canonical BCP-47 locale override (`AILORA_BROWSER_LOCALE`, ADR-0107). */
  readonly browserLocale: string | undefined;
  /** Parsed per-bundle base origin (`AILORA_BUNDLE_ORIGIN` or local `*.bundle.localhost`). */
  readonly bundleOrigin: ParsedBundleOrigin | undefined;
  readonly bundlePreviewMode: 'per_bundle' | 'opaque_fallback' | 'auto';
  /** Optional HMAC secret for opaque fallback tokens; derived from master key/random when absent. */
  readonly bundlePreviewSecret: string | undefined;
  /** Origin of the main web app (used for bundle CSP `frame-ancestors` and remote pairing). */
  readonly publicOrigin: string;
  /** Explicit extra trusted browser origins (`AILORA_ALLOWED_ORIGINS`) for reverse-proxy/tunnel setups (ADR-0096). */
  readonly allowedOrigins: readonly string[];
  readonly allowPrivateEgressHosts: readonly string[];
  readonly publicDir: string | undefined;
  /** ADR-0071/ADR-0099: outbound runner support (auto-enabled on safe transports unless explicitly set). */
  readonly runnerEnabled: boolean;
  /** ADR-0071: explicit HTTPS-only allowlist for A2A endpoints (empty = A2A disabled). */
  readonly a2aAllowedEndpoints: readonly string[];
  /** ADR-0095: optional Python 3 binary path for the local sherpa-onnx voice sidecar. */
  readonly voicePythonBin: string | undefined;
  /** ADR-0095: optional custom sidecar executable (e.g. Node sherpa-onnx-node or test harness). */
  readonly voiceSidecarCmd: string | undefined;
  /** ADR-0095: optional JSON string array of arguments for `AILORA_VOICE_SIDECAR_CMD`. */
  readonly voiceSidecarArgs: readonly string[] | undefined;
  /** ADR-0095: maximum concurrent local voice dictation sessions (default 2). */
  readonly voiceMaxSessions: number;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Strict DNS hostname or IP literal check (ADR-0092). Rejects WHATWG-permissible URL sub-delims
 * (`&`, `;`, `!`, `(`, `)`, whitespace, percent-escapes) so `AILORA_DOMAIN` and
 * `AILORA_PUBLIC_ORIGIN` can never inject shell metacharacters or CSP `frame-ancestors` tokens.
 */
const STRICT_DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function isValidOriginHost(rawHost: string): boolean {
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (trimmed.startsWith('[') || trimmed.endsWith(']')) {
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return false;
    const inner = trimmed.slice(1, -1);
    return inner.includes(':') && /^[0-9a-f:]+$/i.test(inner) && isIP(inner) === 6;
  }
  if (trimmed.includes(':')) {
    return /^[0-9a-f:]+$/i.test(trimmed) && isIP(trimmed) === 6;
  }
  const normalized = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (!normalized) return false;
  if (parseIpv4Int(normalized) !== null) return true;
  return STRICT_DNS_HOSTNAME_RE.test(normalized);
}

/**
 * Strictly validates and normalizes an `http://` proxy URL (for `AILORA_BROWSER_PROXY_URL` /
 * `HTTPS_PROXY` / `HTTP_PROXY`). Rejects embedded whitespace or control bytes (`\r`, `\n`, `\t`,
 * C0/DEL), triple-slash/shorthand IPv4 coercion, non-strict hostnames, port `0` or out-of-range
 * ports, non-root paths, queries, fragments, and control characters in credentials.
 */
export function normalizeHttpProxyUrl(raw: string): string | undefined {
  // Reject C0/DEL control bytes (including \r, \n, \t, \v, \f) BEFORE trimming so raw control
  // characters at the boundaries cannot slip past validation on direct calls.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(raw)) return undefined;
  const trimmed = raw.replace(/^ +| +$/g, '');
  if (!trimmed || trimmed.length > 2048) return undefined;
  if (/\s/u.test(trimmed)) return undefined;
  if (!/^http:\/\//i.test(trimmed) || /^http:\/\/\//i.test(trimmed)) return undefined;

  const afterScheme = trimmed.slice('http://'.length);
  if (afterScheme.includes('?') || afterScheme.includes('#')) return undefined;
  const slashIdx = afterScheme.indexOf('/');
  const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  const rawPath = slashIdx === -1 ? '' : afterScheme.slice(slashIdx);
  if (rawPath !== '' && rawPath !== '/') return undefined;

  const atIdx = authority.lastIndexOf('@');
  const hostPort = atIdx === -1 ? authority : authority.slice(atIdx + 1);
  if (!hostPort) return undefined;

  let rawHost = '';
  let rawPort = '';
  let hasPort = false;
  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    if (closeBracket === -1) return undefined;
    rawHost = hostPort.slice(0, closeBracket + 1);
    const rest = hostPort.slice(closeBracket + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return undefined;
      hasPort = true;
      rawPort = rest.slice(1);
    }
  } else {
    const colonIdx = hostPort.indexOf(':');
    if (colonIdx !== -1) {
      if (hostPort.indexOf(':', colonIdx + 1) !== -1) return undefined;
      rawHost = hostPort.slice(0, colonIdx);
      hasPort = true;
      rawPort = hostPort.slice(colonIdx + 1);
    } else {
      rawHost = hostPort;
    }
  }
  if (!rawHost || !isValidOriginHost(rawHost)) return undefined;
  if (hasPort) {
    if (!/^[1-9]\d{0,4}$/.test(rawPort)) return undefined;
    const portNum = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:') return undefined;
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return undefined;
  }
  if (!isValidOriginHost(parsed.hostname)) return undefined;
  // Structural invariant: if WHATWG URL parsing coerced the host into an IPv4 address,
  // rawHost must already equal that exact canonical dotted-quad IPv4 (blocks hex-dotted,
  // mixed-radix, octal, integer, shorthand, and trailing-dot IPv4 coercions).
  if (
    isIP(parsed.hostname) === 4 &&
    (parseIpv4Int(rawHost) === null || rawHost !== parsed.hostname)
  ) {
    return undefined;
  }
  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return undefined;
  }
  try {
    const decodedUser = decodeURIComponent(parsed.username);
    const decodedPass = decodeURIComponent(parsed.password);
    // eslint-disable-next-line no-control-regex
    const ctrlRe = /[\r\n\u0000-\u001f\u007f]/u;
    if (ctrlRe.test(decodedUser) || ctrlRe.test(decodedPass)) return undefined;
  } catch {
    return undefined;
  }
  return parsed.toString();
}

/**
 * Validates a canonical IANA timezone ID accepted by Chromium CDP
 * `Emulation.setTimezoneOverride` (ADR-0107). Rejects control bytes, `'local'`,
 * fixed offsets (`+08:00`, `Z`), and non-IANA strings.
 */
export function normalizeBrowserTimezone(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  if (trimmed.toLowerCase() === 'local') return undefined;
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(trimmed) || /^Z$/i.test(trimmed)) {
    return undefined;
  }
  try {
    const canonical = new Intl.DateTimeFormat('en-US', {
      timeZone: trimmed,
    }).resolvedOptions().timeZone;
    if (
      !canonical ||
      !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(canonical) ||
      /^Z$/i.test(canonical)
    ) {
      return undefined;
    }
    return canonical;
  } catch {
    return undefined;
  }
}

/**
 * Validates a canonical BCP-47 locale tag for Chromium `Accept-Language` / `navigator.language`
 * (ADR-0107). Rejects control bytes, extension/private-use singleton subtags (`-u-`, `-t-`, `-x-`),
 * and malformed tags.
 */
export function normalizeBrowserLocale(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  const normalized = trimmed.replace(/_/g, '-');
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(normalized)) return undefined;
  if (/(?:^|-)[A-Za-z0-9](?:-|$)/.test(normalized)) return undefined;
  try {
    const canonical = Intl.getCanonicalLocales(normalized)[0];
    if (
      !canonical ||
      !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(canonical) ||
      /(?:^|-)[A-Za-z0-9](?:-|$)/.test(canonical)
    ) {
      return undefined;
    }
    return canonical;
  } catch {
    return undefined;
  }
}

/** True for loopback-only hostnames/addresses (`127.0.0.0/8`, `::1`, `localhost`). */
export function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  const v4 = parseIpv4Int(host);
  return v4 !== null && v4 >= 0x7f000000 && v4 <= 0x7fffffff;
}

/**
 * True when both the HTTP bind interface (`AILORA_HOST`) and configured domain (`AILORA_DOMAIN`)
 * are strictly loopback-only. Non-loopback deployments (for example Docker Compose binding
 * `0.0.0.0` or a public domain) retain all strict cloud production secret & HTTPS gates.
 */
export function isLocalLoopbackDeployment(host: string, domain: string): boolean {
  return isLoopbackHost(host) && isLoopbackHost(domain);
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
    AILORA_SANDBOX_ENABLED: emptyToUndefined(rawEnv['AILORA_SANDBOX_ENABLED']),
    AILORA_SANDBOX_BROKER_URL: emptyToUndefined(rawEnv['AILORA_SANDBOX_BROKER_URL']),
    AILORA_SANDBOX_IMAGE: emptyToUndefined(rawEnv['AILORA_SANDBOX_IMAGE']),
    AILORA_LOCAL_EXEC_ENABLED: emptyToUndefined(rawEnv['AILORA_LOCAL_EXEC_ENABLED']),
    LITESTREAM_METRICS_URL: emptyToUndefined(rawEnv['LITESTREAM_METRICS_URL']),
    AILORA_BROWSER_CDP_URL: emptyToUndefined(rawEnv['AILORA_BROWSER_CDP_URL']),
    AILORA_BROWSER_CDP_TOKEN: emptyToUndefined(rawEnv['AILORA_BROWSER_CDP_TOKEN']),
    AILORA_BROWSER_ENABLED: emptyToUndefined(rawEnv['AILORA_BROWSER_ENABLED']),
    AILORA_BROWSER_BROKER_MANAGED: emptyToUndefined(rawEnv['AILORA_BROWSER_BROKER_MANAGED']),
    AILORA_BROWSER_EXECUTABLE: emptyToUndefined(rawEnv['AILORA_BROWSER_EXECUTABLE']),
    AILORA_BROWSER_IDLE_TIMEOUT_MS: emptyToUndefined(rawEnv['AILORA_BROWSER_IDLE_TIMEOUT_MS']),
    AILORA_BROWSER_NO_SANDBOX: emptyToUndefined(rawEnv['AILORA_BROWSER_NO_SANDBOX']),
    AILORA_BROWSER_DISPLAY_MODE: emptyToUndefined(rawEnv['AILORA_BROWSER_DISPLAY_MODE']),
    AILORA_BROWSER_PROXY_URL: emptyToUndefined(rawEnv['AILORA_BROWSER_PROXY_URL']),
    AILORA_BROWSER_TIMEZONE: emptyToUndefined(rawEnv['AILORA_BROWSER_TIMEZONE']),
    AILORA_BROWSER_LOCALE: emptyToUndefined(rawEnv['AILORA_BROWSER_LOCALE']),
    AILORA_BUNDLE_ORIGIN: emptyToUndefined(rawEnv['AILORA_BUNDLE_ORIGIN']),
    AILORA_BUNDLE_PREVIEW_MODE: emptyToUndefined(rawEnv['AILORA_BUNDLE_PREVIEW_MODE']),
    AILORA_BUNDLE_PREVIEW_SECRET: emptyToUndefined(rawEnv['AILORA_BUNDLE_PREVIEW_SECRET']),
    AILORA_PUBLIC_ORIGIN: emptyToUndefined(rawEnv['AILORA_PUBLIC_ORIGIN']),
    AILORA_ALLOWED_ORIGINS: emptyToUndefined(rawEnv['AILORA_ALLOWED_ORIGINS']),
    AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: emptyToUndefined(
      rawEnv['AILORA_ALLOW_PRIVATE_EGRESS_HOSTS'],
    ),
    AILORA_PUBLIC_DIR: emptyToUndefined(rawEnv['AILORA_PUBLIC_DIR']),
    AILORA_RUNNER_ENABLED: emptyToUndefined(rawEnv['AILORA_RUNNER_ENABLED']),
    AILORA_A2A_ALLOWED_ENDPOINTS: emptyToUndefined(rawEnv['AILORA_A2A_ALLOWED_ENDPOINTS']),
    AILORA_VOICE_PYTHON_BIN: emptyToUndefined(rawEnv['AILORA_VOICE_PYTHON_BIN']),
    AILORA_VOICE_SIDECAR_CMD: emptyToUndefined(rawEnv['AILORA_VOICE_SIDECAR_CMD']),
    AILORA_VOICE_SIDECAR_ARGS: emptyToUndefined(rawEnv['AILORA_VOICE_SIDECAR_ARGS']),
    AILORA_VOICE_MAX_SESSIONS: emptyToUndefined(rawEnv['AILORA_VOICE_MAX_SESSIONS']),
  };

  const parsed = EnvSchema.safeParse(normalizedInput);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid server environment configuration', {
      details: { issues: parsed.error.issues },
    });
  }

  const data = parsed.data;
  if (!isValidOriginHost(data.AILORA_DOMAIN)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_DOMAIN must be a valid DNS hostname or IP address without special characters',
    );
  }
  const explicitPublicOrigin = data.AILORA_PUBLIC_ORIGIN
    ? parseHttpOrigin(data.AILORA_PUBLIC_ORIGIN, 'AILORA_PUBLIC_ORIGIN')
    : undefined;
  const explicitPublicOriginIsLoopback =
    explicitPublicOrigin === undefined || isLoopbackHost(new URL(explicitPublicOrigin).hostname);
  const isLocalLoopback =
    isLocalLoopbackDeployment(data.AILORA_HOST, data.AILORA_DOMAIN) &&
    explicitPublicOriginIsLoopback;

  if (data.AILORA_SANDBOX_ENABLED === true && !data.AILORA_SANDBOX_BROKER_URL) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_SANDBOX_ENABLED=true requires AILORA_SANDBOX_BROKER_URL',
    );
  }
  const sandboxEnabled = data.AILORA_SANDBOX_ENABLED ?? Boolean(data.AILORA_SANDBOX_BROKER_URL);
  const localExecEnabled =
    data.AILORA_LOCAL_EXEC_ENABLED ?? (!sandboxEnabled && data.NODE_ENV !== 'test');

  if (data.NODE_ENV === 'production') {
    // Non-loopback production always requires an explicit 32+ char master key; loopback local
    // production allows external per-user seal.key custody (ADR-0049/0092) while still rejecting
    // weak explicit keys.
    if (data.AILORA_MASTER_KEY !== undefined) {
      if (data.AILORA_MASTER_KEY.length < 32) {
        throw new AiloraError(
          'ERR_VAULT_LOCKED',
          'Production mode requires AILORA_MASTER_KEY with at least 32 characters',
        );
      }
    } else if (!isLocalLoopback) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Production mode requires AILORA_MASTER_KEY with at least 32 characters',
      );
    }

    // Require AILORA_BROKER_SECRET in production only when a sandbox-broker URL is active
    // (zero-Docker deployments omit the broker), while rejecting weak explicit secrets.
    const needsBrokerSecret = sandboxEnabled && Boolean(data.AILORA_SANDBOX_BROKER_URL);
    if (data.AILORA_BROKER_SECRET !== undefined) {
      if (data.AILORA_BROKER_SECRET.length < 32) {
        throw new AiloraError(
          'ERR_AUTH_UNAUTHENTICATED',
          'Production mode requires AILORA_BROKER_SECRET with at least 32 characters',
        );
      }
    } else if (needsBrokerSecret) {
      throw new AiloraError(
        'ERR_AUTH_UNAUTHENTICATED',
        'Production mode requires AILORA_BROKER_SECRET with at least 32 characters when AILORA_SANDBOX_BROKER_URL is set',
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

  const allowedOrigins: string[] = [];
  for (const rawOrigin of (data.AILORA_ALLOWED_ORIGINS ?? '').split(',')) {
    const trimmed = rawOrigin.trim();
    if (!trimmed) continue;
    const normalized = parseHttpOrigin(trimmed, 'AILORA_ALLOWED_ORIGINS');
    if (!allowedOrigins.includes(normalized)) allowedOrigins.push(normalized);
  }

  const domainLower = data.AILORA_DOMAIN.toLowerCase();
  const domainIsIpLiteral =
    isIP(domainLower.replace(/^\[|\]$/g, '')) !== 0 || parseIpv4Int(domainLower) !== null;
  const domainForbidsWildcardSubdomain =
    domainIsIpLiteral ||
    domainLower.endsWith('.ts.net') ||
    domainLower.endsWith('.trycloudflare.com');

  let bundleOrigin: ParsedBundleOrigin | undefined;
  if (data.AILORA_BUNDLE_ORIGIN) {
    bundleOrigin = validateBundleBaseOriginForMain(data.AILORA_BUNDLE_ORIGIN, data.AILORA_DOMAIN);
    const bundleIsLoopback =
      isLoopbackHost(bundleOrigin.hostname) || bundleOrigin.hostname.endsWith('.localhost');
    if (
      data.NODE_ENV === 'production' &&
      bundleOrigin.protocol !== 'https:' &&
      !(isLocalLoopback && bundleIsLoopback)
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Production AILORA_BUNDLE_ORIGIN must use https');
    }
  } else if (
    data.NODE_ENV === 'production' &&
    !isLocalLoopback &&
    data.AILORA_DOMAIN !== 'localhost' &&
    !domainForbidsWildcardSubdomain &&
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
  } else if (data.NODE_ENV !== 'production' || isLocalLoopback) {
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

  const useHttpDefaultOrigin =
    data.NODE_ENV !== 'production' || isLocalLoopback || domainIsIpLiteral;
  const formattedDomain =
    data.AILORA_DOMAIN.includes(':') && !data.AILORA_DOMAIN.startsWith('[')
      ? `[${data.AILORA_DOMAIN}]`
      : data.AILORA_DOMAIN;
  const defaultHost = useHttpDefaultOrigin
    ? `${formattedDomain}:${data.AILORA_PORT}`
    : formattedDomain;
  const defaultScheme = useHttpDefaultOrigin ? 'http' : 'https';
  const publicOrigin = explicitPublicOrigin ?? new URL(`${defaultScheme}://${defaultHost}`).origin;
  const publicOriginIsLoopback = isLoopbackHost(new URL(publicOrigin).hostname);
  const runnerTransportSafe =
    publicOrigin.startsWith('https://') ||
    data.NODE_ENV !== 'production' ||
    (isLocalLoopback && publicOriginIsLoopback);
  if (data.AILORA_RUNNER_ENABLED === true && !runnerTransportSafe) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_RUNNER_ENABLED requires an https public origin in production (wss only)',
    );
  }
  const runnerEnabled = data.AILORA_RUNNER_ENABLED ?? runnerTransportSafe;
  if (
    bundleOrigin &&
    isBundleHostNamespace(new URL(publicOrigin).hostname.toLowerCase(), bundleOrigin.hostname)
  ) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Public main origin host must differ from and not be under AILORA_BUNDLE_ORIGIN host',
    );
  }

  let voiceSidecarArgs: readonly string[] | undefined;
  const rawVoiceArgs = emptyToUndefined(data.AILORA_VOICE_SIDECAR_ARGS);
  if (rawVoiceArgs) {
    try {
      const parsed = JSON.parse(rawVoiceArgs) as unknown;
      if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== 'string')) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'AILORA_VOICE_SIDECAR_ARGS must be a JSON array of strings',
        );
      }
      voiceSidecarArgs = parsed;
    } catch (err) {
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_VALIDATION',
        'AILORA_VOICE_SIDECAR_ARGS must be a valid JSON array of strings',
      );
    }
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
    isLocalLoopback,
    sandboxEnabled,
    localExecEnabled,
    sandboxBrokerUrl: data.AILORA_SANDBOX_BROKER_URL,
    sandboxImage: data.AILORA_SANDBOX_IMAGE ?? DEFAULT_SANDBOX_IMAGE,
    litestreamMetricsUrl: data.LITESTREAM_METRICS_URL,
    browserCdpUrl: data.AILORA_BROWSER_CDP_URL,
    browserCdpToken: data.AILORA_BROWSER_CDP_TOKEN,
    browserEnabled: data.AILORA_BROWSER_ENABLED ?? true,
    browserBrokerManaged: data.AILORA_BROWSER_BROKER_MANAGED ?? true,
    browserExecutablePath: data.AILORA_BROWSER_EXECUTABLE,
    browserIdleTimeoutMs: data.AILORA_BROWSER_IDLE_TIMEOUT_MS,
    browserNoSandbox: data.AILORA_BROWSER_NO_SANDBOX ?? false,
    browserDisplayMode: data.AILORA_BROWSER_DISPLAY_MODE,
    browserProxyUrl: data.AILORA_BROWSER_PROXY_URL,
    browserTimezone: data.AILORA_BROWSER_TIMEZONE,
    browserLocale: data.AILORA_BROWSER_LOCALE,
    bundleOrigin,
    bundlePreviewMode: data.AILORA_BUNDLE_PREVIEW_MODE,
    bundlePreviewSecret: data.AILORA_BUNDLE_PREVIEW_SECRET,
    publicOrigin,
    allowedOrigins,
    allowPrivateEgressHosts,
    publicDir: data.AILORA_PUBLIC_DIR ? resolve(data.AILORA_PUBLIC_DIR) : undefined,
    runnerEnabled,
    a2aAllowedEndpoints,
    voicePythonBin: emptyToUndefined(data.AILORA_VOICE_PYTHON_BIN),
    voiceSidecarCmd: emptyToUndefined(data.AILORA_VOICE_SIDECAR_CMD),
    voiceSidecarArgs,
    voiceMaxSessions: data.AILORA_VOICE_MAX_SESSIONS,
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
  if (!isValidOriginHost(url.hostname)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `${name} hostname must be a valid DNS hostname or IP address`,
    );
  }
  return url.origin;
}
