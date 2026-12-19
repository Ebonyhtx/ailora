#!/usr/bin/env node
/**
 * Required Docker integration runner (ADR-0067/0068).
 * Builds deploy/docker/Dockerfile.sandbox as DEFAULT_SANDBOX_IMAGE, ensures the managed
 * browser sidecar image is present, and runs the broker test suite with
 * AILORA_REQUIRE_DOCKER_INTEGRATION=1 so missing Docker or images fail instead of silently
 * skipping.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SANDBOX_IMAGE = 'ghcr.io/ebonyhtx/ailora-sandbox:latest';
const DEFAULT_BROWSER_IMAGE = 'mcr.microsoft.com/playwright:v1.66.0-noble';

function run(command, args, options = {}) {
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: 'inherit',
    shell: needsShell,
    env: { ...process.env, ...(options.env ?? {}) },
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main() {
  try {
    const dockerInfo = spawnSync('docker', ['info'], {
      cwd: ROOT,
      stdio: 'ignore',
      timeout: 15_000,
    });
    if (dockerInfo.error || dockerInfo.status !== 0) {
      console.error(
        '[docker-integration] Docker daemon is unavailable; install/start Docker Desktop or Docker Engine before running this gate.',
      );
      process.exitCode = 1;
      return;
    }

    const buildStatus = run('docker', [
      'build',
      '-f',
      'deploy/docker/Dockerfile.sandbox',
      '-t',
      DEFAULT_SANDBOX_IMAGE,
      '.',
    ]);
    if (buildStatus !== 0) {
      console.error(`[docker-integration] Failed to build ${DEFAULT_SANDBOX_IMAGE}.`);
      process.exitCode = buildStatus;
      return;
    }

    const browserInspect = spawnSync('docker', ['image', 'inspect', DEFAULT_BROWSER_IMAGE], {
      cwd: ROOT,
      stdio: 'ignore',
      timeout: 15_000,
    });
    if (browserInspect.error || browserInspect.status !== 0) {
      const pullStatus = run('docker', ['pull', DEFAULT_BROWSER_IMAGE]);
      if (pullStatus !== 0) {
        console.error(`[docker-integration] Failed to pull ${DEFAULT_BROWSER_IMAGE}.`);
        process.exitCode = pullStatus;
        return;
      }
    }

    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const testStatus = run(pnpm, ['--filter', '@ailora/sandbox-broker', 'test'], {
      env: { AILORA_REQUIRE_DOCKER_INTEGRATION: '1' },
    });
    if (testStatus !== 0) {
      process.exitCode = testStatus;
      return;
    }
    const serverBrowserStatus = run(
      pnpm,
      [
        '--filter',
        '@ailora/server',
        'exec',
        'vitest',
        'run',
        'src/__tests__/browser-sidecar-cdp.integration.test.ts',
      ],
      { env: { AILORA_REQUIRE_DOCKER_INTEGRATION: '1' } },
    );
    process.exitCode = serverBrowserStatus;
  } catch (err) {
    console.error(
      `[docker-integration] Failed to run required Docker integration: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    process.exitCode = 1;
  }
}

main();
