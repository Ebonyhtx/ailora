#!/usr/bin/env node
/**
 * Ailora Single-Package Local CLI Entrypoint (ADR-0092).
 *
 * Boots Ailora cleanly on localhost with zero Docker dependencies, OS-standard data storage
 * separated from vault seal-key custody (ADR-0049), and on-demand local Playwright browsing.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidOriginHost, loadServerConfig } from './config/env.js';
import { openAiloraDatabase, runMigrations } from './db/index.js';
import { AuthAndPairingService } from './interaction/auth.js';
import { startAiloraServer } from './main.js';
import { resolveVaultSealKeyPath } from './vault/index.js';

export interface ParsedCliOptions {
  readonly command?: 'serve' | 'pair' | undefined;
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly origin?: string | undefined;
  readonly ttlSeconds?: number | undefined;
  readonly open: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliOptions {
  let command: 'serve' | 'pair' = 'serve';
  let port: number | undefined;
  let host: string | undefined;
  let dataDir: string | undefined;
  let origin: string | undefined;
  let ttlSeconds: number | undefined;
  let open = false;
  let help = false;
  let version = false;

  let startIdx = 0;
  if (argv[0] === 'pair') {
    command = 'pair';
    startIdx = 1;
  }

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--open') {
      open = true;
    } else if (arg === '--port' || arg === '-p') {
      const raw = argv[i + 1];
      if (!raw || raw.startsWith('-')) throw new Error(`Missing value for ${arg}`);
      if (!/^\d{1,5}$/.test(raw)) {
        throw new Error(`Invalid port: ${raw}`);
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid port: ${raw}`);
      }
      port = parsed;
      i += 1;
    } else if (arg === '--host') {
      const raw = argv[i + 1];
      const trimmed = raw?.trim() ?? '';
      if (!trimmed || trimmed.startsWith('-')) throw new Error('Missing value for --host');
      host = trimmed;
      i += 1;
    } else if (arg === '--data-dir') {
      const raw = argv[i + 1];
      const trimmed = raw?.trim() ?? '';
      if (!trimmed || trimmed.startsWith('-')) throw new Error('Missing value for --data-dir');
      dataDir = trimmed;
      i += 1;
    } else if (arg === '--origin') {
      const raw = argv[i + 1];
      const trimmed = raw?.trim() ?? '';
      if (!trimmed || trimmed.startsWith('-')) throw new Error('Missing value for --origin');
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(trimmed);
      } catch {
        throw new Error(`Invalid --origin URL: ${trimmed}`);
      }
      if (
        (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
        !parsedOrigin.hostname ||
        !isValidOriginHost(parsedOrigin.hostname) ||
        parsedOrigin.username ||
        parsedOrigin.password ||
        (parsedOrigin.pathname && parsedOrigin.pathname !== '/') ||
        parsedOrigin.search ||
        parsedOrigin.hash
      ) {
        throw new Error(
          `Invalid --origin (must be bare http:// or https:// origin without credentials/path/query/hash): ${trimmed}`,
        );
      }
      origin = parsedOrigin.origin;
      i += 1;
    } else if (arg === '--ttl') {
      const raw = argv[i + 1];
      if (!raw || !/^\d{1,3}$/.test(raw)) throw new Error(`Invalid --ttl seconds: ${raw ?? ''}`);
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 30 || parsed > 300) throw new Error('--ttl must be between 30 and 300 seconds');
      ttlSeconds = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    ...(command !== 'serve' ? { command } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    open,
    help,
    version,
  };
}

/**
 * Resolves the OS-standard per-user data directory for zero-Docker local CLI runs.
 * Always remains strictly separated from `resolveVaultSealKeyPath()` (ADR-0049):
 * - Windows: `%LOCALAPPDATA%\Ailora\data` (seal.key lives in `%APPDATA%\Ailora\seal.key`)
 * - macOS:   `~/Library/Application Support/Ailora` (seal.key lives in `~/.config/ailora/seal.key`)
 * - Linux:   `${XDG_DATA_HOME:-~/.local/share}/ailora` (seal.key lives in `${XDG_CONFIG_HOME:-~/.config}/ailora/seal.key`)
 */
export function resolveDefaultUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const localAppData =
      env['LOCALAPPDATA']?.trim() ||
      join(env['USERPROFILE']?.trim() || homedir(), 'AppData', 'Local');
    return resolve(join(localAppData, 'Ailora', 'data'));
  }
  if (platform === 'darwin') {
    const home = env['HOME']?.trim() || homedir();
    return resolve(join(home, 'Library', 'Application Support', 'Ailora'));
  }
  const dataHome =
    env['XDG_DATA_HOME']?.trim() || join(env['HOME']?.trim() || homedir(), '.local', 'share');
  return resolve(join(dataHome, 'ailora'));
}

