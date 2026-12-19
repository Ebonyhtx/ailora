import { startEgressProxyFromEnv } from './egress-proxy.js';

startEgressProxyFromEnv(process.env)
  .then((handle) => {
    process.stdout.write(
      `${JSON.stringify({
        level: 'info',
        event: 'egress_proxy.listening',
        proxy_port: handle.proxyPort,
      })}\n`,
    );
    const shutdown = (): void => {
      void handle
        .close()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `${JSON.stringify({
        level: 'fatal',
        event: 'egress_proxy.startup_failed',
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
    process.exit(1);
  });
