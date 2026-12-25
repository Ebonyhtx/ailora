import { createBrokerHttpServer } from './app.js';
import { isValidPackageRegistryUrl } from './policy.js';
import { SandboxBrokerRuntime } from './runtime.js';
import { DockerEgressManager, type EgressProxyManager } from './egress-manager.js';
import { DockerBrowserLifecycleDriver } from './browser-lifecycle.js';
import { BrokerEnvSchema, resolveBrokerBuildNetworkConfig } from './env.js';

const parsed = BrokerEnvSchema.safeParse(process.env);
if (!parsed.success) {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', event: 'broker.env_invalid', issues: parsed.error.issues })}\n`,
  );
  process.exit(1);
}

const env = parsed.data;
const buildNetworkConfig = resolveBrokerBuildNetworkConfig(env);
const allowBuildNetwork = buildNetworkConfig.allowBuildNetwork;
const buildEgressAllowlist = buildNetworkConfig.buildEgressAllowlist;
if (!buildEgressAllowlist) {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      event: 'broker.build_egress_allowlist_invalid',
      message:
        'AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST must contain "*" or comma-separated egress-eligible DNS hostnames/wildcards',
    })}\n`,
  );
  process.exit(1);
}
const buildEgressPorts = buildNetworkConfig.buildEgressPorts;
if (!buildEgressPorts) {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      event: 'broker.build_egress_ports_invalid',
      message:
        'AILORA_SANDBOX_BUILD_EGRESS_PORTS must be 1..8 comma-separated TCP ports (1..65535)',
    })}\n`,
  );
  process.exit(1);
}
const cacheHostDir = env.AILORA_SANDBOX_CACHE_DIR ?? env.AILORA_SANDBOX_PACKAGE_CACHE_DIR;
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
  allowBuildNetwork,
  buildEgressAllowlist,
  buildEgressPorts,
  cacheHostDir,
  allowPackageNetwork,
  packageCacheHostDir: cacheHostDir,
  ...(env.AILORA_SANDBOX_PACKAGE_REGISTRY
    ? { packageRegistryUrl: env.AILORA_SANDBOX_PACKAGE_REGISTRY }
    : {}),
  ...(buildNetworkConfig.legacyCompatMode === 'package_registry' &&
  env.AILORA_SANDBOX_PACKAGE_REGISTRY
    ? { buildPackageRegistryUrl: env.AILORA_SANDBOX_PACKAGE_REGISTRY }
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
      build_network_enabled: allowBuildNetwork,
      build_egress_mode: !allowBuildNetwork
        ? 'disabled'
        : buildEgressAllowlist.includes('*')
          ? 'public'
          : 'allowlist',
      cache_dir: cacheHostDir,
      package_network_enabled: allowPackageNetwork,
      package_registry_configured: Boolean(env.AILORA_SANDBOX_PACKAGE_REGISTRY),
      package_cache_dir: cacheHostDir,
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
