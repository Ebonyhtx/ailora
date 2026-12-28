/**
 * On-demand local Playwright browser driver for zero-Docker deployments (ADR-0092).
 *
 * Launches a local headless Chromium/Chrome/Edge instance over Playwright's anonymous stdio
 * pipe (no exposed TCP 9222 port), keeps Chromium's OS sandbox enabled by default, passes a
 * sanitized child environment, routes all network traffic through an in-process loopback
 * DNS-pinned SSRF proxy (`browser-ssrf-proxy.ts`), serializes concurrent launches via
 * single-flight, and automatically reclaims both Chromium and the proxy after idle timeout.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import { buildBrowserChildEnv } from '../config/child-env.js';
import {
  resolveBrowserUpstreamProxyUrl,
  startLocalBrowserSsrfProxy,
  type BrowserSsrfProxyHandle,
  type BrowserSsrfProxyOptions,
} from './browser-ssrf-proxy.js';

export interface LocalPlaywrightBrowser {
  newContext(options?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  isConnected?(): boolean;
  version?(): string;
  newBrowserCDPSession?(): Promise<{
    send(method: string, params?: Record<string, unknown>): Promise<unknown>;
    detach?(): Promise<void>;
  }>;
  on?(event: 'disconnected', listener: () => void): void;
}

export interface LocalPlaywrightChromium {
  launch(options?: Record<string, unknown>): Promise<LocalPlaywrightBrowser>;
  executablePath?(): string;
}

export type LocalPlaywrightLoader = () => Promise<{
  readonly chromium: LocalPlaywrightChromium;
}>;

export interface LocalBrowserLease<TBrowser = LocalPlaywrightBrowser> {
  readonly browser: TBrowser;
  readonly release: () => void;
}

export interface LocalBrowserDriver<TBrowser = LocalPlaywrightBrowser> {
  acquire(): Promise<LocalBrowserLease<TBrowser>>;
  dispose(): Promise<void>;
  /** Fast pure-FS check for whether a local browser binary is installed and reachable (no subprocess). */
  isAvailable?(): boolean;
}

export interface LocalBrowserDiscoveryOptions {
  readonly explicitExecutablePath?: string | undefined;
  readonly playwrightExecutablePath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  /** Optional override for `playwright-core` package root (used for PLAYWRIGHT_BROWSERS_PATH=0 tests). */
  readonly playwrightPackageRoot?: string | undefined;
  /** Optional override for exact Playwright `chromium` revision (defaults to `playwright-core/browsers.json`). */
  readonly playwrightChromiumRevision?: string | undefined;
}

interface PlaywrightCoreBrowserMetadata {
  readonly packageRoot: string | null;
  readonly chromiumRevision: string | null;
}

let cachedPlaywrightMetadata: PlaywrightCoreBrowserMetadata | null = null;

function readPlaywrightCoreBrowserMetadata(): PlaywrightCoreBrowserMetadata {
  if (cachedPlaywrightMetadata) return cachedPlaywrightMetadata;
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve('playwright-core/package.json');
    const packageRoot = dirname(pkgJsonPath);
    let chromiumRevision: string | null = null;
    const browsersJsonPath = join(packageRoot, 'browsers.json');
    if (existsSync(browsersJsonPath)) {
      const parsed = JSON.parse(readFileSync(browsersJsonPath, 'utf8')) as {
        readonly browsers?: ReadonlyArray<{ readonly name?: unknown; readonly revision?: unknown }>;
      };
      const entry = parsed.browsers?.find((item) => item?.name === 'chromium');
      if (typeof entry?.revision === 'string' && entry.revision.trim().length > 0) {
        chromiumRevision = entry.revision.trim();
      }
    }
    cachedPlaywrightMetadata = { packageRoot, chromiumRevision };
  } catch {
    cachedPlaywrightMetadata = { packageRoot: null, chromiumRevision: null };
  }
  return cachedPlaywrightMetadata;
}

function playwrightFullChromiumRelCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'win32') {
    return ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe'];
  }
  if (platform === 'darwin') {
    return [
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    ];
  }
  return ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux-arm64/chrome'];
}

function playwrightHeadlessShellRelCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'win32') {
    return [
      'chrome-win/headless_shell.exe',
      'chrome-headless-shell-win64/chrome-headless-shell.exe',
    ];
  }
  if (platform === 'darwin') {
    return [
      'chrome-mac/headless_shell',
      'chrome-headless-shell-mac-arm64/chrome-headless-shell',
      'chrome-headless-shell-mac-x64/chrome-headless-shell',
    ];
  }
  return [
    'chrome-linux/headless_shell',
    'chrome-headless-shell-linux64/chrome-headless-shell',
    'chrome-headless-shell-linux-arm64/chrome-headless-shell',
  ];
}

function resolvePlaywrightBrowsersCacheRoot(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly pwPath?: string | undefined;
  readonly packageRoot?: string | null | undefined;
  readonly allowOsDefaultFallback: boolean;
}): string | null {
  const envCache = input.env['PLAYWRIGHT_BROWSERS_PATH']?.trim();
  // PLAYWRIGHT_BROWSERS_PATH=0 instructs Playwright to use hermetic `<playwright-core>/.local-browsers`
  // exclusively — never fall through to global OS caches.
  if (envCache === '0') {
    return input.packageRoot ? join(input.packageRoot, '.local-browsers') : null;
  }
  if (envCache) {
    return isAbsolute(envCache)
      ? envCache
      : resolve(input.env['INIT_CWD']?.trim() || process.cwd(), envCache);
  }
  if (input.pwPath) {
    let cursor = dirname(input.pwPath);
    for (let depth = 0; depth < 8; depth += 1) {
      const parent = dirname(cursor);
      const base = cursor.slice(parent.length).replace(/^[/\\]+/, '');
      if (base.startsWith('chromium-') || base.startsWith('chromium_headless_shell-')) {
        return parent;
      }
      if (parent === cursor) break;
      cursor = parent;
    }
    return dirname(dirname(dirname(input.pwPath)));
  }
  if (!input.allowOsDefaultFallback) return null;
  if (input.platform === 'win32') {
    const base =
      input.env['LOCALAPPDATA']?.trim() ||
      (input.env['USERPROFILE']?.trim()
        ? join(input.env['USERPROFILE'].trim(), 'AppData', 'Local')
        : '');
    return base ? join(base, 'ms-playwright') : null;
  }
  if (input.platform === 'darwin') {
    const home = input.env['HOME']?.trim();
    return home ? join(home, 'Library', 'Caches', 'ms-playwright') : null;
  }
  const xdg = input.env['XDG_CACHE_HOME']?.trim();
  const base = xdg || (input.env['HOME']?.trim() ? join(input.env['HOME'].trim(), '.cache') : '');
  return base ? join(base, 'ms-playwright') : null;
}

function findPlaywrightHeadlessShellInCache(
  cacheRoot: string,
  platform: NodeJS.Platform,
  fileExists: (path: string) => boolean,
): string | null {
  const parseShellRevision = (name: string): number => {
    const raw = name.slice('chromium_headless_shell-'.length);
    const num = Number.parseInt(raw, 10);
    return Number.isFinite(num) ? num : -1;
  };
  try {
    if (!existsSync(cacheRoot)) return null;
    const shellDirs = readdirSync(cacheRoot)
      .filter((name) => name.startsWith('chromium_headless_shell-'))
      .sort((a, b) => parseShellRevision(b) - parseShellRevision(a));
    const relCandidates = playwrightHeadlessShellRelCandidates(platform);
    for (const dir of shellDirs) {
      for (const rel of relCandidates) {
        const candidate = join(cacheRoot, dir, rel);
        if (fileExists(candidate)) return candidate;
      }
    }
  } catch {
    // ignore cache scan errors
  }
  return null;
}

