import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import { createBrokerHttpServer } from './app.js';
import { isValidPackageRegistryUrl } from './policy.js';
import { SandboxBrokerRuntime } from './runtime.js';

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
  AILORA_DATA_HOST_DIR: z.string().min(1).default('/var/lib/ailora'),
  AILORA_DATA_CONTAINER_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: z.enum(['true', 'false']).default('false'),
  AILORA_SANDBOX_PACKAGE_CACHE_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default('/var/lib/ailora/cache/packages'),
  ),
  AILORA_SANDBOX_PACKAGE_REGISTRY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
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

const runtime = new SandboxBrokerRuntime({
  dataHostDir: env.AILORA_DATA_HOST_DIR,
  ...(env.AILORA_DATA_CONTAINER_DIR ? { dataContainerDir: env.AILORA_DATA_CONTAINER_DIR } : {}),
  allowedImages: [env.SANDBOX_IMAGE],
  allowPackageNetwork,
  packageCacheHostDir: env.AILORA_SANDBOX_PACKAGE_CACHE_DIR,
  ...(env.AILORA_SANDBOX_PACKAGE_REGISTRY
    ? { packageRegistryUrl: env.AILORA_SANDBOX_PACKAGE_REGISTRY }
    : {}),
});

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
    })}\n`,
  );
});

const closeGracefully = () => {
  runtime.shutdown();
  server.close(() => {
    process.exit(0);
  });
};

process.once('SIGTERM', closeGracefully);
process.once('SIGINT', closeGracefully);
