import { execFile, spawn } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import {
  AiloraError,
  BrokerExecRequestSchema,
  BrokerJobStartRequestSchema,
  DEFAULT_SANDBOX_IMAGE,
  resolveBrokerExecRequest,
  resolveBrokerJobStartRequest,
  type BrokerBrowserStateResponse,
  type BrokerDegradedReason,
  type BrokerExecRequest,
  type BrokerExecResponse,
  type BrokerHealthResponse,
  type BrokerJobControlRequest,
  type BrokerJobKillResponse,
  type BrokerJobListResponse,
  type BrokerJobPollResponse,
  type BrokerJobStartRequest,
  type BrokerJobStartResponse,
  type BrokerJobStatus,
  type BrokerPackageProfile,
  type SandboxProfile,
} from '@ailora/protocol';
import {
  BROWSER_IDLE_REAP_MS,
  MAX_CONCURRENT_BUILD_JOBS,
  MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS,
  MAX_CONCURRENT_SANDBOX_JOBS,
  MAX_SANDBOX_OUTPUT_BYTES,
  PERSISTENT_JOB_EXPIRED_RETENTION_MS,
  artifactManifestSha256,
  assertDirectorySafe,
  buildHardenedDockerArgs,
  buildHardenedPersistentDockerArgs,
  directoryBytes,
  directorySafetyViolation,
  isValidPackageRegistryUrl,
  preflightNetworkProfile,
  prepareSandboxWritableDir,
} from './policy.js';
import { DisabledEgressManager, type EgressProxyManager } from './egress-manager.js';

export interface SandboxProcessRunner {
  runContainer(input: {
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly signal: AbortSignal;
    readonly stdinText?: string | undefined;
  }): Promise<{
    readonly exitCode: number | null;
    readonly timedOut: boolean;
    readonly oomKilled: boolean;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
  }>;

  killContainer(containerName: string): Promise<void>;
}

export interface PersistentContainerOutput {
  readonly output: string;
  readonly outputBytes: number;
  readonly outputTruncated: boolean;
  readonly exitCode: number | null;
  readonly failed?: boolean | undefined;
}

export interface PersistentContainerHandle {
  readonly containerName: string;
  writeStdin(text: string): void | Promise<void>;
  poll(): PersistentContainerOutput;
  kill(): Promise<void> | void;
}

export interface PersistentSandboxProcessRunner {
  startPersistentContainer(input: {
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
    readonly maxOutputBytes: number;
  }): Promise<PersistentContainerHandle>;
}

export interface BrowserLifecycleDriver {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const DOCKER_IMAGE_MISSING_PATTERN =
  /no such image|unable to find image|pull access denied|manifest unknown|not found in registry|image .* not found/i;

/**
 * Maps Docker CLI exit code 125 (the daemon could not start the container) to an explicit
 * protocol error instead of returning raw Docker stderr as if it were command output.
 */
export function classifyDockerRunFailure(
  exitCode: number | null,
  stderr: string,
): AiloraError | null {
  if (exitCode !== 125) return null;
  if (DOCKER_IMAGE_MISSING_PATTERN.test(stderr)) {
    return new AiloraError(
      'ERR_SANDBOX_IMAGE_MISSING',
      'Required sandbox image is not available on the broker host',
    );
  }
  return new AiloraError(
    'ERR_SANDBOX_BROKER_UNAVAILABLE',
    'Docker runtime could not start the sandbox container',
  );
}

export class DockerCliRunner implements SandboxProcessRunner, PersistentSandboxProcessRunner {
  async runContainer(input: {
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly signal: AbortSignal;
    readonly stdinText?: string | undefined;
  }): Promise<{
    readonly exitCode: number | null;
    readonly timedOut: boolean;
    readonly oomKilled: boolean;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', [...input.dockerArgs], {
        env: dockerChildEnv(),
        stdio: [input.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (input.stdinText !== undefined && child.stdin) {
        child.stdin.on('error', () => undefined);
        child.stdin.end(input.stdinText, 'utf8');
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let truncated = false;
      let timedOut = false;

      const appendBounded = (chunks: Buffer[], currentLen: number, chunk: Buffer): number => {
        if (currentLen >= input.maxOutputBytes) {
          truncated = true;
          return currentLen;
        }
        const remaining = input.maxOutputBytes - currentLen;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          truncated = true;
          return input.maxOutputBytes;
        }
        chunks.push(chunk);
        return currentLen + chunk.length;
      };

      child.stdout?.on('data', (buf: Buffer) => {
        stdoutLen = appendBounded(stdoutChunks, stdoutLen, buf);
      });
      child.stderr?.on('data', (buf: Buffer) => {
        stderrLen = appendBounded(stderrChunks, stderrLen, buf);
      });

      const onAbort = () => {
        void this.killContainer(input.containerName).catch(() => undefined);
        child.kill('SIGKILL');
      };

      input.signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        onAbort();
      }, input.timeoutMs);

      child.once('error', (err) => {
        clearTimeout(timer);
        input.signal.removeEventListener('abort', onAbort);
        reject(
          new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Failed to invoke Docker runtime', {
            cause: err,
          }),
        );
      });

      child.once('close', (code) => {
        clearTimeout(timer);
        input.signal.removeEventListener('abort', onAbort);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        const failure = classifyDockerRunFailure(code, stderr);
        if (failure) {
          reject(failure);
          return;
        }
        resolve({
          exitCode: code,
          timedOut,
          oomKilled: code === 137 && !timedOut,
          stdout,
          stderr,
          truncated,
        });
      });
    });
  }

  /**
   * Starts a long-lived hardened sandbox container with an open stdin pipe (`docker run -i`).
   * Output is accumulated in arrival order and bounded to `maxOutputBytes`.
   */
  async startPersistentContainer(input: {
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
    readonly maxOutputBytes: number;
  }): Promise<PersistentContainerHandle> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', [...input.dockerArgs], {
        env: dockerChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const chunks: Buffer[] = [];
      let outputLen = 0;
      let truncated = false;
      let exitCode: number | null = null;
      let closed = false;
      let failed = false;
      let settled = false;

      const appendBounded = (chunk: Buffer): void => {
        if (outputLen >= input.maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = input.maxOutputBytes - outputLen;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          outputLen = input.maxOutputBytes;
          truncated = true;
        } else {
          chunks.push(chunk);
          outputLen += chunk.length;
        }
      };

      child.stdout?.on('data', (buf: Buffer) => appendBounded(buf));
      child.stderr?.on('data', (buf: Buffer) => appendBounded(buf));
      child.stdin?.on('error', () => undefined);

      const handle: PersistentContainerHandle = {
        containerName: input.containerName,
        writeStdin: (text: string) => {
          if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded || closed) {
            throw new AiloraError(
              'ERR_CONFLICT',
              `Persistent sandbox container "${input.containerName}" is not accepting input`,
            );
          }
          child.stdin.write(text, 'utf8');
        },
        poll: () => ({
          output: Buffer.concat(chunks).toString('utf8'),
          outputBytes: outputLen,
          outputTruncated: truncated,
          exitCode,
          ...(failed ? { failed: true } : {}),
        }),
        kill: async () => {
          await this.killContainer(input.containerName);
          try {
            child.stdin?.end();
          } catch {
            // ignore closed stdin
          }
          if (!closed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore already exited CLI process
            }
          }
        },
      };

      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve(handle);
      });

      child.once('error', (err) => {
        failed = true;
        closed = true;
        if (settled) return;
        settled = true;
        reject(
          new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Failed to start persistent sandbox container',
            { cause: err },
          ),
        );
      });

      child.once('close', (code) => {
        closed = true;
        exitCode = code;
        if (code === 125) {
          failed = true;
        }
        if (!settled) {
          settled = true;
          failed = true;
          reject(
            classifyDockerRunFailure(code, Buffer.concat(chunks).toString('utf8')) ??
              new AiloraError(
                'ERR_SANDBOX_BROKER_UNAVAILABLE',
                'Docker persistent sandbox exited before startup completed',
              ),
          );
        }
      });
    });
  }

  async killContainer(containerName: string): Promise<void> {
    await new Promise<void>((resolve) => {
      execFile('docker', ['kill', containerName], { timeout: 5000, env: dockerChildEnv() }, () => {
        resolve();
      });
    });
  }
}