export interface LocalBrowserDiscoveryResult {
  readonly path: string;
  readonly source: 'explicit' | 'playwright' | 'system';
  readonly isHeadlessShell?: boolean | undefined;
}

/** Pure-FS candidate list of standard system Chrome/Edge/Chromium/Brave binaries (no shell exec). */
export function listSystemBrowserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    const uniqueRoots = [...new Set(roots)];
    const rels = [
      join('Google', 'Chrome', 'Application', 'chrome.exe'),
      join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join('Chromium', 'Application', 'chrome.exe'),
      join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
    const out: string[] = [];
    for (const rel of rels) {
      for (const root of uniqueRoots) {
        out.push(join(root, rel));
      }
    }
    return out;
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  return [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
}

/**
 * Resolves a local Chromium-compatible binary purely via filesystem checks (no `which`/`where`).
 * Priority (ADR-0104): explicit `AILORA_BROWSER_EXECUTABLE` -> native system Google Chrome /
 * Edge / Chromium (avoids headless-shell TLS/Client-Hints mismatches) -> Playwright full Chromium
 * -> Playwright `chromium_headless_shell` as last resort.
 * If `explicitExecutablePath` is configured but missing on disk, fails closed rather than silently
 * falling back to an unexpected binary.
 */
export function resolveLocalBrowserExecutable(
  options: LocalBrowserDiscoveryOptions = {},
): LocalBrowserDiscoveryResult {
  const fileExists = options.fileExists ?? existsSync;
  const explicit = options.explicitExecutablePath?.trim();
  if (explicit) {
    if (!fileExists(explicit)) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Configured AILORA_BROWSER_EXECUTABLE does not exist: ${explicit}`,
      );
    }
    return {
      path: explicit,
      source: 'explicit',
      isHeadlessShell: /headless_shell|headless-shell/i.test(explicit),
    };
  }
  for (const candidate of listSystemBrowserCandidates(options.platform, options.env)) {
    if (fileExists(candidate)) {
      return { path: candidate, source: 'system', isHeadlessShell: false };
    }
  }
  const pwPath = options.playwrightExecutablePath?.trim();
  if (pwPath && fileExists(pwPath)) {
    return {
      path: pwPath,
      source: 'playwright',
      isHeadlessShell: /headless_shell|headless-shell/i.test(pwPath),
    };
  }
  // Last resort: discover Playwright's `chromium_headless_shell-*` sibling binary (`npx playwright install chromium --only-shell`).
  const plat = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const meta =
    options.playwrightPackageRoot !== undefined
      ? { packageRoot: options.playwrightPackageRoot, chromiumRevision: null }
      : readPlaywrightCoreBrowserMetadata();
  const cacheRoot = resolvePlaywrightBrowsersCacheRoot({
    platform: plat,
    env,
    pwPath,
    packageRoot: meta.packageRoot,
    allowOsDefaultFallback: false,
  });
  if (cacheRoot) {
    const shellCandidate = findPlaywrightHeadlessShellInCache(cacheRoot, plat, fileExists);
    if (shellCandidate) {
      return { path: shellCandidate, source: 'playwright', isHeadlessShell: true };
    }
  }
  throw new AiloraError(
    'ERR_SANDBOX_BROKER_UNAVAILABLE',
    'No local Chromium/Chrome/Edge browser found. Install Google Chrome, run "npx playwright install chromium", or set AILORA_BROWSER_EXECUTABLE / AILORA_BROWSER_CDP_URL.',
  );
}

/**
 * Pure-FS check (zero subprocess spawning) verifying whether a launchable local browser
 * executable (explicit override, native system Chrome/Edge/Chromium, or Playwright's exact
 * current Chromium revision / headless shell in the active Playwright cache) exists on disk.
 */
export function hasLocalBrowserExecutable(options: LocalBrowserDiscoveryOptions = {}): boolean {
  const fileExists = options.fileExists ?? existsSync;
  const explicit = options.explicitExecutablePath?.trim();
  if (explicit) {
    return fileExists(explicit);
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  for (const candidate of listSystemBrowserCandidates(platform, env)) {
    if (fileExists(candidate)) return true;
  }
  const pwPath = options.playwrightExecutablePath?.trim();
  if (pwPath && fileExists(pwPath)) return true;

  const meta = readPlaywrightCoreBrowserMetadata();
  const packageRoot = options.playwrightPackageRoot ?? meta.packageRoot;
  const chromiumRevision = options.playwrightChromiumRevision ?? meta.chromiumRevision;
  const cacheRoot = resolvePlaywrightBrowsersCacheRoot({
    platform,
    env,
    pwPath,
    packageRoot,
    allowOsDefaultFallback: true,
  });
  if (!cacheRoot) return false;

  if (chromiumRevision) {
    for (const rel of playwrightFullChromiumRelCandidates(platform)) {
      if (fileExists(join(cacheRoot, `chromium-${chromiumRevision}`, rel))) return true;
    }
  }
  return findPlaywrightHeadlessShellInCache(cacheRoot, platform, fileExists) !== null;
}

export type LocalBrowserDisplayMode = 'auto' | 'xvfb' | 'headless';

export interface XvfbHandle {
  readonly display: string;
  readonly xauthorityPath: string;
  close(): Promise<void>;
}

export interface XvfbStartOptions {
  readonly executablePath: string;
  readonly width: number;
  readonly height: number;
  readonly colorDepth?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_XVFB_SCREEN = { width: 1920, height: 1080, colorDepth: 24 } as const;
const DEFAULT_XVFB_STARTUP_TIMEOUT_MS = 5_000;
const XVFB_CANDIDATE_PATHS: readonly string[] = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'];

/**
 * Pure-FS lookup for an installed Linux Xvfb binary (no shell exec).
 */
export function resolveXvfbExecutable(
  options: {
    readonly explicitXvfbPath?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly fileExists?: ((path: string) => boolean) | undefined;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return null;
  const fileExists = options.fileExists ?? existsSync;
  const explicit = options.explicitXvfbPath?.trim();
  if (explicit) {
    return fileExists(explicit) ? explicit : null;
  }
  for (const candidate of XVFB_CANDIDATE_PATHS) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

/**
 * Encodes a single `FamilyWild` (`0xffff`) `MIT-MAGIC-COOKIE-1` Xauthority entry so Xvfb
 * and the paired local Chromium process authenticate exclusively over a private cookie even
 * when the display number is dynamically assigned via `-displayfd 1`.
 */
export function buildXauthorityRecord(cookie: Buffer): Buffer {
  const authName = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const buf = Buffer.alloc(10 + authName.length + cookie.length);
  let offset = 0;
  buf.writeUInt16BE(0xffff, offset); // FamilyWild
  offset += 2;
  buf.writeUInt16BE(0, offset); // empty address
  offset += 2;
  buf.writeUInt16BE(0, offset); // empty display number (matches any -displayfd display)
  offset += 2;
  buf.writeUInt16BE(authName.length, offset);
  offset += 2;
  authName.copy(buf, offset);
  offset += authName.length;
  buf.writeUInt16BE(cookie.length, offset);
  offset += 2;
  cookie.copy(buf, offset);
  return buf;
}

/**
 * Spawns an isolated, loopback-free (`-nolisten tcp`) on-demand `Xvfb` display authenticated
 * with a private `0o600` Xauthority cookie inside a `0o700` temp directory (ADR-0105).
 */
export function startLocalXvfb(options: XvfbStartOptions): Promise<XvfbHandle> {
  const colorDepth = options.colorDepth ?? DEFAULT_XVFB_SCREEN.colorDepth;
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_XVFB_STARTUP_TIMEOUT_MS);
  let authDir: string;
  let xauthorityPath: string;
  try {
    authDir = mkdtempSync(join(tmpdir(), 'ailora-xvfb-'));
    try {
      chmodSync(authDir, 0o700);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
    xauthorityPath = join(authDir, 'Xauthority');
    writeFileSync(xauthorityPath, buildXauthorityRecord(randomBytes(16)), { mode: 0o600 });
  } catch (err) {
    try {
      if (authDir!) rmSync(authDir!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
    return Promise.reject(err);
  }

  const childEnv = buildBrowserChildEnv(options.env ?? process.env);
  delete childEnv['DISPLAY'];
  delete childEnv['WAYLAND_DISPLAY'];

  const args = [
    '-displayfd',
    '1',
    '-screen',
    '0',
    `${options.width}x${options.height}x${colorDepth}`,
    '-nolisten',
    'tcp',
    '-auth',
    xauthorityPath,
    '+extension',
    'GLX',
    '+extension',
    'RANDR',
  ];

  return new Promise<XvfbHandle>((resolveStart, rejectStart) => {
    let settled = false;
    let exited = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    let child;
    try {
      child = spawn(options.executablePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
        shell: false,
        detached: false,
      });
    } catch (err) {
      rmSync(authDir, { recursive: true, force: true });
      rejectStart(err);
      return;
    }

    const cleanupAuthDir = (): void => {
      try {
        rmSync(authDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    };

    let closePromise: Promise<void> | null = null;
    const closeHandle = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((resolveClose) => {
        if (exited || child.exitCode !== null || child.signalCode !== null) {
          cleanupAuthDir();
          resolveClose();
          return;
        }
        let finished = false;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(killTimer);
          cleanupAuthDir();
          resolveClose();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, 2_000);
        killTimer.unref?.();
        child.once('exit', finish);
        child.once('error', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      });
      return closePromise;
    };

    const failStart = (message: string, cause?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      cleanupAuthDir();
      rejectStart(new Error(message, cause !== undefined ? { cause } : undefined));
    };

    const startupTimer = setTimeout(() => {
      failStart(`Xvfb did not become ready within ${timeoutMs}ms`);
    }, timeoutMs);
    startupTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString('utf8');
      if (stdoutBuf.length > 256) {
        failStart('Xvfb wrote unexpected stdout output before reporting display number');
        return;
      }
      const nlIndex = stdoutBuf.indexOf('\n');
      if (nlIndex === -1) return;
      const rawDisplay = stdoutBuf.slice(0, nlIndex).trim();
      if (!/^\d{1,5}$/.test(rawDisplay)) {
        failStart(`Xvfb reported invalid display number: "${rawDisplay}"`);
        return;
      }
      const num = Number.parseInt(rawDisplay, 10);
      if (!Number.isInteger(num) || num < 0 || num > 65_535) {
        failStart(`Xvfb display number out of range: "${rawDisplay}"`);
        return;
      }
      settled = true;
      clearTimeout(startupTimer);
      resolveStart({
        display: `:${num}`,
        xauthorityPath,
        close: closeHandle,
      });
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 1024) {
        stderrBuf += chunk.toString('utf8').slice(0, 1024 - stderrBuf.length);
      }
    });

    child.once('error', (err) => {
      exited = true;
      failStart(`Failed to spawn Xvfb (${options.executablePath}): ${err.message}`, err);
    });

    child.once('exit', (code, signal) => {
      exited = true;
      if (!settled) {
        const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 240)}` : '';
        failStart(
          `Xvfb exited before reporting display (code=${String(code)}, signal=${String(signal)})${detail}`,
        );
      } else {
        cleanupAuthDir();
      }
    });
  });
}

