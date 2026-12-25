import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';

function emptyToUndefined(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const BrokerEnvSchema = z.object({
  BROKER_PORT: z.coerce.number().int().min(1).max(65535).default(9000),
  BROKER_HOST: z.string().min(1).default('0.0.0.0'),
  AILORA_BROKER_SECRET: z.string().min(16),
  SANDBOX_IMAGE: z.string().min(1).default(DEFAULT_SANDBOX_IMAGE),
  AILORA_BROKER_IMAGE: z.string().min(1).default('ghcr.io/ebonyhtx/ailora-sandbox-broker:latest'),
  AILORA_DATA_HOST_DIR: z.string().min(1).default('/var/lib/ailora'),
  AILORA_DATA_CONTAINER_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_ALLOW_BUILD_NETWORK: z.enum(['true', 'false']).default('true'),
  AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST: z.preprocess(
    emptyToUndefined,
    z.string().min(1).optional(),
  ),
  AILORA_SANDBOX_BUILD_EGRESS_PORTS: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_CACHE_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: z.enum(['true', 'false']).default('false'),
  AILORA_SANDBOX_PACKAGE_CACHE_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default('/var/lib/ailora/cache/packages'),
  ),
  AILORA_SANDBOX_PACKAGE_REGISTRY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_EGRESS_MODE: z.enum(['unix', 'tcp']).default('tcp'),
  AILORA_EGRESS_CONTROL_SOCKET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_EGRESS_CONTROL_VOLUME: z.string().min(1).default('ailora_egress_control'),
  AILORA_SANDBOX_EGRESS_NETWORK: z.string().min(1).default('ailora-egress-net'),
  AILORA_SANDBOX_EGRESS_OUTBOUND_NETWORK: z.string().min(1).default('bridge'),
  AILORA_SANDBOX_EGRESS_DNS_SERVERS: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_EVIDENCE_QUOTA_MB: z.coerce.number().int().min(1).max(512).default(64),
  AILORA_BROWSER_ENABLED: z.enum(['true', 'false']).default('true'),
  AILORA_BROWSER_CDP_TOKEN: z.preprocess(emptyToUndefined, z.string().min(32).max(256).optional()),
  AILORA_BROWSER_MAX_SESSIONS: z.coerce.number().int().min(1).max(2).default(1),
  AILORA_BROWSER_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
});
