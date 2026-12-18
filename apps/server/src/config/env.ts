import { resolve } from 'node:path';
import { z } from 'zod';
import { AiloraError, DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';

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
  AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: z.string().optional(),
  AILORA_PUBLIC_DIR: z.string().optional(),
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
  readonly allowPrivateEgressHosts: readonly string[];
  readonly publicDir: string | undefined;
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
    AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: emptyToUndefined(
      rawEnv['AILORA_ALLOW_PRIVATE_EGRESS_HOSTS'],
    ),
    AILORA_PUBLIC_DIR: emptyToUndefined(rawEnv['AILORA_PUBLIC_DIR']),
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
    allowPrivateEgressHosts,
    publicDir: data.AILORA_PUBLIC_DIR ? resolve(data.AILORA_PUBLIC_DIR) : undefined,
  };
}