export function buildLocalChromiumLaunchArgs(
  proxyPort: number,
  options?: {
    readonly headed?: boolean | undefined;
    readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  },
): string[] {
  const args = [
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-quic',
    '--disable-blink-features=AutomationControlled',
    '--use-gl=angle',
    '--use-angle=swiftshader-webgl',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-crash-reporter',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (options?.headed) {
    const width = options.viewport?.width ?? DEFAULT_XVFB_SCREEN.width;
    const height = options.viewport?.height ?? DEFAULT_XVFB_SCREEN.height;
    args.push(`--window-size=${width},${height}`, '--window-position=0,0');
  }
  return args;
}

export interface LocalPlaywrightBrowserDriverOptions {
  readonly executablePath?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly noSandbox?: boolean | undefined;
  readonly displayMode?: LocalBrowserDisplayMode | undefined;
  readonly xvfbPath?: string | undefined;
  readonly upstreamProxyUrl?: string | undefined;
  readonly loadPlaywright?: LocalPlaywrightLoader | undefined;
  readonly startProxy?:
    ((options?: BrowserSsrfProxyOptions) => Promise<BrowserSsrfProxyHandle>) | undefined;
  readonly startXvfb?: ((options: XvfbStartOptions) => Promise<XvfbHandle>) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly onLog?:
    | ((level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void)
    | undefined;
}

interface ActiveLocalInstance {
  readonly browser: LocalPlaywrightBrowser;
  readonly proxy: BrowserSsrfProxyHandle;
  readonly xvfb: XvfbHandle | null;
  readonly executablePath: string;
  readonly source: 'explicit' | 'playwright' | 'system';
  activeLeases: number;
  closed: boolean;
}

export class LocalPlaywrightBrowserDriver implements LocalBrowserDriver<LocalPlaywrightBrowser> {
  private readonly idleTimeoutMs: number;
  private instance: ActiveLocalInstance | null = null;
  private launchPromise: Promise<ActiveLocalInstance> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private availabilityCache: { readonly available: boolean; readonly checkedAtMs: number } | null =
    null;