function canonicalizeForContainment(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return abs;
    tail.unshift(probe.slice(parent.length).replace(/^[/\\]+/, ''));
    probe = parent;
  }
  try {
    const realBase = realpathSync(probe);
    return tail.length > 0 ? join(realBase, ...tail) : realBase;
  } catch {
    return abs;
  }
}

export function isPathInsideDir(
  candidate: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let canonParent = canonicalizeForContainment(parentDir);
  let canonCandidate = canonicalizeForContainment(candidate);
  if (platform === 'win32') {
    canonParent = canonParent.toLowerCase();
    canonCandidate = canonCandidate.toLowerCase();
  }
  const rel = relative(canonParent, canonCandidate);
  return (
    rel === '' ||
    (rel !== '..' &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel) &&
      !/^[a-zA-Z]:/.test(rel))
  );
}

const SAFE_BROWSER_LAUNCH_URL_RE =
  /^https?:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

export function isSafeBrowserLaunchUrl(url: string): boolean {
  if (!SAFE_BROWSER_LAUNCH_URL_RE.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return false;
    if (!isValidOriginHost(parsed.hostname)) return false;
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function usage(): string {
  return [
    'Usage: ailora [pair] [options]',
    '',
    'Commands:',
    '  (default)             Start Ailora local server',
    '  pair                  Generate a one-time QR code & pairing link for phone/browser/desktop',
    '',
    'Options:',
    '  -p, --port <port>     HTTP port to bind (default: 8080 or AILORA_PORT)',
    '  --host <host>         Bind host (default: 127.0.0.1 or AILORA_HOST)',
    '  --data-dir <path>     Data directory (default: OS user data dir or AILORA_DATA_DIR)',
    '  --origin <url>        Public origin for `ailora pair` (default: AILORA_PUBLIC_ORIGIN)',
    '  --ttl <seconds>       Invite expiry for `ailora pair` (30..300, default 180)',
    '  --open                Open Ailora in the default browser after startup',
    '  -v, --version         Print version and exit',
    '  -h, --help            Print this help message',
  ].join('\n');
}

function openLocalBrowserUrl(url: string): void {
  if (!isSafeBrowserLaunchUrl(url)) return;
  try {
    const child =
      process.platform === 'win32'
        ? // Shell-free OS URL handler on Windows (never invoke cmd.exe).
          spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
            stdio: 'ignore',
            detached: true,
          })
        : process.platform === 'darwin'
          ? spawn('open', [url], { stdio: 'ignore', detached: true })
          : spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Opening the desktop browser is best-effort.
  }
}

export function buildCliEffectiveEnv(
  opts: ParsedCliOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const dataDir = opts.dataDir
    ? resolve(opts.dataDir)
    : baseEnv['AILORA_DATA_DIR']?.trim()
      ? resolve(baseEnv['AILORA_DATA_DIR'].trim())
      : resolveDefaultUserDataDir(platform, baseEnv);

  const sealKeyPath = resolveVaultSealKeyPath({
    ...(baseEnv['AILORA_SEAL_KEY_PATH'] ? { sealKeyPath: baseEnv['AILORA_SEAL_KEY_PATH'] } : {}),
    env: baseEnv,
    platform,
  });
  if (isPathInsideDir(sealKeyPath, dataDir, platform)) {
    throw new Error(
      `Vault seal key path (${sealKeyPath}) must not reside inside Ailora data directory (${dataDir})`,
    );
  }

  return {
    ...baseEnv,
    NODE_ENV: baseEnv['NODE_ENV']?.trim() || 'production',
    AILORA_HOST: opts.host ?? (baseEnv['AILORA_HOST']?.trim() || '127.0.0.1'),
    AILORA_PORT:
      opts.port !== undefined ? String(opts.port) : baseEnv['AILORA_PORT']?.trim() || '8080',
    AILORA_DOMAIN: baseEnv['AILORA_DOMAIN']?.trim() || 'localhost',
    AILORA_DATA_DIR: dataDir,
  };
}

