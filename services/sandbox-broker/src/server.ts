import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import { createBrokerHttpServer } from './app.js';
import { SandboxBrokerRuntime } from './runtime.js';

const BrokerEnvSchema = z.object({
  BROKER_PORT: z.coerce.number().int().min(1).max(65535).default(9000),
  BROKER_HOST: z.string().min(1).default('0.0.0.0'),
  AILORA_BROKER_SECRET: z.string().min(16),
  SANDBOX_IMAGE: z.string().min(1).default(DEFAULT_SANDBOX_IMAGE),
  AILORA_DATA_HOST_DIR: z.string().min(1).default('/var/lib/ailora'),
});

const parsed = BrokerEnvSchema.safeParse(process.env);
if (!parsed.success) {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', event: 'broker.env_invalid', issues: parsed.error.issues })}\n`,
  );
  process.exit(1);
}

const env = parsed.data;
const runtime = new SandboxBrokerRuntime({
  dataHostDir: env.AILORA_DATA_HOST_DIR,
  allowedImages: [env.SANDBOX_IMAGE],
});

const server = createBrokerHttpServer({
  runtime,
  brokerSecret: env.AILORA_BROKER_SECRET,
});

server.listen(env.BROKER_PORT, env.BROKER_HOST, () => {
  process.stdout.write(
    `${JSON.stringify({ level: 'info', event: 'broker.listening', port: env.BROKER_PORT, host: env.BROKER_HOST })}\n`,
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
