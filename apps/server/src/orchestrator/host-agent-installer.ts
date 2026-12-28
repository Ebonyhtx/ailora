import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { AiloraError, HostAgentInstallJobSchema, type HostAgentInstallJob } from '@ailora/protocol';
import { resolveHostHttpProxyUrl } from '../capabilities/browser-ssrf-proxy.js';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { resolveHostExecutableOnPath } from './host-agent-detect.js';
import {
  findKnownExternalAgentSpec,
  resolveHostAgentToolsRoot,
  terminateChildProcessTree,
} from './host-agent-paths.js';

const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const MAX_LOG_TAIL_CHARS = 3000;
const AGY_RELEASE_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const AGY_ALLOWED_DOWNLOAD_HOSTS = new Set([
  'storage.googleapis.com',
  'antigravity.google',
  'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
]);
const AGY_MAX_MANIFEST_BYTES = 256 * 1024;
const AGY_MAX_BINARY_BYTES = 256 * 1024 * 1024;
const AGY_MAX_REDIRECTS = 3;
const AGY_SHA512_RE = /^[0-9a-f]{128}$/i;
const AGY_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;

class NativeInstallError extends Error {
  constructor(
    readonly jobErrorCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'NativeInstallError';
  }
}

export interface HostAgentInstallSpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface HostAgentDownloadInput {
  readonly url: string;
  readonly destPath?: string | undefined;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}

export interface HostAgentInstallerOptions {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: NodeJS.Architecture | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onCompleted?: ((agentId: string) => void) | undefined;
  readonly spawnInstall?: ((input: HostAgentInstallSpawnInput) => ChildProcess) | undefined;
  /** Test seam for deterministic offline download + checksum testing (returns UTF-8 text or writes `destPath` and returns SHA-512 hex). */
  readonly downloadReleaseAsset?:
    | ((
        input: HostAgentDownloadInput,
      ) => Promise<{ readonly text?: string; readonly sha512?: string }>)
    | undefined;
  readonly isMuslLinux?: (() => boolean) | undefined;
}

interface InternalInstallJob {
  jobId: string;
  agentId: string;
  status: 'running' | 'completed' | 'failed';
  packages: readonly string[];
  startedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  rawLogTail: string;
  logTail: string;
  child: ChildProcess | null;
  abortController: AbortController | null;
  activePromise: Promise<void> | null;
  timer: NodeJS.Timeout | null;
  detachLogListeners: (() => void) | null;
}

function stripAnsiPreserveNewlines(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 27 && input[i + 1] === '[') {
      i += 2;
      while (i < input.length) {
        const c = input.charCodeAt(i);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) break;
        i += 1;
      }
      continue;
    }
    if (code === 10 || code === 9) {
      out += input[i]!;
      continue;
    }
    if (code === 13) {
      if (input.charCodeAt(i + 1) !== 10) out += '\n';
      continue;
    }
    if (code < 32 || code === 127) {
      out += ' ';
      continue;
    }
    out += input[i]!;
  }
  return out;
}

function scrubLogText(chunk: string): string {
  return stripAnsiPreserveNewlines(chunk)
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/]+@/g, '$1[redacted]@')
    .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{16,}|npm_[a-zA-Z0-9]{16,})/g, '[redacted]');
}

const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
// Only packages verified to ship native binary installers via npm `postinstall` are permitted
// to run lifecycle scripts; all other packages install with `--ignore-scripts` (ADR-0111).
const PACKAGES_REQUIRING_POSTINSTALL = new Set(['@anthropic-ai/claude-code', 'opencode-ai']);

function resolveValidatedNpmRegistry(baseEnv: NodeJS.ProcessEnv): string {
  const raw = baseEnv['AILORA_NPM_REGISTRY']?.trim();
  if (!raw) return DEFAULT_NPM_REGISTRY;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Fall back to default official registry on invalid operator override.
  }
  return DEFAULT_NPM_REGISTRY;
}

