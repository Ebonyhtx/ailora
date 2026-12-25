#!/usr/bin/env node
/**
 * Ailora Local Development Orchestrator (`pnpm dev`).
 *
 * Boots the Single-Brain Node server (`--watch`) together with the Vite HMR UI
 * (or production SPA parity via `--prod`), keeping dev state isolated in `.ailora-dev-data`.
 */

import { execFileSync, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = process.cwd();
const PNPM_BIN = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function parseCliArgs(argv) {
  let fresh = false;
  let prodPreview = false;
  let webPort = 5173;
  let serverPort = 8080;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--fresh') {
      fresh = true;
    } else if (arg === '--prod') {
      prodPreview = true;
    } else if (arg === '--port' && argv[i + 1]) {
      webPort = Number.parseInt(argv[i + 1], 10) || 5173;
      i += 1;
    } else if (arg === '--server-port' && argv[i + 1]) {
      serverPort = Number.parseInt(argv[i + 1], 10) || 8080;
      i += 1;
    }
  }

  return { fresh, prodPreview, webPort, serverPort };
}

function runSyncPnpm(args, env = process.env) {
  if (process.platform === 'win32') {
    execFileSync(process.env['ComSpec'] || 'cmd.exe', ['/d', '/s', '/c', 'pnpm.cmd', ...args], {
      cwd: ROOT,
      stdio: 'inherit',
      env,
    });
  } else {
    execFileSync(PNPM_BIN, args, { cwd: ROOT, stdio: 'inherit', env });
  }
}

function spawnManaged(command, args, { label, env }) {
  const isWinCmd = process.platform === 'win32' && command.endsWith('.cmd');
  const child = isWinCmd
    ? spawn(process.env['ComSpec'] || 'cmd.exe', ['/d', '/s', '/c', command, ...args], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      })
    : spawn(command, args, {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });

  const prefix = `[${label}] `;
  const relay = (stream, dest) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) {
          dest.write(`${prefix}${line}\n`);
        }
      }
    });
    stream.on('end', () => {
      if (buffer.trim().length > 0) {
        dest.write(`${prefix}${buffer}\n`);
      }
    });
  };

  relay(child.stdout, process.stdout);
  relay(child.stderr, process.stderr);
  return child;
}

async function waitForHealthz(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Process already exited
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const dataDir = resolve(process.env['AILORA_DATA_DIR'] || join(ROOT, '.ailora-dev-data'));

  if (opts.fresh) {
    console.log(`[dev] Resetting clean dev workspace at ${dataDir}...`);
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log('[dev] Building workspace packages & Brain core...');
  if (opts.prodPreview) {
    runSyncPnpm(['build']);
  } else {
    runSyncPnpm([
      '--filter',
      '@ailora/protocol',
      '--filter',
      '@ailora/design-tokens',
      '--filter',
      '@ailora/model-option-map',
      '--filter',
      '@ailora/server',
      'build',
    ]);
  }

  const uiOrigin = opts.prodPreview
    ? `http://127.0.0.1:${opts.serverPort}`
    : `http://127.0.0.1:${opts.webPort}`;
  const devEnv = {
    ...process.env,
    NODE_ENV: process.env['NODE_ENV'] ?? 'development',
    AILORA_HOST: process.env['AILORA_HOST'] ?? '127.0.0.1',
    AILORA_PORT: String(opts.serverPort),
    AILORA_PUBLIC_ORIGIN: process.env['AILORA_PUBLIC_ORIGIN']?.trim() || uiOrigin,
    AILORA_DATA_DIR: dataDir,
    AILORA_ALLOW_PRIVATE_EGRESS_HOSTS:
      process.env['AILORA_ALLOW_PRIVATE_EGRESS_HOSTS'] ?? 'localhost,127.0.0.1',
  };

  const children = [];
  const shutdown = () => {
    for (const c of children) {
      killTree(c);
    }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // Watch server TypeScript sources -> recompiles dist/*.js -> node --watch restarts server cleanly
  children.push(
    spawnManaged(
      PNPM_BIN,
      ['--filter', '@ailora/server', 'exec', 'tsc', '-b', '--watch', '--preserveWatchOutput'],
      { label: 'tsc:server', env: devEnv },
    ),
  );

  children.push(
    spawnManaged(
      process.execPath,
      ['--watch', '--watch-path=apps/server/dist', 'apps/server/dist/main.js'],
      { label: 'brain', env: devEnv },
    ),
  );

  const healthy = await waitForHealthz(`http://127.0.0.1:${opts.serverPort}/healthz`);
  if (!healthy) {
    console.error('[dev] Brain server did not become healthy in time.');
    shutdown();
    return;
  }

  if (opts.prodPreview) {
    console.log('\n============================================================');
    console.log(`  Ailora Production Parity Preview: http://127.0.0.1:${opts.serverPort}`);
    console.log(`  Data Dir: ${dataDir}`);
    console.log('============================================================\n');
  } else {
    children.push(
      spawnManaged(
        PNPM_BIN,
        [
          '--filter',
          '@ailora/web',
          'exec',
          'vite',
          '--host',
          '127.0.0.1',
          '--port',
          String(opts.webPort),
          '--strictPort',
        ],
        { label: 'web:hmr', env: devEnv },
      ),
    );
    console.log('\n============================================================');
    console.log(`  Ailora Live Dev Preview (HMR): http://127.0.0.1:${opts.webPort}`);
    console.log(`  Ailora Brain API / Fallback:   http://127.0.0.1:${opts.serverPort}`);
    console.log(`  Dev Data Dir (--fresh resets): ${dataDir}`);
    console.log('============================================================\n');
  }
}

void main();