function renderTerminalQrIfAvailable(payload: string): string | null {
  try {
    // Pass payload via stdin (never CLI argv) so one-time pairing secrets never appear in `ps`/`/proc/<pid>/cmdline`.
    return execFileSync('qrencode', ['-t', 'ANSIUTF8', '-m', '1'], {
      input: payload,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 3_000,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

/**
 * Resolves `dataDir` and `origin` for `ailora pair` WITHOUT calling `loadServerConfig()`,
 * so pairing never requires reading `AILORA_MASTER_KEY` (keeping `/etc/ailora/ailora.env`
 * strictly `0600 root:root` on Linux VPS deployments per ADR-0096).
 */
export function resolvePairCommandConfig(
  opts: ParsedCliOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly dataDir: string; readonly origin: string } {
  const effectiveEnv = buildCliEffectiveEnv(opts, baseEnv, platform);
  const dataDir = effectiveEnv['AILORA_DATA_DIR']!;
  const port = effectiveEnv['AILORA_PORT'] || '8080';
  let origin = opts.origin;
  if (!origin) {
    const envPublic = baseEnv['AILORA_PUBLIC_ORIGIN']?.trim();
    if (envPublic) {
      const parsed = new URL(envPublic);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        !parsed.hostname ||
        !isValidOriginHost(parsed.hostname)
      ) {
        throw new Error(`Invalid AILORA_PUBLIC_ORIGIN: ${envPublic}`);
      }
      origin = parsed.origin;
    } else {
      const domain = effectiveEnv['AILORA_DOMAIN']?.trim() || 'localhost';
      origin = `http://${domain}:${port}`;
    }
  }
  return { dataDir, origin: origin.replace(/\/+$/, '') };
}

function runPairCommand(opts: ParsedCliOptions): void {
  const { dataDir, origin } = resolvePairCommandConfig(opts);
  mkdirSync(join(dataDir, 'data'), { recursive: true });
  const db = openAiloraDatabase({ dbPath: join(dataDir, 'data', 'ailora.db') });
  try {
    runMigrations(db);
    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite({ ttlSeconds: opts.ttlSeconds ?? 180 });
    const fragment = `pair=${encodeURIComponent(invite.invite_id)}&secret=${encodeURIComponent(invite.one_time_secret)}`;
    const pairUrl = `${origin}/#${fragment}`;
    const desktopUrl = `ailora://pair#origin=${encodeURIComponent(origin)}&${fragment}`;
    const qr = renderTerminalQrIfAvailable(pairUrl);
    process.stdout.write('\n============================================================\n');
    process.stdout.write('  Ailora Device Pairing (One-Time Invite)\n');
    process.stdout.write('============================================================\n\n');
    if (qr) {
      process.stdout.write(`${qr}\n`);
    }
    process.stdout.write(`  Browser / Phone URL: ${pairUrl}\n`);
    process.stdout.write(`  Desktop Deep Link:   ${desktopUrl}\n`);
    process.stdout.write(`  Expires At:          ${invite.expires_at}\n`);
    process.stdout.write(`  Manual Invite ID:    ${invite.invite_id}\n`);
    process.stdout.write(`  Manual Secret:       ${invite.one_time_secret}\n\n`);
  } finally {
    db.close();
  }
}

function runCli(): void {
  let opts: ParsedCliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  if (opts.command === 'pair') {
    runPairCommand(opts);
    return;
  }

  const effectiveEnv = buildCliEffectiveEnv(opts);
  const config = loadServerConfig(effectiveEnv);
  const handle = startAiloraServer(config);

  const browserMode = !config.browserEnabled
    ? 'disabled'
    : config.browserCdpUrl
      ? `remote CDP (${config.browserCdpUrl})`
      : 'local on-demand Playwright (in-process SSRF proxy)';
  const sandboxMode =
    config.sandboxEnabled && config.sandboxBrokerUrl
      ? `docker sandbox-broker (${config.sandboxBrokerUrl})`
      : config.localExecEnabled
        ? 'local workspace executor (env-isolated + SSRF egress proxy, zero-Docker)'
        : 'disabled';

  const bindHostDisplay =
    config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void handle.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  void handle.ready.then(
    () => {
      process.stdout.write(
        [
          '',
          '============================================================',
          `  Ailora is running at ${config.publicOrigin}`,
          `  Bind:     http://${bindHostDisplay}:${config.port}`,
          `  Data Dir: ${config.dataDir}`,
          `  Browser:  ${browserMode}`,
          `  Sandbox:  ${sandboxMode}`,
          '============================================================',
          '',
        ].join('\n'),
      );
      if (opts.open) {
        openLocalBrowserUrl(config.publicOrigin);
      }
    },
    (err) => {
      process.stderr.write(
        `Failed to bind Ailora on http://${bindHostDisplay}:${config.port}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      void handle.stop().finally(() => process.exit(1));
    },
  );
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isDirectCliInvocation(
  metaUrl: string,
  argv1: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!argv1) return false;
  const current = safeRealpath(fileURLToPath(metaUrl));
  const invoked = safeRealpath(argv1);
  return platform === 'win32'
    ? current.toLowerCase() === invoked.toLowerCase()
    : current === invoked;
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  runCli();
}