function buildInstallerEnv(baseEnv: NodeJS.ProcessEnv, toolsRoot: string): Record<string, string> {
  const sanitized = buildWorkerChildEnv(baseEnv);
  // Allow operator-configured network proxy settings for package downloads without exposing
  // any Ailora secrets, tokens, vault keys, or arbitrary inherited npm_config_registry overrides.
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
  ]) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      sanitized[key] = value;
    }
  }
  const npmCacheDir = join(toolsRoot, '.npm-cache');
  const npmHomeDir = join(toolsRoot, '.home');
  mkdirSync(npmCacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(npmHomeDir, { recursive: true, mode: 0o700 });
  sanitized['npm_config_cache'] = npmCacheDir;
  sanitized['npm_config_userconfig'] = join(npmHomeDir, '.npmrc');
  sanitized['HOME'] = npmHomeDir;
  sanitized['CI'] = '1';
  sanitized['NO_COLOR'] = '1';
  return sanitized;
}

function toPublicJob(job: InternalInstallJob): HostAgentInstallJob {
  return HostAgentInstallJobSchema.parse({
    job_id: job.jobId,
    agent_id: job.agentId,
    status: job.status,
    packages: [...job.packages],
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    error_code: job.errorCode,
    error_message: job.errorMessage,
    log_tail: job.logTail,
  });
}

export function resolveAgyReleasePlatform(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): string | null {
  const normalizedArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  if (!normalizedArch) return null;
  if (platform === 'linux') return `linux_${normalizedArch}`;
  if (platform === 'darwin') return `darwin_${normalizedArch}`;
  if (platform === 'win32') return `windows_${normalizedArch}`;
  return null;
}

function defaultIsMuslLinux(): boolean {
  return existsSync('/lib/libc.musl-x86_64.so.1') || existsSync('/lib/libc.musl-aarch64.so.1');
}

export function assertAllowedAgyUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'Release URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'Release URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'Release URL must not contain credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new NativeInstallError(
      'ERR_INSTALL_FAILED',
      'Release URL must use the default HTTPS port',
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!AGY_ALLOWED_DOWNLOAD_HOSTS.has(host)) {
    throw new NativeInstallError(
      'ERR_INSTALL_FAILED',
      `Release download host "${host}" is not in the pinned official allowlist`,
    );
  }
  return parsed;
}

export function parseAgyReleaseManifest(rawJson: string): {
  readonly version: string;
  readonly url: URL;
  readonly sha512: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'AGY CLI release manifest is invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'AGY CLI release manifest is invalid');
  }
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj['version'] === 'string' ? obj['version'].trim() : '';
  const urlStr = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
  const sha512 = typeof obj['sha512'] === 'string' ? obj['sha512'].trim().toLowerCase() : '';
  if (!AGY_VERSION_RE.test(version)) {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'AGY CLI manifest version is invalid');
  }
  if (!AGY_SHA512_RE.test(sha512)) {
    throw new NativeInstallError('ERR_INSTALL_FAILED', 'AGY CLI manifest SHA-512 is invalid');
  }
  const url = assertAllowedAgyUrl(urlStr);
  return { version, url, sha512 };
}

