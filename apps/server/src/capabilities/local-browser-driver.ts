/**
 * On-demand local Playwright browser driver for zero-Docker deployments (ADR-0092).
 *
 * Launches a local headless Chromium/Chrome/Edge instance over Playwright's anonymous stdio
 * pipe (no exposed TCP 9222 port), keeps Chromium's OS sandbox enabled by default, passes a
 * sanitized child environment, routes all network traffic through an in-process loopback
 * DNS-pinned SSRF proxy (`browser-ssrf-proxy.ts`), serializes concurrent launches via
 * single-flight, and automatically reclaims both Chromium and the proxy after idle timeout.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import { buildBrowserChildEnv } from '../config/child-env.js';
import {
  resolveHostHttpProxyUrl,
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

export function buildLocalChromiumLaunchArgs(proxyPort: number): string[] {
  return [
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
}

export interface LocalPlaywrightBrowserDriverOptions {
  readonly executablePath?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly noSandbox?: boolean | undefined;
  readonly loadPlaywright?: LocalPlaywrightLoader | undefined;
  readonly startProxy?:
    ((options?: BrowserSsrfProxyOptions) => Promise<BrowserSsrfProxyHandle>) | undefined;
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
    const upstreamProxyUrl = resolveHostHttpProxyUrl(this.options.env ?? process.env);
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
    let browser: LocalPlaywrightBrowser | null = null;
    try {
      const args = buildLocalChromiumLaunchArgs(proxy.port);
      const env = buildBrowserChildEnv(this.options.env ?? process.env);
      browser = await pw.chromium.launch({
        headless: true,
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
      await proxy.close().catch(() => undefined);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const needsSandboxHint =
        (this.options.platform ?? process.platform) === 'linux' &&
        !this.options.noSandbox &&
        /(?:no-sandbox|zygote|apparmor|userns|sandbox|root without)/i.test(rawMsg);
      const hint = needsSandboxHint
        ? ' (On Ubuntu 24.04 AppArmor or root VPS shells, run as a non-root user or set AILORA_BROWSER_NO_SANDBOX=true)'
        : '';
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Failed to launch local headless browser (${discovered.path}): ${rawMsg}${hint}`,
        { cause: err },
      );
    }

    const created: ActiveLocalInstance = {
      browser,
      proxy,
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
        sandbox: !(this.options.noSandbox === true),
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