  constructor(private readonly options: LocalPlaywrightBrowserDriverOptions = {}) {
    this.idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? 300_000);
  }

  get activeLeaseCount(): number {
    return this.instance && !this.instance.closed ? this.instance.activeLeases : 0;
  }

  get isRunning(): boolean {
    return this.instance !== null && !this.instance.closed;
  }

  isAvailable(): boolean {
    if (this.disposed) return false;
    if (this.isRunning) return true;
    const now = Date.now();
    if (this.availabilityCache && now - this.availabilityCache.checkedAtMs < 15_000) {
      return this.availabilityCache.available;
    }
    const available = hasLocalBrowserExecutable({
      explicitExecutablePath: this.options.executablePath,
      platform: this.options.platform,
      env: this.options.env,
      fileExists: this.options.fileExists,
    });
    this.availabilityCache = { available, checkedAtMs: now };
    return available;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleReclaim(): void {
    this.clearIdleTimer();
    const target = this.instance;
    if (!target || target.closed || target.activeLeases > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.instance !== target || target.closed || target.activeLeases > 0) return;
      this.instance = null;
      void this.closeInstance(target, 'idle_reclaimed');
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async closeInstance(instance: ActiveLocalInstance, reason: string): Promise<void> {
    if (instance.closed) return;
    instance.closed = true;
    await instance.browser.close().catch(() => undefined);
    await instance.proxy.close().catch(() => undefined);
    await instance.xvfb?.close().catch(() => undefined);
    this.options.onLog?.(
      'info',
      { reason, executable: instance.executablePath, source: instance.source },
      'browser.local.stopped',
    );
  }

  private async launchInternal(): Promise<ActiveLocalInstance> {
    const pw = this.options.loadPlaywright
      ? await this.options.loadPlaywright()
      : ((await import('playwright-core')) as unknown as {
          readonly chromium: LocalPlaywrightChromium;
        });

    let pwExecPath: string | undefined;
    try {
      pwExecPath = pw.chromium.executablePath?.();
    } catch {
      pwExecPath = undefined;
    }

    const discovered = resolveLocalBrowserExecutable({
      explicitExecutablePath: this.options.executablePath,
      playwrightExecutablePath: pwExecPath,
      platform: this.options.platform,
      env: this.options.env,
      fileExists: this.options.fileExists,
    });

    if (this.disposed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local browser driver was shut down during launch',
      );
    }
    const startProxy = this.options.startProxy ?? startLocalBrowserSsrfProxy;
    const effectiveEnv = this.options.env ?? process.env;
    const upstreamProxyUrl =
      this.options.upstreamProxyUrl !== undefined
        ? resolveBrowserUpstreamProxyUrl({
            ...effectiveEnv,
            AILORA_BROWSER_PROXY_URL: this.options.upstreamProxyUrl,
          })
        : resolveBrowserUpstreamProxyUrl(effectiveEnv);
    const proxy = await startProxy({
      host: '127.0.0.1',
      port: 0,
      ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
    });
    if (this.disposed) {
      await proxy.close().catch(() => undefined);
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local browser driver was shut down during launch',
      );
    }
    let xvfb: XvfbHandle | null = null;
    const effectivePlatform = this.options.platform ?? process.platform;
    const displayMode: LocalBrowserDisplayMode = this.options.displayMode ?? 'auto';
    if (displayMode === 'xvfb' && effectivePlatform === 'linux' && discovered.isHeadlessShell) {
      await proxy.close().catch(() => undefined);
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'AILORA_BROWSER_DISPLAY_MODE=xvfb requires full Chrome/Chromium, not chromium_headless_shell',
      );
    }
    const wantsXvfb =
      displayMode !== 'headless' && effectivePlatform === 'linux' && !discovered.isHeadlessShell;
    if (wantsXvfb) {
      const xvfbExecutable = resolveXvfbExecutable({
        explicitXvfbPath: this.options.xvfbPath,
        platform: effectivePlatform,
        fileExists: this.options.fileExists,
      });
      if (!xvfbExecutable) {
        if (displayMode === 'xvfb') {
          await proxy.close().catch(() => undefined);
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'AILORA_BROWSER_DISPLAY_MODE=xvfb requires Xvfb, but Xvfb was not found on disk',
          );
        }
      } else {
        const startXvfbFn = this.options.startXvfb ?? startLocalXvfb;
        try {
          xvfb = await startXvfbFn({
            executablePath: xvfbExecutable,
            width: DEFAULT_XVFB_SCREEN.width,
            height: DEFAULT_XVFB_SCREEN.height,
            colorDepth: DEFAULT_XVFB_SCREEN.colorDepth,
            env: this.options.env ?? process.env,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (displayMode === 'xvfb') {
            await proxy.close().catch(() => undefined);
            throw new AiloraError(
              'ERR_SANDBOX_BROKER_UNAVAILABLE',
              `Failed to start Xvfb display for headed browser: ${msg}`,
              { cause: err },
            );
          }
          this.options.onLog?.(
            'warn',
            { executable: xvfbExecutable, error: msg },
            'browser.local.xvfb_fallback',
          );
          xvfb = null;
        }
        if (this.disposed) {
          await xvfb?.close().catch(() => undefined);
          await proxy.close().catch(() => undefined);
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Local browser driver was shut down during launch',
          );
        }
      }
    }

