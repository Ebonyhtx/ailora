import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import { createBrokerHttpServer } from './app.js';
import { isValidPackageRegistryUrl } from './policy.js';
import { SandboxBrokerRuntime } from './runtime.js';
import { DockerEgressManager, type EgressProxyManager } from './egress-manager.js';
import { DockerBrowserLifecycleDriver } from './browser-lifecycle.js';

function emptyToUndefined(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const BrokerEnvSchema = z.object({
  BROKER_PORT: z.coerce.number().int().min(1).max(65535).default(9000),
  BROKER_HOST: z.string().min(1).default('0.0.0.0'),
  AILORA_BROKER_SECRET: z.string().min(16),
  SANDBOX_IMAGE: z.string().min(1).default(DEFAULT_SANDBOX_IMAGE),
  AILORA_BROKER_IMAGE: z.string().min(1).default('ghcr.io/ebonyhtx/ailora-sandbox-broker:latest'),
  AILORA_DATA_HOST_DIR: z.string().min(1).default('/var/lib/ailora'),
  AILORA_DATA_CONTAINER_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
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
  AILORA_BROWSER_CDP_TOKEN: z.preprocess(emptyToUndefined, z.string().min(16).max(256).optional()),
  AILORA_BROWSER_MAX_SESSIONS: z.coerce.number().int().min(1).max(2).default(1),
  AILORA_BROWSER_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
});

const parsed = BrokerEnvSchema.safeParse(process.env);
if (!parsed.success) {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', event: 'broker.env_invalid', issues: parsed.error.issues })}\n`,
  );
  process.exit(1);
}

const env = parsed.data;
const allowPackageNetwork = env.AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK === 'true';
if (allowPackageNetwork && !env.AILORA_SANDBOX_PACKAGE_REGISTRY) {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      event: 'broker.package_registry_missing',
      message:
        'AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true requires AILORA_SANDBOX_PACKAGE_REGISTRY to point at a controlled package mirror',
    })}\n`,
  );
  process.exit(1);
}
if (
  env.AILORA_SANDBOX_PACKAGE_REGISTRY &&
  !isValidPackageRegistryUrl(env.AILORA_SANDBOX_PACKAGE_REGISTRY)
) {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      event: 'broker.package_registry_invalid',
      message: 'AILORA_SANDBOX_PACKAGE_REGISTRY must be a valid http(s) URL',
    })}\n`,
  );
  process.exit(1);
}
if (env.AILORA_SANDBOX_EGRESS_MODE === 'unix' && !env.AILORA_EGRESS_CONTROL_SOCKET) {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      event: 'broker.egress_control_socket_missing',
      message: 'AILORA_SANDBOX_EGRESS_MODE=unix requires AILORA_EGRESS_CONTROL_SOCKET',
    })}\n`,
  );
  process.exit(1);
}

const dnsServers = (env.AILORA_SANDBOX_EGRESS_DNS_SERVERS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);

const egressManager: EgressProxyManager = new DockerEgressManager({
  brokerSecret: env.AILORA_BROKER_SECRET,
  proxyImage: env.AILORA_BROKER_IMAGE,
  egressNetworkName: env.AILORA_SANDBOX_EGRESS_NETWORK,
  outboundNetworkName: env.AILORA_SANDBOX_EGRESS_OUTBOUND_NETWORK,
  controlMode: env.AILORA_SANDBOX_EGRESS_MODE,
  ...(env.AILORA_EGRESS_CONTROL_SOCKET
    ? { controlSocketPath: env.AILORA_EGRESS_CONTROL_SOCKET }
    : {}),
  controlVolumeName: env.AILORA_EGRESS_CONTROL_VOLUME,
  ...(dnsServers.length > 0 ? { dnsServers } : {}),
});

const browserEnabled = env.AILORA_BROWSER_ENABLED === 'true';
const browserDriver = browserEnabled
  ? new DockerBrowserLifecycleDriver({
      ...(env.AILORA_BROWSER_CDP_TOKEN ? { readinessToken: env.AILORA_BROWSER_CDP_TOKEN } : {}),
    })
  : undefined;

const runtime = new SandboxBrokerRuntime({
  dataHostDir: env.AILORA_DATA_HOST_DIR,
  ...(env.AILORA_DATA_CONTAINER_DIR ? { dataContainerDir: env.AILORA_DATA_CONTAINER_DIR } : {}),
  allowedImages: [env.SANDBOX_IMAGE],
  allowPackageNetwork,
  packageCacheHostDir: env.AILORA_SANDBOX_PACKAGE_CACHE_DIR,
  ...(env.AILORA_SANDBOX_PACKAGE_REGISTRY
    ? { packageRegistryUrl: env.AILORA_SANDBOX_PACKAGE_REGISTRY }
    : {}),
  egressManager,
  evidenceQuotaMb: env.AILORA_SANDBOX_EVIDENCE_QUOTA_MB,
  browserEnabled,
  maxConcurrentBrowserSessions: env.AILORA_BROWSER_MAX_SESSIONS,
  browserQueueTimeoutMs: env.AILORA_BROWSER_QUEUE_TIMEOUT_MS,
  ...(browserDriver ? { browserDriver } : {}),
});

// Ensure singleton network/proxy on startup; failures surface as degraded health and fail-closed
// package/egress jobs. The RPC server still starts so health can report the reason.
void egressManager.ensureReady().catch(() => undefined);

const server = createBrokerHttpServer({
  runtime,
  brokerSecret: env.AILORA_BROKER_SECRET,
});

server.listen(env.BROKER_PORT, env.BROKER_HOST, () => {
  process.stdout.write(
    `${JSON.stringify({
      level: 'info',
      event: 'broker.listening',
      port: env.BROKER_PORT,
      host: env.BROKER_HOST,
      package_network_enabled: allowPackageNetwork,
      package_registry_configured: Boolean(env.AILORA_SANDBOX_PACKAGE_REGISTRY),
      package_cache_dir: env.AILORA_SANDBOX_PACKAGE_CACHE_DIR,
      browser_enabled: browserEnabled,
      egress_network: env.AILORA_SANDBOX_EGRESS_NETWORK,
    })}\n`,
  );
});

const closeGracefully = () => {
  void runtime.shutdownAsync().finally(() => {
    server.close(() => {
      process.exit(0);
    });
  });
};

process.once('SIGTERM', closeGracefully);
process.once('SIGINT', closeGracefully);
