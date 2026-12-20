#!/usr/bin/env node
import { AiloraError } from '@ailora/protocol';
import { loadRunnerConfigFile, redactRunnerConfigForLog } from './config.js';
import { RunnerConnectionClient } from './connection.js';

function parseArgs(argv: readonly string[]): { configPath: string | null } {
  let configPath: string | null = process.env['AILORA_RUNNER_CONFIG']?.trim() || null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i] ?? null;
    } else if (arg?.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    }
  }
  return { configPath };
}

function logEvent(event: string, fields?: Readonly<Record<string, unknown>>): void {
  const safe: Record<string, unknown> = { level: 'info', event, ts: new Date().toISOString() };
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (/token|secret|pairing|authorization|password/i.test(key)) continue;
      safe[key] = value;
    }
  }
  process.stderr.write(`${JSON.stringify(safe)}\n`);
}

async function main(): Promise<void> {
  const { configPath } = parseArgs(process.argv.slice(2));
  if (!configPath) {
    throw new AiloraError('ERR_VALIDATION', 'Usage: ailora-runner --config <config.json>');
  }
  const config = loadRunnerConfigFile(configPath);
  logEvent('runner.config_loaded', redactRunnerConfigForLog(config));
  const client = new RunnerConnectionClient({
    config,
    logger: logEvent,
  });
  await client.start();
  logEvent('runner.started', { device_id: client.getDeviceId() });
  const shutdown = (): void => {
    void client.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  const code = err instanceof AiloraError ? err.code : 'ERR_RUNNER_FATAL';
  logEvent('runner.fatal', { code });
  process.exit(1);
});