const DOCKER_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
];

function dockerChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of DOCKER_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export interface DockerHealthProbeResult {
  readonly dockerReady: boolean;
  readonly sandboxImagePresent: boolean;
}

export type DockerHealthProbe = (image: string) => Promise<DockerHealthProbeResult>;

const DOCKER_HEALTH_CACHE_MS = 5_000;

function runDockerProbeCommand(args: readonly string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile('docker', [...args], { timeout: timeoutMs, env: dockerChildEnv() }, (err) => {
      resolvePromise(!err);
    });
  });
}

async function defaultDockerHealthProbe(image: string): Promise<DockerHealthProbeResult> {
  const dockerReady = await runDockerProbeCommand(
    ['info', '--format', '{{.ServerVersion}}'],
    3_000,
  );
  if (!dockerReady) return { dockerReady: false, sandboxImagePresent: false };
  const sandboxImagePresent = await runDockerProbeCommand(['image', 'inspect', image], 5_000);
  return { dockerReady: true, sandboxImagePresent };
}

function mapDataPathToHost(localPath: string, localRoot: string, hostRoot: string): string {
  const normalizedLocal = resolve(localPath);
  const normalizedRoot = resolve(localRoot);
  if (normalizedLocal === normalizedRoot) return hostRoot;
  if (normalizedLocal.startsWith(normalizedRoot + sep)) {
    return join(hostRoot, normalizedLocal.slice(normalizedRoot.length + 1));
  }
  return localPath;
}

export interface BrokerRuntimeOptions {
  readonly dataHostDir: string;
  /** Path where the same data tree is visible inside the broker container (defaults to dataHostDir). */
  readonly dataContainerDir?: string | undefined;
  readonly allowedImages?: readonly string[] | undefined;
  readonly maxConcurrentJobs?: number | undefined;
  readonly maxConcurrentPersistentJobs?: number | undefined;
  readonly maxConcurrentBuildJobs?: number | undefined;
  readonly allowBuildNetwork?: boolean | undefined;
  readonly buildEgressAllowlist?: readonly string[] | undefined;
  readonly buildEgressPorts?: readonly number[] | undefined;
  readonly cacheHostDir?: string | undefined;
  readonly cacheBindHostDir?: string | undefined;
  readonly allowPackageNetwork?: boolean | undefined;
  readonly packageCacheHostDir?: string | undefined;
  readonly packageCacheBindHostDir?: string | undefined;
  readonly packageRegistryUrl?: string | undefined;
  readonly evidenceQuotaMb?: number | undefined;
  readonly egressManager?: EgressProxyManager | undefined;
  readonly browserIdleReapMs?: number | undefined;
  readonly browserEnabled?: boolean | undefined;
  readonly maxConcurrentBrowserSessions?: number | undefined;
  readonly browserQueueTimeoutMs?: number | undefined;
  readonly runner?: SandboxProcessRunner | undefined;
  readonly persistentRunner?: PersistentSandboxProcessRunner | undefined;
  readonly browserDriver?: BrowserLifecycleDriver | undefined;
  readonly dockerHealthProbe?: DockerHealthProbe | undefined;
  readonly healthProbeCacheMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface QuotaGuardSpec {
  readonly dir: string;
  readonly quotaBytes: number;
  readonly label: string;
}

interface PersistentJobRecord {
  readonly jobId: string;
  readonly runId: string;
  readonly workspaceSubdir: string;
  readonly profile: SandboxProfile;
  readonly containerName: string;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  status: BrokerJobStatus;
  endedAtMs: number | null;
  exitCode: number | null;
  output: string;
  outputBytes: number;
  outputTruncated: boolean;
  ports: number[];
  handle: PersistentContainerHandle | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  egressTokenId: string | null;
  quotaGuards: readonly QuotaGuardSpec[];
  quotaTimer: ReturnType<typeof setInterval> | null;
  quotaExceeded: boolean;
  readonly artifactGuard?:
    { readonly localDir: string; readonly manifestSha256: string } | undefined;
}

function isActivePersistentStatus(status: BrokerJobStatus): boolean {
  return status === 'starting' || status === 'running';
}

function hasPersistentRunner(
  runner: SandboxProcessRunner,
): runner is SandboxProcessRunner & PersistentSandboxProcessRunner {
  return (
    typeof (runner as Partial<PersistentSandboxProcessRunner>).startPersistentContainer ===
    'function'
  );
}

/**
 * Best-effort extraction of listening/URL ports from bounded job output. Never invents ports.
 */
export function extractPortsFromOutput(output: string): number[] {
  const ports = new Set<number>();
  const patterns: readonly RegExp[] = [
    /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[0-9a-fA-F:]+\]):(\d{2,5})\b/g,
    /\blistening\s+(?:on|at)\s+(?:port\s+)?(\d{2,5})\b/gi,
    /\bport\s*[:=]\s*(\d{2,5})\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of output.matchAll(pattern)) {
      const raw = match[1];
      if (raw === undefined) continue;
      const port = Number.parseInt(raw, 10);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        ports.add(port);
      }
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Coordinates isolated sandbox jobs (`max 2` concurrent one-shot, `max 4` persistent) and lazy
 * ref-counted browser sidecars.
 */
export class SandboxBrokerRuntime {
  private readonly allowedImages: readonly string[];
  private readonly dataHostDir: string;
  private readonly dataContainerDir: string;
  private readonly cacheHostDir: string | undefined;
  private readonly cacheBindHostDir: string | undefined;
  private readonly packageCacheBindHostDir: string | undefined;
  private readonly maxConcurrentJobs: number;
  private readonly maxConcurrentPersistentJobs: number;
  private readonly maxConcurrentBuildJobs: number;
  private readonly evidenceQuotaMb: number | undefined;
  private readonly egressManager: EgressProxyManager;
  private readonly browserIdleReapMs: number;
  private readonly browserEnabled: boolean;
  private readonly maxBrowserSessions: number;
  private readonly browserQueueTimeoutMs: number;
  private readonly runner: SandboxProcessRunner;
  private readonly persistentRunner: PersistentSandboxProcessRunner;
  private readonly browserDriver: BrowserLifecycleDriver | undefined;
  private readonly dockerHealthProbe: DockerHealthProbe;
  private readonly healthProbeCacheMs: number;
  private readonly now: () => number;
  private readonly healthProbeCache = new Map<
    string,
    { readonly expiresAtMs: number; readonly value: DockerHealthProbeResult }
  >();
  private readonly healthProbeInFlight = new Map<string, Promise<DockerHealthProbeResult>>();

