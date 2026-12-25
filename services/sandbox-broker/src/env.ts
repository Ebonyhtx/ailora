import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import {
  isValidPackageRegistryUrl,
  parseBuildEgressAllowlist,
  parseBuildEgressPorts,
} from './policy.js';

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
  AILORA_SANDBOX_ALLOW_BUILD_NETWORK: z.preprocess(
    emptyToUndefined,
    z.enum(['true', 'false']).default('true'),
  ),
  AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST: z.preprocess(
    emptyToUndefined,
    z.string().min(1).optional(),
  ),
  AILORA_SANDBOX_BUILD_EGRESS_PORTS: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_CACHE_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: z.preprocess(
    emptyToUndefined,
    z.enum(['true', 'false']).default('false'),
  ),
  AILORA_SANDBOX_PACKAGE_CACHE_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default('/var/lib/ailora/cache/packages'),
  ),
  AILORA_SANDBOX_PACKAGE_REGISTRY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_EGRESS_MODE: z.enum(['unix', 'tcp']).default('tcp'),
  AILORA_EGRESS_INSTANCE_ID: z.preprocess(emptyToUndefined, z.string().min(1).max(64).optional()),
  AILORA_EGRESS_PROXY_CONTAINER: z.string().min(1).default('ailora-egress-proxy'),
  AILORA_EGRESS_CONTROL_NETWORK: z.string().min(1).default('ailora-egress-control'),
  AILORA_EGRESS_CONTROL_SOCKET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_EGRESS_CONTROL_VOLUME: z.string().min(1).default('ailora_egress_control'),
  AILORA_SANDBOX_EGRESS_NETWORK: z.string().min(1).default('ailora-egress-net'),
  AILORA_SANDBOX_EGRESS_OUTBOUND_NETWORK: z.string().min(1).default('bridge'),
  AILORA_SANDBOX_EGRESS_DNS_SERVERS: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_EVIDENCE_QUOTA_MB: z.coerce.number().int().min(1).max(512).default(64),
  BROKER_ALLOW_SHUTDOWN_RPC: z.enum(['true', 'false']).default('false'),
  AILORA_BROWSER_ENABLED: z.enum(['true', 'false']).default('true'),
  AILORA_BROWSER_CDP_TOKEN: z.preprocess(emptyToUndefined, z.string().min(32).max(256).optional()),
  AILORA_BROWSER_MAX_SESSIONS: z.coerce.number().int().min(1).max(2).default(1),
  AILORA_BROWSER_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
});

export type BrokerEnv = z.infer<typeof BrokerEnvSchema>;

export interface BrokerBuildNetworkConfig {
  readonly allowBuildNetwork: boolean;
  readonly buildEgressAllowlist: readonly string[] | null;
  readonly buildEgressPorts: readonly number[] | null;
  /** Populated only when legacy ADR-0086 variables were conservatively mapped. */
  readonly legacyCompatMode: 'disabled' | 'package_registry' | null;
}

/**
 * Resolves the generic build-network policy while preserving explicit legacy ADR-0086 intent on
 * upgrade: an old deployment that passed `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false` stays
 * offline instead of silently gaining public egress, and an old enabled controlled npm registry
 * is mapped to a restricted host:port allowlist rather than widened to `*`. A new explicit
 * `AILORA_SANDBOX_ALLOW_BUILD_NETWORK` always takes precedence.
 */
export function resolveBrokerBuildNetworkConfig(
  env: Pick<
    BrokerEnv,
    | 'AILORA_SANDBOX_ALLOW_BUILD_NETWORK'
    | 'AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST'
    | 'AILORA_SANDBOX_BUILD_EGRESS_PORTS'
    | 'AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK'
    | 'AILORA_SANDBOX_PACKAGE_REGISTRY'
  >,
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): BrokerBuildNetworkConfig {
  const buildEgressAllowlist = parseBuildEgressAllowlist(env.AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST);
  const buildEgressPorts = parseBuildEgressPorts(env.AILORA_SANDBOX_BUILD_EGRESS_PORTS);
  const declaredNew = rawEnv['AILORA_SANDBOX_ALLOW_BUILD_NETWORK']?.trim();
  const declaredLegacy = rawEnv['AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK']?.trim();
  if (declaredNew === 'true' || declaredNew === 'false') {
    return {
      allowBuildNetwork: declaredNew === 'true',
      buildEgressAllowlist,
      buildEgressPorts,
      legacyCompatMode: null,
    };
  }
  if (declaredLegacy === 'false') {
    return {
      allowBuildNetwork: false,
      buildEgressAllowlist,
      buildEgressPorts,
      legacyCompatMode: 'disabled',
    };
  }
  if (
    declaredLegacy === 'true' &&
    env.AILORA_SANDBOX_PACKAGE_REGISTRY &&
    isValidPackageRegistryUrl(env.AILORA_SANDBOX_PACKAGE_REGISTRY)
  ) {
    const registryUrl = new URL(env.AILORA_SANDBOX_PACKAGE_REGISTRY);
    const host = registryUrl.hostname.toLowerCase();
    const port = registryUrl.port
      ? Number(registryUrl.port)
      : registryUrl.protocol === 'https:'
        ? 443
        : 80;
    const rawAllowlist = env.AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST?.trim();
    const rawPorts = env.AILORA_SANDBOX_BUILD_EGRESS_PORTS?.trim();
    const mappedAllowlist = rawAllowlist ? buildEgressAllowlist : [host];
    let mappedPorts: readonly number[] | null;
    if (rawPorts) {
      if (!buildEgressPorts) {
        mappedPorts = null;
      } else {
        const merged = [...new Set([port, ...buildEgressPorts])];
        mappedPorts = merged.length <= 8 ? merged : null;
      }
    } else {
      mappedPorts = [port];
    }
    return {
      allowBuildNetwork: true,
      buildEgressAllowlist: mappedAllowlist,
      buildEgressPorts: mappedPorts,
      legacyCompatMode: 'package_registry',
    };
  }
  return {
    allowBuildNetwork: env.AILORA_SANDBOX_ALLOW_BUILD_NETWORK === 'true',
    buildEgressAllowlist,
    buildEgressPorts,
    legacyCompatMode: null,
  };
}