    let browser: LocalPlaywrightBrowser | null = null;
    try {
      const headed = xvfb !== null;
      const args = buildLocalChromiumLaunchArgs(proxy.port, headed ? { headed: true } : undefined);
      const env = buildBrowserChildEnv(this.options.env ?? process.env);
      if (xvfb) {
        delete env['WAYLAND_DISPLAY'];
        env['DISPLAY'] = xvfb.display;
        env['XAUTHORITY'] = xvfb.xauthorityPath;
      }
      browser = await pw.chromium.launch({
        headless: !headed,
        executablePath: discovered.path,
        chromiumSandbox: !(this.options.noSandbox === true),
        ...(discovered.isHeadlessShell ? {} : { ignoreDefaultArgs: ['--enable-automation'] }),
        env,
        proxy: {
          server: `http://127.0.0.1:${proxy.port}`,
          bypass: '<-loopback>',
        },
        args,
      });
    } catch (err) {
      await xvfb?.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const needsSandboxHint =
        effectivePlatform === 'linux' &&
        !this.options.noSandbox &&
        /(?:no-sandbox|zygote|apparmor|userns|sandbox|root without)/i.test(rawMsg);
      const hint = needsSandboxHint
        ? ' (On Ubuntu 24.04 AppArmor or root VPS shells, run as a non-root user or set AILORA_BROWSER_NO_SANDBOX=true)'
        : '';
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Failed to launch local ${xvfb ? 'headed' : 'headless'} browser (${discovered.path}): ${rawMsg}${hint}`,
        { cause: err },
      );
    }

    const created: ActiveLocalInstance = {
      browser,
      proxy,
      xvfb,
      executablePath: discovered.path,
      source: discovered.source,
      activeLeases: 0,
      closed: false,
    };

    if (this.disposed) {
      await this.closeInstance(created, 'disposed_during_launch');
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local browser driver was shut down during launch',
      );
    }

    browser.on?.('disconnected', () => {
      if (this.instance === created) {
        this.instance = null;
        this.clearIdleTimer();
      }
      if (!created.closed) {
        created.closed = true;
        void created.proxy.close().catch(() => undefined);
        void created.xvfb?.close().catch(() => undefined);
        this.options.onLog?.(
          'warn',
          { executable: created.executablePath },
          'browser.local.disconnected',
        );
      }
    });

    this.instance = created;
    this.options.onLog?.(
      'info',
      {
        executable: created.executablePath,
        source: created.source,
        proxy_port: created.proxy.port,
        upstream_proxy: Boolean(upstreamProxyUrl),
        sandbox: !(this.options.noSandbox === true),
        display_mode: created.xvfb ? 'xvfb' : 'headless',
        ...(created.xvfb ? { display: created.xvfb.display } : {}),
      },
      'browser.local.started',
    );
    return created;
  }

  async acquire(): Promise<LocalBrowserLease<LocalPlaywrightBrowser>> {
    if (this.disposed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local browser driver has been shut down',
      );
    }
    this.clearIdleTimer();

    if (
      this.instance &&
      (this.instance.closed || this.instance.browser.isConnected?.() === false)
    ) {
      const stale = this.instance;
      this.instance = null;
      await this.closeInstance(stale, 'stale_disconnected');
    }

    let current = this.instance;
    if (!current) {
      if (!this.launchPromise) {
        this.launchPromise = this.launchInternal().finally(() => {
          this.launchPromise = null;
        });
      }
      current = await this.launchPromise;
    }

    if (this.disposed || current.closed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local browser instance closed before lease acquisition completed',
      );
    }

    current.activeLeases += 1;
    const leasedInstance = current;
    let released = false;
    return {
      browser: leasedInstance.browser,
      release: () => {
        if (released) return;
        released = true;
        leasedInstance.activeLeases = Math.max(0, leasedInstance.activeLeases - 1);
        if (
          this.instance === leasedInstance &&
          !leasedInstance.closed &&
          leasedInstance.activeLeases === 0 &&
          !this.disposed
        ) {
          this.scheduleIdleReclaim();
        }
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const pending = this.launchPromise;
    if (pending) {
      await pending.catch(() => undefined);
    }
    const current = this.instance;
    this.instance = null;
    if (current) {
      current.activeLeases = 0;
      await this.closeInstance(current, 'shutdown');
    }
  }
}