  private readonly activeJobs = new Map<
    string,
    {
      readonly containerName: string;
      readonly abortController: AbortController;
      readonly profile: SandboxProfile;
    }
  >();
  private readonly persistentJobs = new Map<string, PersistentJobRecord>();
  private readonly browserLeases = new Map<string, number>();
  private browserActive = false;
  private browserIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private browserStartInFlight: Promise<void> | null = null;
  private browserStopInFlight: Promise<void> | null = null;
  private readonly browserWaiters: Array<{
    readonly owner: string;
    readonly resolve: (state: BrokerBrowserStateResponse) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(private readonly options: BrokerRuntimeOptions) {
    this.allowedImages = options.allowedImages ?? [DEFAULT_SANDBOX_IMAGE];
    this.dataHostDir = options.dataHostDir.replace(/\/+$/, '') || '/var/lib/ailora';
    this.dataContainerDir =
      (options.dataContainerDir ?? options.dataHostDir).replace(/\/+$/, '') || '/var/lib/ailora';
    this.cacheHostDir = options.cacheHostDir ?? options.packageCacheHostDir;
    this.cacheBindHostDir =
      options.cacheBindHostDir ??
      options.packageCacheBindHostDir ??
      (this.cacheHostDir
        ? mapDataPathToHost(this.cacheHostDir, this.dataContainerDir, this.dataHostDir)
        : undefined);
    this.packageCacheBindHostDir =
      options.packageCacheBindHostDir ??
      (options.packageCacheHostDir
        ? mapDataPathToHost(options.packageCacheHostDir, this.dataContainerDir, this.dataHostDir)
        : undefined);
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? MAX_CONCURRENT_SANDBOX_JOBS;
    this.maxConcurrentPersistentJobs =
      options.maxConcurrentPersistentJobs ?? MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS;
    this.maxConcurrentBuildJobs = options.maxConcurrentBuildJobs ?? MAX_CONCURRENT_BUILD_JOBS;
    this.evidenceQuotaMb = options.evidenceQuotaMb;
    this.egressManager = options.egressManager ?? new DisabledEgressManager();
    this.browserIdleReapMs = options.browserIdleReapMs ?? BROWSER_IDLE_REAP_MS;
    this.browserEnabled = options.browserEnabled !== false;
    this.maxBrowserSessions = Math.min(2, Math.max(1, options.maxConcurrentBrowserSessions ?? 1));
    this.browserQueueTimeoutMs = options.browserQueueTimeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.dockerHealthProbe = options.dockerHealthProbe ?? defaultDockerHealthProbe;
    this.healthProbeCacheMs = options.healthProbeCacheMs ?? DOCKER_HEALTH_CACHE_MS;
    if (this.cacheHostDir) {
      try {
        prepareSandboxWritableDir(this.cacheHostDir);
      } catch {
        // Cache directory creation is best-effort; jobs fail closed if bind is unavailable.
      }
    }
    const runner = options.runner ?? new DockerCliRunner();
    this.runner = runner;
    this.persistentRunner =
      options.persistentRunner ?? (hasPersistentRunner(runner) ? runner : new DockerCliRunner());
    this.browserDriver = options.browserDriver;
  }

  private activeOneShotBuildJobCount(): number {
    let count = 0;
    for (const job of this.activeJobs.values()) {
      if (job.profile === 'build') count += 1;
    }
    return count;
  }

  private activeBuildJobCount(): number {
    let count = this.activeOneShotBuildJobCount();
    for (const job of this.persistentJobs.values()) {
      if (job.profile === 'build' && isActivePersistentStatus(job.status)) count += 1;
    }
    return count;
  }

  private policyOptions(egressProxyUrl?: string): {
    readonly dataHostDir: string;
    readonly dataContainerDir: string;
    readonly allowedImages: readonly string[];
    readonly allowBuildNetwork: boolean;
    readonly cacheHostDir?: string | undefined;
    readonly cacheBindHostDir?: string | undefined;
    readonly allowPackageNetwork: boolean;
    readonly packageCacheHostDir?: string | undefined;
    readonly packageCacheBindHostDir?: string | undefined;
    readonly packageRegistryUrl?: string | undefined;
    readonly evidenceQuotaMb?: number | undefined;
    readonly egressNetworkName?: string | undefined;
    readonly egressProxyUrl?: string | undefined;
  } {
    return {
      dataHostDir: this.dataHostDir,
      dataContainerDir: this.dataContainerDir,
      allowedImages: this.allowedImages,
      allowBuildNetwork: this.options.allowBuildNetwork === true,
      ...(this.cacheHostDir ? { cacheHostDir: this.cacheHostDir } : {}),
      ...(this.cacheBindHostDir ? { cacheBindHostDir: this.cacheBindHostDir } : {}),
      allowPackageNetwork: this.options.allowPackageNetwork === true,
      ...(this.options.packageCacheHostDir
        ? { packageCacheHostDir: this.options.packageCacheHostDir }
        : {}),
      ...(this.packageCacheBindHostDir
        ? { packageCacheBindHostDir: this.packageCacheBindHostDir }
        : {}),
      ...(this.options.packageRegistryUrl
        ? { packageRegistryUrl: this.options.packageRegistryUrl }
        : {}),
      ...(this.evidenceQuotaMb !== undefined ? { evidenceQuotaMb: this.evidenceQuotaMb } : {}),
      ...(egressProxyUrl
        ? {
            egressNetworkName: this.egressManager.getNetworkName(),
            egressProxyUrl,
          }
        : {}),
    };
  }

  private async issueEgressForJob(input: {
    readonly jobId: string;
    readonly runId: string;
    readonly networkProfile: 'none' | 'build' | 'package' | 'egress';
    readonly allowlist: readonly string[];
    readonly allowedPorts?: readonly number[] | undefined;
    readonly ttlMs: number;
  }): Promise<{ readonly tokenId: string; readonly proxyUrl: string } | null> {
    if (input.networkProfile === 'none') return null;
    const egress = this.egressManager;
    if (!egress.enabled) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Egress proxy is unavailable; package/egress network profile is fail-closed',
      );
    }
    await egress.ensureReady();
    if (input.allowlist.length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'network_profile "egress" requires a non-empty egress_allowlist',
      );
    }
    const token = await egress.issueToken({
      jobId: input.jobId,
      runId: input.runId,
      allowlist: [...input.allowlist],
      ...(input.allowedPorts ? { allowedPorts: [...input.allowedPorts] } : {}),
      ttlMs: input.ttlMs,
    });
    return { tokenId: token.tokenId, proxyUrl: token.proxyUrl };
  }

  private async revokeEgressToken(tokenId: string | null): Promise<void> {
    if (!tokenId) return;
    try {
      await this.egressManager.revokeToken(tokenId);
    } catch {
      // Revocation failures are bounded by token expiry; the job is already terminated.
    }
  }

  private startQuotaGuards(
    guards: readonly QuotaGuardSpec[],
    onExceeded: () => void,
  ): ReturnType<typeof setInterval> | null {
    if (guards.length === 0) return null;
    const timer = setInterval(() => {
      for (const guard of guards) {
        try {
          if (directoryBytes(guard.dir) > guard.quotaBytes) {
            onExceeded();
            return;
          }
        } catch {
          // Directory may disappear during cleanup; keep running.
        }
      }
    }, 100);
    timer.unref?.();
    return timer;
  }

  private quotaExceededMessage(guards: readonly QuotaGuardSpec[]): string | null {
    for (const guard of guards) {
      try {
        const violation = directorySafetyViolation(guard.dir, guard.label);
        if (violation) return violation;
        if (directoryBytes(guard.dir) > guard.quotaBytes) {
          return `${guard.label} exceeded its ${Math.round(guard.quotaBytes / (1024 * 1024))} MB quota and the job was stopped`;
        }
      } catch {
        // ignore unreadable dirs
      }
    }
    return null;
  }

  private checkArtifactUnchanged(
    guard: { readonly localDir: string; readonly manifestSha256: string } | undefined,
  ): void {
    if (!guard) return;
    const after = artifactManifestSha256(guard.localDir);
    if (after !== guard.manifestSha256) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Read-only artifact snapshot changed during job execution',
      );
    }
  }

  private appendPersistentOutput(job: PersistentJobRecord, message: string): void {
    const nextOutput = `${job.output}${job.output ? '\n' : ''}${message}`;
    job.output = nextOutput.slice(0, MAX_SANDBOX_OUTPUT_BYTES);
    job.outputBytes = Buffer.byteLength(job.output, 'utf8');
    job.outputTruncated = job.outputTruncated || nextOutput.length > job.output.length;
  }

  private persistentGuardViolation(job: PersistentJobRecord): string | null {
    const quotaMessage = job.quotaExceeded
      ? (this.quotaExceededMessage(job.quotaGuards) ??
        `${job.quotaGuards[0]?.label ?? 'Sandbox directory'} exceeded its quota and the job was stopped`)
      : this.quotaExceededMessage(job.quotaGuards);
    if (quotaMessage) return quotaMessage;
    try {
      this.checkArtifactUnchanged(job.artifactGuard);
      return null;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : 'Read-only artifact snapshot changed during job execution';
    }
  }

  private failActivePersistentJob(
    job: PersistentJobRecord,
    message: string,
    nowMs: number,
    killHandle: boolean,
  ): void {
    const handle = job.handle;
    job.handle = null;
    if (killHandle && handle) {
      try {
        void Promise.resolve(handle.kill()).catch(() => undefined);
      } catch {
        // ignore kill failure during guard enforcement
      }
    }
    job.status = 'failed';
    job.endedAtMs = nowMs;
    this.appendPersistentOutput(job, message);
    this.releasePersistentResources(job);
  }

  private async probeDockerHealth(
    image: string = this.allowedImages[0] ?? DEFAULT_SANDBOX_IMAGE,
  ): Promise<DockerHealthProbeResult> {
    const nowMs = this.now();
    const cached = this.healthProbeCache.get(image);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const inFlight = this.healthProbeInFlight.get(image);
    if (inFlight) return inFlight;
    const pending = this.dockerHealthProbe(image)
      .then((raw) => {
        const value: DockerHealthProbeResult = {
          dockerReady: raw.dockerReady === true,
          sandboxImagePresent: raw.dockerReady === true && raw.sandboxImagePresent === true,
        };
        this.healthProbeCache.set(image, {
          expiresAtMs: this.now() + this.healthProbeCacheMs,
          value,
        });
        return value;
      })
      .catch((): DockerHealthProbeResult => {
        const value = { dockerReady: false, sandboxImagePresent: false };
        this.healthProbeCache.set(image, {
          expiresAtMs: this.now() + this.healthProbeCacheMs,
          value,
        });
        return value;
      })
      .finally(() => {
        if (this.healthProbeInFlight.get(image) === pending) {
          this.healthProbeInFlight.delete(image);
        }
      });
    this.healthProbeInFlight.set(image, pending);
    return pending;
  }

  private async ensureSandboxReady(image: string): Promise<void> {
    const probe = await this.probeDockerHealth(image);
    if (!probe.dockerReady) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Sandbox Docker runtime is unavailable on the broker host',
      );
    }
    if (!probe.sandboxImagePresent) {
      throw new AiloraError(
        'ERR_SANDBOX_IMAGE_MISSING',
        `Sandbox image "${image}" is not available on the broker host`,
      );
    }
  }

  async health(): Promise<BrokerHealthResponse> {
    const probe = await this.probeDockerHealth();
    const registryRaw = this.options.packageRegistryUrl?.trim();
    const registryConfigured = isValidPackageRegistryUrl(registryRaw);
    const packageProfile: BrokerPackageProfile = {
      enabled: this.options.allowPackageNetwork === true,
      registry_configured: registryConfigured,
      cache_dir: this.options.packageCacheHostDir ?? null,
    };
    const allowBuildNetwork = this.options.allowBuildNetwork === true;
    const buildAllowlist =
      this.options.buildEgressAllowlist && this.options.buildEgressAllowlist.length > 0
        ? this.options.buildEgressAllowlist
        : ['*'];
    const buildProfile =
      this.options.allowBuildNetwork !== undefined
        ? {
            enabled: allowBuildNetwork,
            mode: (!allowBuildNetwork
              ? 'disabled'
              : buildAllowlist.includes('*')
                ? 'public'
                : 'allowlist') as 'public' | 'allowlist' | 'disabled',
            cache_dir: this.cacheHostDir ?? null,
          }
        : undefined;
    let egressProfile: BrokerHealthResponse['egress_profile'];
    try {
      egressProfile = await this.egressManager.health();
    } catch {
      egressProfile = {
        enabled: this.egressManager.enabled,
        network_name: this.egressManager.enabled ? this.egressManager.getNetworkName() : null,
        proxy_container: null,
        proxy_running: false,
        active_tokens: 0,
      };
    }
    const degradedReasons: BrokerDegradedReason[] = [];
    if (!probe.dockerReady) {
      degradedReasons.push('docker_unavailable');
    } else if (!probe.sandboxImagePresent) {
      degradedReasons.push('sandbox_image_missing');
    }
    if (packageProfile.enabled) {
      if (!registryRaw) degradedReasons.push('package_registry_missing');
      else if (!registryConfigured) degradedReasons.push('package_registry_invalid');
      else if (!egressProfile.enabled || !egressProfile.proxy_running) {
        degradedReasons.push('egress_proxy_unavailable');
      }
    }
    if (allowBuildNetwork && (!egressProfile.enabled || !egressProfile.proxy_running)) {
      if (!degradedReasons.includes('egress_proxy_unavailable')) {
        degradedReasons.push('egress_proxy_unavailable');
      }
    }
    if (
      egressProfile.enabled &&
      !egressProfile.proxy_running &&
      !degradedReasons.includes('egress_proxy_unavailable')
    ) {
      degradedReasons.push('egress_proxy_unavailable');
    }
    const browserProfile: BrokerHealthResponse['browser_profile'] = {
      enabled: this.browserEnabled,
      active: this.browserActive,
      refs: this.totalBrowserRefs(),
      max_sessions: this.maxBrowserSessions,
      idle_reap_ms: this.browserIdleReapMs,
    };
    return {
      status: degradedReasons.length === 0 ? 'ok' : 'degraded',
      active_jobs: this.activeJobs.size,
      max_concurrent_jobs: this.maxConcurrentJobs,
      browser_active: this.browserActive && this.browserEnabled,
      docker_ready: probe.dockerReady,
      sandbox_image_present: probe.sandboxImagePresent,
      degraded_reasons: degradedReasons,
      ...(buildProfile ? { build_profile: buildProfile } : {}),
      package_profile: packageProfile,
      browser_profile: browserProfile,
      egress_profile: egressProfile,
    };
  }

  async execJob(rawRequest: BrokerExecRequest): Promise<BrokerExecResponse> {
    const parsed = BrokerExecRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid sandbox job execution request', {
        details: { issues: parsed.error.issues },
      });
    }
    const preflight = resolveBrokerExecRequest(parsed.data);
    const profile: SandboxProfile = preflight.sandbox_profile ?? 'light';

    if (this.activeJobs.has(preflight.job_id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Sandbox job "${preflight.job_id}" is already executing`,
      );
    }
    if (this.activeJobs.size >= this.maxConcurrentJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Sandbox concurrency cap reached (${this.maxConcurrentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }
    if (profile === 'build' && this.activeOneShotBuildJobCount() >= this.maxConcurrentBuildJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Build concurrency cap reached (${this.maxConcurrentBuildJobs} active build jobs)`,
        { httpStatus: 429 },
      );
    }

    // ADR-0086/0088: unified network-profile preflight before egress token issuance or Docker args.
    const netPreflight = preflightNetworkProfile({
      networkProfile: preflight.network_profile,
      packageCache: preflight.package_cache,
      egressAllowlist: preflight.egress_allowlist,
      allowBuildNetwork: this.options.allowBuildNetwork === true,
      buildEgressAllowlist: this.options.buildEgressAllowlist,
      buildEgressPorts: this.options.buildEgressPorts,
      allowPackageNetwork: this.options.allowPackageNetwork === true,
      packageRegistryUrl: this.options.packageRegistryUrl,
      packageCacheHostDir: this.cacheHostDir,
    });

    let egressToken: { readonly tokenId: string; readonly proxyUrl: string } | null = null;
    let built: ReturnType<typeof buildHardenedDockerArgs>;
    try {
      egressToken = await this.issueEgressForJob({
        jobId: preflight.job_id,
        runId: preflight.run_id,
        networkProfile: preflight.network_profile,
        allowlist: netPreflight.allowlist,
        ...(netPreflight.allowedPorts ? { allowedPorts: netPreflight.allowedPorts } : {}),
        ttlMs: preflight.timeout_ms,
      });
      built = buildHardenedDockerArgs(parsed.data, this.policyOptions(egressToken?.proxyUrl));
    } catch (error) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw error;
    }

    const { request, containerName, dockerArgs, pluginDataGuard, evidenceGuard, artifactGuard } =
      built;
    try {
      if (evidenceGuard) assertDirectorySafe(evidenceGuard.localDir, 'Evidence directory');
      if (pluginDataGuard) assertDirectorySafe(pluginDataGuard.localDir, 'Plugin data directory');
      await this.ensureSandboxReady(request.image);
    } catch (error) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw error;
    }

    if (this.activeJobs.has(request.job_id)) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError('ERR_CONFLICT', `Sandbox job "${request.job_id}" is already executing`);
    }
    if (this.activeJobs.size >= this.maxConcurrentJobs) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError(
        'ERR_CONFLICT',
        `Sandbox concurrency cap reached (${this.maxConcurrentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }
    if (
      (request.sandbox_profile ?? 'light') === 'build' &&
      this.activeOneShotBuildJobCount() >= this.maxConcurrentBuildJobs
    ) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError(
        'ERR_CONFLICT',
        `Build concurrency cap reached (${this.maxConcurrentBuildJobs} active build jobs)`,
        { httpStatus: 429 },
      );
    }

    const quotaGuards: QuotaGuardSpec[] = [
      ...(pluginDataGuard
        ? [
            {
              dir: pluginDataGuard.localDir,
              quotaBytes: pluginDataGuard.quotaBytes,
              label: 'Plugin data directory',
            },
          ]
        : []),
      ...(evidenceGuard
        ? [
            {
              dir: evidenceGuard.localDir,
              quotaBytes: evidenceGuard.quotaBytes,
              label: 'Evidence directory',
            },
          ]
        : []),
    ];
    const abortController = new AbortController();
    this.activeJobs.set(request.job_id, {
      containerName,
      abortController,
      profile: request.sandbox_profile ?? 'light',
    });
    const startedAt = Date.now();
    let quotaExceeded = false;
    const quotaTimer = this.startQuotaGuards(quotaGuards, () => {
      quotaExceeded = true;
      abortController.abort();
    });

    try {
      const res = await this.runner.runContainer({
        containerName,
        dockerArgs,
        timeoutMs: request.timeout_ms,
        maxOutputBytes: MAX_SANDBOX_OUTPUT_BYTES,
        signal: abortController.signal,
        ...(request.stdin_text !== undefined ? { stdinText: request.stdin_text } : {}),
      });

      this.checkArtifactUnchanged(artifactGuard);
      if (evidenceGuard) {
        const evidenceViolation = directorySafetyViolation(
          evidenceGuard.localDir,
          'Evidence directory',
        );
        if (evidenceViolation) {
          throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', evidenceViolation);
        }
      }
      const quotaError = quotaExceeded
        ? (this.quotaExceededMessage(quotaGuards) ??
          `${quotaGuards[0]?.label ?? 'Sandbox directory'} exceeded its quota and the job was stopped`)
        : this.quotaExceededMessage(quotaGuards);
      if (quotaError) {
        throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', quotaError);
      }

      return {
        job_id: request.job_id,
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        oom_killed: res.oomKilled,
        stdout: res.stdout,
        stderr: res.stderr,
        truncated: res.truncated,
        duration_ms: Math.max(0, Date.now() - startedAt),
      };
    } finally {
      if (quotaTimer) clearInterval(quotaTimer);
      this.activeJobs.delete(request.job_id);
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
    }
  }

  async killJob(jobId: string): Promise<{ readonly killed: boolean; readonly job_id: string }> {
    const active = this.activeJobs.get(jobId);
    if (!active) {
      return { killed: false, job_id: jobId };
    }
    active.abortController.abort();
    await this.runner.killContainer(active.containerName);
    return { killed: true, job_id: jobId };
  }

  private releasePersistentResources(job: PersistentJobRecord): void {
    if (job.quotaTimer !== null) {
      clearInterval(job.quotaTimer);
      job.quotaTimer = null;
    }
    const tokenId = job.egressTokenId;
    job.egressTokenId = null;
    if (tokenId) {
      void this.revokeEgressToken(tokenId);
    }
  }

  async startJob(rawRequest: BrokerJobStartRequest): Promise<BrokerJobStartResponse> {
    const parsed = BrokerJobStartRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid persistent sandbox job request', {
        details: { issues: parsed.error.issues },
      });
    }
    const preflight = resolveBrokerJobStartRequest(parsed.data);
    const profile: SandboxProfile = preflight.sandbox_profile ?? 'light';

    this.cleanupExpiredPersistentJobs();
    if (this.persistentJobs.has(preflight.job_id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox job "${preflight.job_id}" already exists`,
      );
    }
    if (this.countActivePersistentJobs() >= this.maxConcurrentPersistentJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox concurrency cap reached (${this.maxConcurrentPersistentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }
    if (profile === 'build' && this.activeBuildJobCount() >= this.maxConcurrentBuildJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Build concurrency cap reached (${this.maxConcurrentBuildJobs} active build jobs)`,
        { httpStatus: 429 },
      );
    }

    // ADR-0086/0088: unified network-profile preflight before egress token issuance or Docker args.
    const netPreflight = preflightNetworkProfile({
      networkProfile: preflight.network_profile,
      packageCache: preflight.package_cache,
      egressAllowlist: preflight.egress_allowlist,
      allowBuildNetwork: this.options.allowBuildNetwork === true,
      buildEgressAllowlist: this.options.buildEgressAllowlist,
      buildEgressPorts: this.options.buildEgressPorts,
      allowPackageNetwork: this.options.allowPackageNetwork === true,
      packageRegistryUrl: this.options.packageRegistryUrl,
      packageCacheHostDir: this.cacheHostDir,
    });

    let egressToken: { readonly tokenId: string; readonly proxyUrl: string } | null = null;
    let built: ReturnType<typeof buildHardenedPersistentDockerArgs>;
    try {
      egressToken = await this.issueEgressForJob({
        jobId: preflight.job_id,
        runId: preflight.run_id,
        networkProfile: preflight.network_profile,
        allowlist: netPreflight.allowlist,
        ...(netPreflight.allowedPorts ? { allowedPorts: netPreflight.allowedPorts } : {}),
        ttlMs: preflight.ttl_ms,
      });
      built = buildHardenedPersistentDockerArgs(
        parsed.data,
        this.policyOptions(egressToken?.proxyUrl),
      );
    } catch (error) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw error;
    }

    const { request, containerName, dockerArgs, pluginDataGuard, evidenceGuard, artifactGuard } =
      built;
    try {
      if (evidenceGuard) assertDirectorySafe(evidenceGuard.localDir, 'Evidence directory');
      if (pluginDataGuard) assertDirectorySafe(pluginDataGuard.localDir, 'Plugin data directory');
      await this.ensureSandboxReady(request.image);
    } catch (error) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw error;
    }

    if (this.persistentJobs.has(request.job_id)) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox job "${request.job_id}" already exists`,
      );
    }
    if (this.countActivePersistentJobs() >= this.maxConcurrentPersistentJobs) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox concurrency cap reached (${this.maxConcurrentPersistentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }
    if (
      (request.sandbox_profile ?? 'light') === 'build' &&
      this.activeBuildJobCount() >= this.maxConcurrentBuildJobs
    ) {
      await this.revokeEgressToken(egressToken?.tokenId ?? null);
      throw new AiloraError(
        'ERR_CONFLICT',
        `Build concurrency cap reached (${this.maxConcurrentBuildJobs} active build jobs)`,
        { httpStatus: 429 },
      );
    }

    const quotaGuards: QuotaGuardSpec[] = [
      ...(pluginDataGuard
        ? [
            {
              dir: pluginDataGuard.localDir,
              quotaBytes: pluginDataGuard.quotaBytes,
              label: 'Plugin data directory',
            },
          ]
        : []),
      ...(evidenceGuard
        ? [
            {
              dir: evidenceGuard.localDir,
              quotaBytes: evidenceGuard.quotaBytes,
              label: 'Evidence directory',
            },
          ]
        : []),
    ];
    const nowMs = this.now();
    const record: PersistentJobRecord = {
      jobId: request.job_id,
      runId: request.run_id,
      workspaceSubdir: request.workspace_subdir,
      profile: request.sandbox_profile ?? 'light',
      containerName,
      startedAtMs: nowMs,
      expiresAtMs: nowMs + request.ttl_ms,
      status: 'starting',
      endedAtMs: null,
      exitCode: null,
      output: '',
      outputBytes: 0,
      outputTruncated: false,
      ports: [],
      handle: null,
      expiryTimer: null,
      egressTokenId: egressToken?.tokenId ?? null,
      quotaGuards,
      quotaTimer: null,
      quotaExceeded: false,
      ...(artifactGuard ? { artifactGuard } : {}),
    };

    const expiryTimer = setTimeout(() => {
      if (record.expiryTimer === expiryTimer) {
        record.expiryTimer = null;
      }
      this.expirePersistentJob(record.jobId);
    }, request.ttl_ms);
    expiryTimer.unref?.();
    record.expiryTimer = expiryTimer;
    record.quotaTimer = this.startQuotaGuards(quotaGuards, () => {
      record.quotaExceeded = true;
      const message =
        this.quotaExceededMessage(quotaGuards) ??
        `${quotaGuards[0]?.label ?? 'Sandbox directory'} exceeded its quota`;
      const nextOutput = `${record.output}${record.output ? '\n' : ''}${message}`;
      record.output = nextOutput.slice(0, MAX_SANDBOX_OUTPUT_BYTES);
      record.outputBytes = Buffer.byteLength(record.output, 'utf8');
      record.outputTruncated = record.outputTruncated || nextOutput.length > record.output.length;
      const handle = record.handle;
      record.handle = null;
      if (handle) {
        try {
          void Promise.resolve(handle.kill()).catch(() => undefined);
        } catch {
          // ignore kill failure during quota enforcement
        }
      }
      if (isActivePersistentStatus(record.status)) {
        record.status = 'failed';
        record.endedAtMs = this.now();
      }
      this.releasePersistentResources(record);
    });
    this.persistentJobs.set(request.job_id, record);

    try {
      const handle = await this.persistentRunner.startPersistentContainer({
        containerName,
        dockerArgs,
        maxOutputBytes: MAX_SANDBOX_OUTPUT_BYTES,
      });

      if (this.persistentJobs.get(request.job_id) !== record || record.status !== 'starting') {
        try {
          await Promise.resolve(handle.kill());
        } catch {
          // ignore cleanup failure for an already cancelled startup
        }
        throw new AiloraError(
          'ERR_CONFLICT',
          `Persistent sandbox job "${request.job_id}" was cancelled during startup`,
        );
      }

      record.handle = handle;
      record.status = 'running';

      return {
        job_id: record.jobId,
        status: 'running',
        started_at: new Date(record.startedAtMs).toISOString(),
        expires_at: new Date(record.expiresAtMs).toISOString(),
      };
    } catch (error) {
      if (this.persistentJobs.get(request.job_id) === record && record.status === 'starting') {
        if (record.expiryTimer !== null) {
          clearTimeout(record.expiryTimer);
          record.expiryTimer = null;
        }
        if (record.quotaTimer !== null) {
          clearInterval(record.quotaTimer);
          record.quotaTimer = null;
        }
        this.persistentJobs.delete(request.job_id);
      }
      this.releasePersistentResources(record);
      if (error instanceof AiloraError) throw error;
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Failed to start persistent sandbox job',
        { cause: error },
      );
    }
  }

  async pollJob(rawRequest: BrokerJobControlRequest): Promise<BrokerJobPollResponse> {
    this.cleanupExpiredPersistentJobs();
    const job = this.requirePersistentJob(rawRequest.job_id, rawRequest.run_id);
    this.refreshPersistentJob(job, this.now());

    return {
      job_id: job.jobId,
      status: job.status,
      exit_code: job.exitCode,
      output: job.output,
      output_bytes: job.outputBytes,
      output_truncated: job.outputTruncated,
      ports: [...job.ports],
      started_at: new Date(job.startedAtMs).toISOString(),
      ended_at: job.endedAtMs === null ? null : new Date(job.endedAtMs).toISOString(),
      expires_at: new Date(job.expiresAtMs).toISOString(),
    };
  }

  async writeJob(rawRequest: BrokerJobControlRequest): Promise<{
    readonly job_id: string;
    readonly written_bytes: number;
  }> {
    this.cleanupExpiredPersistentJobs();
    const job = this.requirePersistentJob(rawRequest.job_id, rawRequest.run_id);
    if (rawRequest.input_text === undefined) {
      throw new AiloraError('ERR_VALIDATION', 'Sandbox job write requires input_text');
    }
    this.refreshPersistentJob(job, this.now());
    const handle = job.handle;
    if (!isActivePersistentStatus(job.status) || !handle) {
      throw new AiloraError('ERR_CONFLICT', `Persistent sandbox job "${job.jobId}" is not running`);
    }

    const inputText = rawRequest.input_text;
    try {
      await Promise.resolve(handle.writeStdin(inputText));
    } catch (error) {
      if (error instanceof AiloraError) throw error;
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Failed to write input to persistent sandbox job',
        { cause: error },
      );
    }
    this.refreshPersistentJob(job, this.now());
    return {
      job_id: job.jobId,
      written_bytes: Buffer.byteLength(inputText, 'utf8'),
    };
  }

  async killPersistentJob(rawRequest: BrokerJobControlRequest): Promise<BrokerJobKillResponse> {
    this.cleanupExpiredPersistentJobs();
    const job = this.requirePersistentJob(rawRequest.job_id, rawRequest.run_id);
    if (!isActivePersistentStatus(job.status)) {
      return { job_id: job.jobId, killed: false, status: job.status };
    }

    if (job.expiryTimer !== null) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
    }
    const handle = job.handle;
    job.handle = null;
    if (handle) {
      try {
        this.applySnapshot(job, handle.poll());
      } catch {
        // retain last known output if polling the handle fails during termination
      }
      try {
        await Promise.resolve(handle.kill());
      } catch {
        // termination is best-effort; the record is still marked killed
      }
    }
    const violation = this.persistentGuardViolation(job);
    job.status = violation ? 'failed' : 'killed';
    job.endedAtMs = this.now();
    if (violation) this.appendPersistentOutput(job, violation);
    this.releasePersistentResources(job);
    return { job_id: job.jobId, killed: true, status: job.status };
  }

  async listPersistentJobs(rawRequest: BrokerJobControlRequest): Promise<BrokerJobListResponse> {
    this.cleanupExpiredPersistentJobs();
    const nowMs = this.now();
    const callerWorkspace = `tasks/${rawRequest.run_id}`;
    const jobs: BrokerJobListResponse['jobs'] = [];
    for (const job of this.persistentJobs.values()) {
      if (job.runId !== rawRequest.run_id && job.workspaceSubdir !== callerWorkspace) {
        continue;
      }
      this.refreshPersistentJob(job, nowMs);
      jobs.push({
        job_id: job.jobId,
        run_id: job.runId,
        workspace_subdir: job.workspaceSubdir,
        status: job.status,
        started_at: new Date(job.startedAtMs).toISOString(),
        expires_at: new Date(job.expiresAtMs).toISOString(),
      });
    }
    return { jobs };
  }

  private async ensureBrowserStarted(): Promise<void> {
    if (this.browserActive) return;
    if (this.browserStopInFlight) {
      await this.browserStopInFlight;
    }
    if (this.browserActive) return;
    if (this.browserStartInFlight) {
      await this.browserStartInFlight;
      return;
    }
    const driver = this.browserDriver;
    if (!driver) {
      this.browserActive = true;
      return;
    }
    const pending = Promise.resolve()
      .then(() => driver.start())
      .then(() => {
        this.browserActive = true;
      })
      .finally(() => {
        if (this.browserStartInFlight === pending) this.browserStartInFlight = null;
      });
    this.browserStartInFlight = pending;
    await pending;
  }

  private grantBrowserWaiters(): void {
    if (!this.browserEnabled) return;
    while (this.browserWaiters.length > 0 && this.browserLeases.size < this.maxBrowserSessions) {
      const waiter = this.browserWaiters.shift()!;
      clearTimeout(waiter.timer);
      if (this.browserIdleTimer !== null) {
        clearTimeout(this.browserIdleTimer);
        this.browserIdleTimer = null;
      }
      const existing = this.browserLeases.get(waiter.owner) ?? 0;
      this.browserLeases.set(waiter.owner, existing + 1);
      void this.ensureBrowserStarted()
        .then(() => {
          waiter.resolve(this.getBrowserState());
        })
        .catch((error: unknown) => {
          const current = this.browserLeases.get(waiter.owner) ?? 0;
          if (current <= 1) this.browserLeases.delete(waiter.owner);
          else this.browserLeases.set(waiter.owner, current - 1);
          const wrapped =
            error instanceof AiloraError
              ? error
              : new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Browser sidecar unavailable', {
                  cause: error,
                });
          waiter.reject(wrapped);
          this.grantBrowserWaiters();
        });
    }
  }

  async acquireBrowser(leaseOwner: string): Promise<BrokerBrowserStateResponse> {
    if (!this.browserEnabled) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Browser sidecar is disabled on this broker',
        { httpStatus: 503 },
      );
    }
    if (this.browserIdleTimer !== null) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
    }

    const existing = this.browserLeases.get(leaseOwner) ?? 0;
    if (existing > 0) {
      this.browserLeases.set(leaseOwner, existing + 1);
      try {
        await this.ensureBrowserStarted();
      } catch (error) {
        this.rollbackBrowserLeaseRef(leaseOwner);
        this.grantBrowserWaiters();
        if (error instanceof AiloraError) throw error;
        throw new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Browser sidecar unavailable', {
          cause: error,
        });
      }
      return this.getBrowserState();
    }
    if (this.browserLeases.size >= this.maxBrowserSessions) {
      return await new Promise<BrokerBrowserStateResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = this.browserWaiters.findIndex((entry) => entry.timer === timer);
          if (index >= 0) this.browserWaiters.splice(index, 1);
          reject(
            new AiloraError(
              'ERR_CONFLICT',
              `Browser concurrency cap reached (${this.maxBrowserSessions} active sessions)`,
              { httpStatus: 429 },
            ),
          );
        }, this.browserQueueTimeoutMs);
        // Keep this timer referenced while a caller awaits the queued lease so the timeout
        // cannot be lost to an idle worker/event loop.
        this.browserWaiters.push({ owner: leaseOwner, resolve, reject, timer });
      });
    }

    this.browserLeases.set(leaseOwner, 1);
    try {
      await this.ensureBrowserStarted();
    } catch (error) {
      this.rollbackBrowserLeaseRef(leaseOwner);
      this.grantBrowserWaiters();
      if (error instanceof AiloraError) throw error;
      throw new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Browser sidecar unavailable', {
        cause: error,
      });
    }
    return this.getBrowserState();
  }

  private rollbackBrowserLeaseRef(leaseOwner: string): void {
    const current = this.browserLeases.get(leaseOwner) ?? 0;
    if (current <= 1) this.browserLeases.delete(leaseOwner);
    else this.browserLeases.set(leaseOwner, current - 1);
  }

  async releaseBrowser(leaseOwner: string): Promise<BrokerBrowserStateResponse> {
    const current = this.browserLeases.get(leaseOwner) ?? 0;
    if (current <= 1) {
      this.browserLeases.delete(leaseOwner);
    } else {
      this.browserLeases.set(leaseOwner, current - 1);
    }

    if (this.browserWaiters.length > 0 && this.browserLeases.size < this.maxBrowserSessions) {
      this.grantBrowserWaiters();
    }

    if (
      this.browserLeases.size === 0 &&
      this.browserWaiters.length === 0 &&
      this.browserActive &&
      this.browserIdleTimer === null
    ) {
      const timer = setTimeout(() => {
        this.browserIdleTimer = null;
        if (
          this.browserLeases.size === 0 &&
          this.browserWaiters.length === 0 &&
          this.browserActive
        ) {
          this.browserActive = false;
          const driver = this.browserDriver;
          if (driver) {
            const stopping = Promise.resolve()
              .then(() => driver.stop())
              .catch(() => undefined)
              .finally(() => {
                if (this.browserStopInFlight === stopping) this.browserStopInFlight = null;
              });
            this.browserStopInFlight = stopping;
          }
        }
      }, this.browserIdleReapMs);
      timer.unref?.();
      this.browserIdleTimer = timer;
    }

    return this.getBrowserState();
  }

  getBrowserState(): BrokerBrowserStateResponse {
    return {
      active: this.browserActive,
      refs: this.totalBrowserRefs(),
      max_sessions: this.maxBrowserSessions,
      idle_reap_ms: this.browserIdleReapMs,
    };
  }

  shutdown(): void {
    if (this.browserIdleTimer !== null) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
    }
    for (const waiter of this.browserWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Broker is shutting down'));
    }
    for (const active of this.activeJobs.values()) {
      active.abortController.abort();
    }
    this.activeJobs.clear();
    for (const job of this.persistentJobs.values()) {
      if (job.expiryTimer !== null) {
        clearTimeout(job.expiryTimer);
        job.expiryTimer = null;
      }
      const handle = job.handle;
      job.handle = null;
      if (handle) {
        try {
          void Promise.resolve(handle.kill()).catch(() => undefined);
        } catch {
          // ignore kill failures during shutdown
        }
      }
      this.releasePersistentResources(job);
    }
    this.persistentJobs.clear();
    this.browserLeases.clear();
    if (this.browserActive) {
      this.browserActive = false;
      void this.browserDriver?.stop().catch(() => undefined);
    }
    void this.egressManager.shutdown().catch(() => undefined);
  }

  async shutdownAsync(): Promise<void> {
    this.shutdown();
    await this.egressManager.shutdown().catch(() => undefined);
  }

  private countActivePersistentJobs(): number {
    let count = 0;
    for (const job of this.persistentJobs.values()) {
      if (isActivePersistentStatus(job.status)) count += 1;
    }
    return count;
  }

  private requirePersistentJob(jobId: string, runId: string): PersistentJobRecord {
    const job = this.persistentJobs.get(jobId);
    if (!job) {
      throw new AiloraError('ERR_NOT_FOUND', `Persistent sandbox job "${jobId}" not found`);
    }
    if (job.runId !== runId) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        `Persistent sandbox job "${jobId}" does not belong to run "${runId}"`,
      );
    }
    return job;
  }

  private applySnapshot(job: PersistentJobRecord, snapshot: PersistentContainerOutput): void {
    const rawOutput = typeof snapshot.output === 'string' ? snapshot.output : '';
    const rawBuffer = Buffer.from(rawOutput, 'utf8');
    const boundedBuffer =
      rawBuffer.length > MAX_SANDBOX_OUTPUT_BYTES
        ? rawBuffer.subarray(0, MAX_SANDBOX_OUTPUT_BYTES)
        : rawBuffer;
    const boundedOutput = boundedBuffer.toString('utf8');
    const truncated =
      snapshot.outputTruncated === true || rawBuffer.length > MAX_SANDBOX_OUTPUT_BYTES;

    job.output = boundedOutput;
    job.outputBytes = Buffer.byteLength(boundedOutput, 'utf8');
    job.outputTruncated = job.outputTruncated || truncated;
    job.exitCode = snapshot.exitCode;

    for (const port of extractPortsFromOutput(boundedOutput)) {
      if (!job.ports.includes(port)) {
        job.ports.push(port);
      }
    }
    job.ports.sort((a, b) => a - b);
  }

  private refreshPersistentJob(job: PersistentJobRecord, nowMs: number): void {
    if (!isActivePersistentStatus(job.status)) return;
    if (job.expiresAtMs <= nowMs) {
      this.expirePersistentJob(job.jobId);
      return;
    }
    const handle = job.handle;
    if (!handle) return;

    const snapshot = handle.poll();
    this.applySnapshot(job, snapshot);
    const violation = this.persistentGuardViolation(job);
    if (snapshot.failed === true) {
      job.handle = null;
      if (violation) {
        this.failActivePersistentJob(job, violation, nowMs, false);
      } else {
        job.status = 'failed';
        job.endedAtMs = nowMs;
        this.releasePersistentResources(job);
      }
      return;
    }
    if (violation) {
      this.failActivePersistentJob(job, violation, nowMs, snapshot.exitCode === null);
      return;
    }
    if (snapshot.exitCode !== null) {
      job.status = 'exited';
      job.endedAtMs = nowMs;
      job.handle = null;
      this.releasePersistentResources(job);
    }
  }

  private expirePersistentJob(jobId: string): void {
    const job = this.persistentJobs.get(jobId);
    if (!job) return;
    if (job.expiryTimer !== null) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
    }
    const nowMs = this.now();
    const wasActive = isActivePersistentStatus(job.status);
    const handle = job.handle;
    if (handle) {
      try {
        this.applySnapshot(job, handle.poll());
      } catch {
        // keep last known output
      }
      job.handle = null;
    }
    if (wasActive) {
      const violation = this.persistentGuardViolation(job);
      job.status = violation ? 'failed' : 'killed';
      job.endedAtMs = nowMs;
      if (violation) this.appendPersistentOutput(job, violation);
    }
    if (handle) {
      try {
        void Promise.resolve(handle.kill()).catch(() => undefined);
      } catch {
        // ignore kill failures during expiry
      }
    }
    this.releasePersistentResources(job);
  }

  private cleanupExpiredPersistentJobs(): void {
    const nowMs = this.now();
    for (const job of [...this.persistentJobs.values()]) {
      if (isActivePersistentStatus(job.status) && job.expiresAtMs <= nowMs) {
        this.expirePersistentJob(job.jobId);
      }
      const current = this.persistentJobs.get(job.jobId);
      if (
        current &&
        !isActivePersistentStatus(current.status) &&
        current.expiresAtMs + PERSISTENT_JOB_EXPIRED_RETENTION_MS <= nowMs
      ) {
        if (current.expiryTimer !== null) {
          clearTimeout(current.expiryTimer);
          current.expiryTimer = null;
        }
        this.releasePersistentResources(current);
        this.persistentJobs.delete(job.jobId);
      }
    }
  }

  private totalBrowserRefs(): number {
    let total = 0;
    for (const count of this.browserLeases.values()) {
      total += count;
    }
    return total;
  }
}