function shouldBypassProxyForHost(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env['NO_PROXY'] ?? env['no_proxy'] ?? '';
  if (!raw.trim()) return false;
  const host = hostname.toLowerCase();
  for (const token of raw.split(',')) {
    const entry = token.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const clean = entry.replace(/^\[|\]$/g, '').split(':')[0] ?? '';
    if (!clean) continue;
    if (clean.startsWith('.')) {
      if (host === clean.slice(1) || host.endsWith(clean)) return true;
    } else if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

function safeDecodeProxyCred(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function openProxiedTlsSocket(
  proxyUrlStr: string,
  targetUrl: URL,
  signal: AbortSignal,
  tlsOptions?: { readonly rejectUnauthorized?: boolean | undefined },
): Promise<import('node:tls').TLSSocket> {
  return new Promise((resolveSocket, rejectSocket) => {
    if (signal.aborted) {
      rejectSocket(new NativeInstallError('ERR_ABORTED', 'Download aborted'));
      return;
    }
    let proxyUrl: URL;
    try {
      proxyUrl = new URL(proxyUrlStr);
    } catch {
      rejectSocket(new NativeInstallError('ERR_INSTALL_FAILED', 'Invalid HTTP proxy URL'));
      return;
    }
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
    const targetAuthority = `${targetUrl.hostname}:${targetPort}`;
    const headers: Record<string, string> = { Host: targetAuthority };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = `${safeDecodeProxyCred(proxyUrl.username)}:${safeDecodeProxyCred(proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
    }
    const proxyPort = proxyUrl.port
      ? Number(proxyUrl.port)
      : proxyUrl.protocol === 'https:'
        ? 443
        : 80;
    const reqFn = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const connectReq = reqFn({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: targetAuthority,
      headers,
    });
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      connectReq.off('close', onConnectClose);
      connectReq.destroy();
      rejectSocket(new NativeInstallError('ERR_ABORTED', 'Download aborted'));
    };
    const onConnectError = (err: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      connectReq.off('close', onConnectClose);
      rejectSocket(err);
    };
    const onConnectClose = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      rejectSocket(
        new NativeInstallError('ERR_INSTALL_FAILED', 'Proxy CONNECT closed unexpectedly'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    // Keep persistent 'error' listener attached across destroy() so aborted CONNECT never crashes Node.
    connectReq.on('error', onConnectError);
    connectReq.once('close', onConnectClose);
    connectReq.once('connect', (res, socket, head) => {
      // Detach only 'close': Node emits 'close' on the CONNECT request as soon as the upgraded
      // socket detaches while the TLS handshake is still in progress; keep onConnectError attached.
      connectReq.off('close', onConnectClose);
      signal.removeEventListener('abort', onAbort);
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        settled = true;
        socket.destroy();
        rejectSocket(
          new NativeInstallError(
            'ERR_INSTALL_FAILED',
            `Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`,
          ),
        );
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tlsConnect({
        socket,
        servername: targetUrl.hostname,
        rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
      });
      const onTlsAbort = (): void => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        rejectSocket(new NativeInstallError('ERR_ABORTED', 'Download aborted'));
      };
      signal.addEventListener('abort', onTlsAbort, { once: true });
      tlsSocket.on('error', (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onTlsAbort);
        tlsSocket.destroy();
        rejectSocket(err);
      });
      tlsSocket.once('close', () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onTlsAbort);
        rejectSocket(
          new NativeInstallError('ERR_INSTALL_FAILED', 'TLS handshake closed before completion'),
        );
      });
      tlsSocket.once('secureConnect', () => {
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onTlsAbort);
        resolveSocket(tlsSocket);
      });
    });
    connectReq.end();
  });
}

async function downloadAgyAsset(
  input: HostAgentDownloadInput,
  env: NodeJS.ProcessEnv,
  redirectsRemaining = AGY_MAX_REDIRECTS,
): Promise<{ readonly text?: string; readonly sha512?: string }> {
  const targetUrl = assertAllowedAgyUrl(input.url);
  if (input.signal.aborted) {
    throw new NativeInstallError('ERR_ABORTED', 'Download aborted');
  }
  const upstreamProxy = resolveHostHttpProxyUrl(env);
  const useProxy = Boolean(upstreamProxy) && !shouldBypassProxyForHost(targetUrl.hostname, env);
  let proxiedSocket: import('node:tls').TLSSocket | undefined;
  if (useProxy && upstreamProxy) {
    proxiedSocket = await openProxiedTlsSocket(upstreamProxy, targetUrl, input.signal);
    if (input.signal.aborted) {
      proxiedSocket.destroy();
      throw new NativeInstallError('ERR_ABORTED', 'Download aborted');
    }
  }

  return await new Promise<{ readonly text?: string; readonly sha512?: string }>(
    (resolveDone, rejectDone) => {
      let settled = false;
      let fileStream: ReturnType<typeof createWriteStream> | null = null;
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        input.signal.removeEventListener('abort', onAbort);
        fileStream?.destroy();
        req.destroy();
        proxiedSocket?.destroy();
        rejectDone(err);
      };
      const succeed = (result: { readonly text?: string; readonly sha512?: string }): void => {
        if (settled) return;
        settled = true;
        input.signal.removeEventListener('abort', onAbort);
        proxiedSocket?.destroy();
        resolveDone(result);
      };

      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: targetUrl.hostname,
          port: 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: {
            'User-Agent': 'Ailora-HostAgentInstaller/1.0',
            Accept: input.destPath ? 'application/octet-stream,*/*' : 'application/json',
          },
          ...(proxiedSocket ? { createConnection: () => proxiedSocket } : {}),
        },
        (res) => {
          if (settled) {
            res.destroy();
            return;
          }
          res.on('error', fail);
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsRemaining <= 0) {
              fail(
                new NativeInstallError('ERR_INSTALL_FAILED', 'Too many release download redirects'),
              );
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(res.headers.location, targetUrl).toString();
            } catch {
              fail(new NativeInstallError('ERR_INSTALL_FAILED', 'Invalid redirect location'));
              return;
            }
            if (settled) return;
            settled = true;
            input.signal.removeEventListener('abort', onAbort);
            req.destroy();
            proxiedSocket?.destroy();
            void downloadAgyAsset({ ...input, url: nextUrl }, env, redirectsRemaining - 1).then(
              resolveDone,
              rejectDone,
            );
            return;
          }
          if (status !== 200) {
            res.resume();
            fail(
              new NativeInstallError(
                'ERR_INSTALL_FAILED',
                `Official release server returned HTTP ${status}`,
              ),
            );
            return;
          }

          let totalBytes = 0;
          res.once('close', () => {
            if (!settled && !res.complete) {
              fail(
                new NativeInstallError(
                  'ERR_INSTALL_FAILED',
                  'Download connection closed unexpectedly',
                ),
              );
            }
          });
          if (input.destPath) {
            const hasher = createHash('sha512');
            fileStream = createWriteStream(input.destPath, { mode: 0o600 });
            fileStream.on('error', fail);
            res.on('data', (chunk: Buffer) => {
              if (settled) return;
              totalBytes += chunk.length;
              if (totalBytes > input.maxBytes) {
                res.destroy();
                fail(
                  new NativeInstallError(
                    'ERR_INSTALL_FAILED',
                    'Release download exceeded maximum allowed size',
                  ),
                );
                return;
              }
              hasher.update(chunk);
              if (fileStream && !fileStream.destroyed && !fileStream.write(chunk)) {
                res.pause();
                fileStream.once('drain', () => {
                  if (!settled) res.resume();
                });
              }
            });
            res.once('end', () => {
              if (settled || !fileStream) return;
              fileStream.end(() => {
                succeed({ sha512: hasher.digest('hex') });
              });
            });
            return;
          }

          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > input.maxBytes) {
              res.destroy();
              fail(
                new NativeInstallError(
                  'ERR_INSTALL_FAILED',
                  'Release manifest exceeded maximum allowed size',
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.once('end', () => {
            if (settled) return;
            succeed({ text: Buffer.concat(chunks).toString('utf8') });
          });
        },
      );

      const onAbort = (): void => {
        fail(new NativeInstallError('ERR_ABORTED', 'Download aborted'));
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', fail);
      req.end();
    },
  );
}

/**
 * ADR-0102 approval-gated 1-click official CLI installer.
 * Resolves targets exclusively from the closed `KNOWN_EXTERNAL_AGENT_CLIS` catalog
 * and installs into `<dataDir>/host-agent-tools` without `sudo`, `shell: true`, or global writes.
 */
export class HostAgentInstaller {
  private readonly dataDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly arch: NodeJS.Architecture;
  private readonly timeoutMs: number;
  private readonly onCompleted: ((agentId: string) => void) | undefined;
  private readonly spawnInstall: ((input: HostAgentInstallSpawnInput) => ChildProcess) | undefined;
  private readonly downloadReleaseAsset:
    | ((
        input: HostAgentDownloadInput,
      ) => Promise<{ readonly text?: string; readonly sha512?: string }>)
    | undefined;
  private readonly isMuslLinux: () => boolean;
  private readonly jobs = new Map<string, InternalInstallJob>();

  constructor(options: HostAgentInstallerOptions) {
    this.dataDir = options.dataDir;
    this.baseEnv = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.timeoutMs = Math.max(
      5_000,
      Math.min(300_000, options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS),
    );
    this.onCompleted = options.onCompleted;
    this.spawnInstall = options.spawnInstall;
    this.downloadReleaseAsset = options.downloadReleaseAsset;
    this.isMuslLinux = options.isMuslLinux ?? defaultIsMuslLinux;
  }

  getStatus(agentId: string): HostAgentInstallJob | null {
    const job = this.jobs.get(agentId.trim().toLowerCase());
    return job ? toPublicJob(job) : null;
  }

  listJobs(): HostAgentInstallJob[] {
    return [...this.jobs.values()].map(toPublicJob);
  }

  startInstall(
    agentId: string,
    input: { readonly confirmed: true; readonly bridgeOnly?: boolean | undefined },
  ): HostAgentInstallJob {
    if (input.confirmed !== true) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Explicit user confirmation is required before install',
      );
    }
    const spec = findKnownExternalAgentSpec(agentId);
    if (!spec) {
      throw new AiloraError('ERR_NOT_FOUND', `Unknown external agent "${agentId}"`);
    }
    if (!spec.auto_installable) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `${spec.display_name} does not support 1-click installation`,
      );
    }

    const key = spec.id.toLowerCase();
    const existing = this.jobs.get(key);
    if (existing && existing.status === 'running') {
      throw new AiloraError('ERR_CONFLICT', `${spec.display_name} is already installing`, {
        httpStatus: 409,
        retryable: true,
      });
    }
    // Enforce single active install across the shared `<dataDir>/host-agent-tools` prefix so
    // parallel installations cannot corrupt package.json/lockfile or hit Windows EBUSY locks.
    const activeOther = [...this.jobs.values()].find((job) => job.status === 'running');
    if (activeOther) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Another CLI installation (${activeOther.agentId}) is already in progress`,
        { httpStatus: 409, retryable: true },
      );
    }

    if (spec.install_kind === 'agy_release') {
      return this.startAgyReleaseInstall(spec.id, key);
    }

    if (spec.npm_packages.length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `${spec.display_name} does not support 1-click npm installation`,
      );
    }
    const packages =
      input.bridgeOnly && spec.bridge_npm_packages.length > 0
        ? spec.bridge_npm_packages
        : spec.npm_packages;

    const toolsRoot = resolveHostAgentToolsRoot(this.dataDir);
    mkdirSync(toolsRoot, { recursive: true, mode: 0o700 });
    const pkgJsonPath = join(toolsRoot, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      writeFileSync(
        pkgJsonPath,
        `${JSON.stringify({ name: 'ailora-host-agent-tools', private: true }, null, 2)}\n`,
        'utf8',
      );
    }

    let execCommand = 'npm';
    let execPrefixArgs: readonly string[] = [];
    if (!this.spawnInstall) {
      const npmBin = resolveHostExecutableOnPath('npm', this.baseEnv, this.platform);
      if (!npmBin) {
        throw new AiloraError(
          'ERR_RUNNER_UNAVAILABLE',
          'npm is not available on PATH for 1-click CLI installation',
          { httpStatus: 503, retryable: false },
        );
      }
      execCommand = npmBin.execCommand;
      execPrefixArgs = npmBin.execPrefixArgs;
    }

    const needsPostinstall = packages.some((pkg) => PACKAGES_REQUIRING_POSTINSTALL.has(pkg));
    const registryUrl = resolveValidatedNpmRegistry(this.baseEnv);
    const args = [
      ...execPrefixArgs,
      'install',
      '--prefix',
      toolsRoot,
      '--registry',
      registryUrl,
      '--no-audit',
      '--no-fund',
      ...(needsPostinstall ? [] : ['--ignore-scripts']),
      '--loglevel=warn',
      ...packages,
    ];
    const installEnv = buildInstallerEnv(this.baseEnv, toolsRoot);

    // Spawn child BEFORE inserting job into this.jobs so synchronous spawn errors never leave
    // a permanent ghost running job that deadlocks subsequent installs.
    const child = this.spawnInstall
      ? this.spawnInstall({ command: execCommand, args, cwd: toolsRoot, env: installEnv })
      : spawn(execCommand, args, {
          cwd: toolsRoot,
          env: installEnv,
          shell: false,
          windowsHide: true,
          detached: this.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });

    const job: InternalInstallJob = {
      jobId: `inst_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      agentId: spec.id,
      status: 'running',
      packages: [...packages],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      rawLogTail: '',
      logTail: '',
      child,
      abortController: null,
      activePromise: null,
      timer: null,
      detachLogListeners: null,
    };
    this.jobs.set(key, job);

    const appendLog = (chunk: Buffer | string): void => {
      if (job.status !== 'running') return;
      const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      // Buffer raw output in memory (never serialized) and scrub the rolling window so secrets
      // split before OR after the minimum regex length can never leak trailing characters.
      job.rawLogTail = `${job.rawLogTail}${raw}`.slice(-(MAX_LOG_TAIL_CHARS * 2));
      job.logTail = scrubLogText(job.rawLogTail).slice(-MAX_LOG_TAIL_CHARS);
    };
    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);
    job.detachLogListeners = () => {
      child.stdout?.off('data', appendLog);
      child.stderr?.off('data', appendLog);
    };

    const finalize = (
      nextStatus: 'completed' | 'failed',
      errorCode: string | null,
      errorMessage: string | null,
    ): void => {
      if (job.status !== 'running') return;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      job.status = nextStatus;
      job.finishedAt = new Date().toISOString();
      job.errorCode = errorCode;
      job.errorMessage = errorMessage ? errorMessage.slice(0, 400) : null;
      job.detachLogListeners?.();
      job.detachLogListeners = null;
      job.rawLogTail = '';
      job.child = null;
      this.onCompleted?.(spec.id);
    };

    job.timer = setTimeout(() => {
      void terminateChildProcessTree(child, this.platform);
      finalize('failed', 'ERR_TIMEOUT', 'CLI installation timed out');
    }, this.timeoutMs);
    job.timer.unref?.();

    child.once('error', (err) => {
      finalize('failed', 'ERR_INSTALL_SPAWN', err.message || 'Failed to launch npm installer');
    });
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finalize('completed', null, null);
      } else {
        finalize(
          'failed',
          'ERR_INSTALL_FAILED',
          `Installer exited with code=${code ?? 'null'} signal=${signal ?? 'null'}`,
        );
      }
    });

    return toPublicJob(job);
  }

  private startAgyReleaseInstall(agentId: string, key: string): HostAgentInstallJob {
    const releasePlatform = resolveAgyReleasePlatform(this.platform, this.arch);
    if (!releasePlatform) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `AGY CLI does not provide an official binary for ${this.platform}/${this.arch}`,
        { httpStatus: 400, retryable: false },
      );
    }
    if (this.platform === 'linux' && this.isMuslLinux()) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'AGY CLI requires a glibc-based Linux distribution (musl is not supported)',
        { httpStatus: 400, retryable: false },
      );
    }

    const toolsRoot = resolveHostAgentToolsRoot(this.dataDir);
    mkdirSync(toolsRoot, { recursive: true, mode: 0o700 });
    const binDir = join(toolsRoot, 'bin');
    mkdirSync(binDir, { recursive: true, mode: 0o700 });

    const abortController = new AbortController();
    const job: InternalInstallJob = {
      jobId: `inst_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      agentId,
      status: 'running',
      packages: ['agy-cli'],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      rawLogTail: '',
      logTail: '',
      child: null,
      abortController,
      activePromise: null,
      timer: null,
      detachLogListeners: null,
    };
    this.jobs.set(key, job);

    const appendLog = (chunk: Buffer | string): void => {
      if (job.status !== 'running') return;
      const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      job.rawLogTail = `${job.rawLogTail}${raw}`.slice(-(MAX_LOG_TAIL_CHARS * 2));
      job.logTail = scrubLogText(job.rawLogTail).slice(-MAX_LOG_TAIL_CHARS);
    };

    const finalize = (
      nextStatus: 'completed' | 'failed',
      errorCode: string | null,
      errorMessage: string | null,
    ): void => {
      if (job.status !== 'running') return;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      job.status = nextStatus;
      job.finishedAt = new Date().toISOString();
      job.errorCode = errorCode;
      job.errorMessage = errorMessage ? errorMessage.slice(0, 400) : null;
      job.detachLogListeners?.();
      job.detachLogListeners = null;
      job.rawLogTail = '';
      job.child = null;
      job.abortController = null;
      this.onCompleted?.(agentId);
    };

    job.timer = setTimeout(() => {
      abortController.abort();
      if (job.child) void terminateChildProcessTree(job.child, this.platform);
      finalize('failed', 'ERR_TIMEOUT', 'CLI installation timed out');
    }, this.timeoutMs);
    job.timer.unref?.();

    const download =
      this.downloadReleaseAsset ??
      ((dlInput: HostAgentDownloadInput) => downloadAgyAsset(dlInput, this.baseEnv));
    const installEnv = buildInstallerEnv(this.baseEnv, toolsRoot);

    const runWorkflow = async (): Promise<void> => {
      const stagingDir = join(toolsRoot, '.staging', job.jobId);
      let tempTargetPath: string | null = null;
      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        const manifestUrl = `${AGY_RELEASE_MANIFEST_BASE}/${releasePlatform}.json`;
        appendLog(`Querying official AGY CLI manifest (${releasePlatform})...\n`);
        const manifestRes = await download({
          url: manifestUrl,
          maxBytes: AGY_MAX_MANIFEST_BYTES,
          signal: abortController.signal,
        });
        const manifest = parseAgyReleaseManifest(manifestRes.text ?? '');
        if (abortController.signal.aborted || job.status !== 'running') return;
        appendLog(`Resolved AGY CLI v${manifest.version}\n`);

        const isTarGz = manifest.url.pathname.toLowerCase().endsWith('.tar.gz');
        const payloadPath = join(
          stagingDir,
          isTarGz ? 'agy.tar.gz' : this.platform === 'win32' ? 'agy.exe' : 'agy',
        );
        appendLog(`Downloading official release package...\n`);
        const dlRes = await download({
          url: manifest.url.toString(),
          destPath: payloadPath,
          maxBytes: AGY_MAX_BINARY_BYTES,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || job.status !== 'running') return;
        const actualSha = (dlRes.sha512 ?? '').trim().toLowerCase();
        if (
          !AGY_SHA512_RE.test(actualSha) ||
          !timingSafeEqual(Buffer.from(actualSha, 'hex'), Buffer.from(manifest.sha512, 'hex'))
        ) {
          throw new NativeInstallError(
            'ERR_CHECKSUM_MISMATCH',
            'SHA-512 checksum verification failed for AGY CLI package',
          );
        }
        appendLog(`SHA-512 checksum verified.\n`);

        let binarySourcePath = payloadPath;
        if (isTarGz) {
          if (abortController.signal.aborted || job.status !== 'running') return;
          const extractDir = join(stagingDir, 'extract');
          mkdirSync(extractDir, { recursive: true, mode: 0o700 });
          appendLog(`Extracting binary archive...\n`);
          await this.extractAgyTarball(
            payloadPath,
            extractDir,
            installEnv,
            job,
            abortController.signal,
            appendLog,
          );
          const extracted = join(extractDir, 'antigravity');
          if (!existsSync(extracted)) {
            throw new NativeInstallError(
              'ERR_INSTALL_FAILED',
              'Extracted AGY CLI archive did not contain the expected binary',
            );
          }
          const st = lstatSync(extracted);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new NativeInstallError(
              'ERR_INSTALL_FAILED',
              'Extracted AGY CLI entry is not a regular file',
            );
          }
          binarySourcePath = extracted;
        }

        if (abortController.signal.aborted || job.status !== 'running') return;
        const finalName = this.platform === 'win32' ? 'agy.exe' : 'agy';
        const finalPath = join(binDir, finalName);
        tempTargetPath = join(binDir, `.${finalName}.${job.jobId}.tmp`);
        copyFileSync(binarySourcePath, tempTargetPath);
        if (this.platform !== 'win32') {
          chmodSync(tempTargetPath, 0o755);
        }
        renameSync(tempTargetPath, finalPath);
        tempTargetPath = null;
        appendLog(`Installed AGY CLI v${manifest.version} to ${finalPath}\n`);
        finalize('completed', null, null);
      } catch (err) {
        if (tempTargetPath) {
          try {
            rmSync(tempTargetPath, { force: true });
          } catch {
            // ignore cleanup error
          }
        }
        const code =
          err instanceof NativeInstallError
            ? err.jobErrorCode
            : err instanceof AiloraError
              ? err.code
              : 'ERR_INSTALL_FAILED';
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(`Error: ${msg}\n`);
        finalize('failed', code, msg);
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      }
    };

    job.activePromise = runWorkflow();
    return toPublicJob(job);
  }

  private extractAgyTarball(
    archivePath: string,
    extractDir: string,
    installEnv: Readonly<Record<string, string>>,
    job: InternalInstallJob,
    signal: AbortSignal,
    appendLog: (chunk: Buffer | string) => void,
  ): Promise<void> {
    if (signal.aborted || job.status !== 'running') {
      return Promise.reject(new NativeInstallError('ERR_ABORTED', 'Extraction aborted'));
    }
    let tarCommand = 'tar';
    let tarPrefixArgs: readonly string[] = [];
    if (!this.spawnInstall) {
      const tarBin = resolveHostExecutableOnPath('tar', this.baseEnv, this.platform);
      if (!tarBin) {
        return Promise.reject(
          new AiloraError(
            'ERR_RUNNER_UNAVAILABLE',
            'tar is not available on PATH to extract AGY CLI',
          ),
        );
      }
      tarCommand = tarBin.execCommand;
      tarPrefixArgs = tarBin.execPrefixArgs;
    }
    const args = [...tarPrefixArgs, '-xzf', archivePath, '-C', extractDir, 'antigravity'];
    return new Promise((resolveExtract, rejectExtract) => {
      if (signal.aborted || job.status !== 'running') {
        rejectExtract(new NativeInstallError('ERR_ABORTED', 'Extraction aborted'));
        return;
      }
      let settled = false;
      let child: ChildProcess | null = null;
      const onAbort = (): void => {
        if (child) void terminateChildProcessTree(child, this.platform);
        done(new NativeInstallError('ERR_ABORTED', 'Extraction aborted'));
      };
      const done = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        job.detachLogListeners?.();
        job.detachLogListeners = null;
        job.child = null;
        if (err) rejectExtract(err);
        else resolveExtract();
      };
      child = this.spawnInstall
        ? this.spawnInstall({ command: tarCommand, args, cwd: extractDir, env: installEnv })
        : spawn(tarCommand, args, {
            cwd: extractDir,
            env: installEnv,
            shell: false,
            windowsHide: true,
            detached: this.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
      job.child = child;
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', appendLog);
      child.stderr?.on('data', appendLog);
      job.detachLogListeners = () => {
        child?.stdout?.off('data', appendLog);
        child?.stderr?.off('data', appendLog);
      };
      child.once('error', (err) => {
        done(new NativeInstallError('ERR_INSTALL_SPAWN', err.message || 'Failed to launch tar'));
      });
      child.once('exit', (code, signalCode) => {
        if (code === 0) done();
        else {
          done(
            new NativeInstallError(
              'ERR_INSTALL_FAILED',
              `tar exited with code=${code ?? 'null'} signal=${signalCode ?? 'null'}`,
            ),
          );
        }
      });
    });
  }

  async shutdown(): Promise<void> {
    const running = [...this.jobs.values()].filter((job) => job.status === 'running');
    await Promise.all(
      running.map(async (job) => {
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        const abort = job.abortController;
        job.abortController = null;
        const child = job.child;
        job.child = null;
        const activePromise = job.activePromise;
        job.activePromise = null;
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = 'ERR_SHUTDOWN';
        job.errorMessage = 'Server shut down during installation';
        job.detachLogListeners?.();
        job.detachLogListeners = null;
        job.rawLogTail = '';
        abort?.abort();
        if (child) {
          await terminateChildProcessTree(child, this.platform);
        }
        if (activePromise) {
          await activePromise.catch(() => undefined);
        }
      }),
    );
  }
}
