import { execFile, spawn } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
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
} from '@ailora/protocol';
import {
  BROWSER_IDLE_REAP_MS,
  MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS,
  MAX_CONCURRENT_SANDBOX_JOBS,
  MAX_SANDBOX_OUTPUT_BYTES,
  PERSISTENT_JOB_EXPIRED_RETENTION_MS,
  buildHardenedDockerArgs,
  buildHardenedPersistentDockerArgs,
  directoryBytes,
  isValidPackageRegistryUrl,
} from './policy.js';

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
  readonly allowPackageNetwork?: boolean | undefined;
  readonly packageCacheHostDir?: string | undefined;
  readonly packageCacheBindHostDir?: string | undefined;
  readonly packageRegistryUrl?: string | undefined;
  readonly browserIdleReapMs?: number | undefined;
  readonly runner?: SandboxProcessRunner | undefined;
  readonly persistentRunner?: PersistentSandboxProcessRunner | undefined;
  readonly browserDriver?: BrowserLifecycleDriver | undefined;
  readonly dockerHealthProbe?: DockerHealthProbe | undefined;
  readonly healthProbeCacheMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface PersistentJobRecord {
  readonly jobId: string;
  readonly runId: string;
  readonly workspaceSubdir: string;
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
  private readonly packageCacheBindHostDir: string | undefined;
  private readonly maxConcurrentJobs: number;
  private readonly maxConcurrentPersistentJobs: number;
  private readonly browserIdleReapMs: number;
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
    { readonly containerName: string; readonly abortController: AbortController }
  >();
  private readonly persistentJobs = new Map<string, PersistentJobRecord>();
  private readonly browserLeases = new Map<string, number>();
  private browserActive = false;
  private browserIdleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: BrokerRuntimeOptions) {
    this.allowedImages = options.allowedImages ?? [DEFAULT_SANDBOX_IMAGE];
    this.dataHostDir = options.dataHostDir.replace(/\/+$/, '') || '/var/lib/ailora';
    this.dataContainerDir =
      (options.dataContainerDir ?? options.dataHostDir).replace(/\/+$/, '') || '/var/lib/ailora';
    this.packageCacheBindHostDir =
      options.packageCacheBindHostDir ??
      (options.packageCacheHostDir
        ? mapDataPathToHost(options.packageCacheHostDir, this.dataContainerDir, this.dataHostDir)
        : undefined);
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? MAX_CONCURRENT_SANDBOX_JOBS;
    this.maxConcurrentPersistentJobs =
      options.maxConcurrentPersistentJobs ?? MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS;
    this.browserIdleReapMs = options.browserIdleReapMs ?? BROWSER_IDLE_REAP_MS;
    this.now = options.now ?? Date.now;
    this.dockerHealthProbe = options.dockerHealthProbe ?? defaultDockerHealthProbe;
    this.healthProbeCacheMs = options.healthProbeCacheMs ?? DOCKER_HEALTH_CACHE_MS;
    if (options.packageCacheHostDir) {
      try {
        mkdirSync(options.packageCacheHostDir, { recursive: true });
        chmodSync(options.packageCacheHostDir, 0o777);
      } catch {
        // Cache directory creation is best-effort; package jobs fail closed if bind is unavailable.
      }
    }
    const runner = options.runner ?? new DockerCliRunner();
    this.runner = runner;
    this.persistentRunner =
      options.persistentRunner ?? (hasPersistentRunner(runner) ? runner : new DockerCliRunner());
    this.browserDriver = options.browserDriver;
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
    const degradedReasons: BrokerDegradedReason[] = [];
    if (!probe.dockerReady) {
      degradedReasons.push('docker_unavailable');
    } else if (!probe.sandboxImagePresent) {
      degradedReasons.push('sandbox_image_missing');
    }
    if (packageProfile.enabled) {
      if (!registryRaw) degradedReasons.push('package_registry_missing');
      else if (!registryConfigured) degradedReasons.push('package_registry_invalid');
    }
    return {
      status: degradedReasons.length === 0 ? 'ok' : 'degraded',
      active_jobs: this.activeJobs.size,
      max_concurrent_jobs: this.maxConcurrentJobs,
      browser_active: this.browserActive,
      docker_ready: probe.dockerReady,
      sandbox_image_present: probe.sandboxImagePresent,
      degraded_reasons: degradedReasons,
      package_profile: packageProfile,
    };
  }

  async execJob(rawRequest: BrokerExecRequest): Promise<BrokerExecResponse> {
    const { request, containerName, dockerArgs, pluginDataGuard } = buildHardenedDockerArgs(
      rawRequest,
      {
        dataHostDir: this.dataHostDir,
        dataContainerDir: this.dataContainerDir,
        allowedImages: this.allowedImages,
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
      },
    );

    await this.ensureSandboxReady(request.image);

    if (this.activeJobs.has(request.job_id)) {
      throw new AiloraError('ERR_CONFLICT', `Sandbox job "${request.job_id}" is already executing`);
    }

    if (this.activeJobs.size >= this.maxConcurrentJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Sandbox concurrency cap reached (${this.maxConcurrentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }

    const abortController = new AbortController();
    this.activeJobs.set(request.job_id, { containerName, abortController });
    const startedAt = Date.now();
    let quotaExceeded = false;
    let quotaTimer: ReturnType<typeof setInterval> | null = null;
    if (pluginDataGuard) {
      quotaTimer = setInterval(() => {
        try {
          if (directoryBytes(pluginDataGuard.hostDir) > pluginDataGuard.quotaBytes) {
            quotaExceeded = true;
            abortController.abort();
          }
        } catch {
          // Directory may disappear during cleanup; keep running.
        }
      }, 100);
      quotaTimer.unref?.();
    }

    try {
      const res = await this.runner.runContainer({
        containerName,
        dockerArgs,
        timeoutMs: request.timeout_ms,
        maxOutputBytes: MAX_SANDBOX_OUTPUT_BYTES,
        signal: abortController.signal,
        ...(request.stdin_text !== undefined ? { stdinText: request.stdin_text } : {}),
      });

      if (
        quotaExceeded ||
        (pluginDataGuard && directoryBytes(pluginDataGuard.hostDir) > pluginDataGuard.quotaBytes)
      ) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Plugin data directory exceeded its ${Math.round((pluginDataGuard?.quotaBytes ?? 0) / (1024 * 1024))} MB quota and the job was stopped`,
        );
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

  async startJob(rawRequest: BrokerJobStartRequest): Promise<BrokerJobStartResponse> {
    const { request, containerName, dockerArgs } = buildHardenedPersistentDockerArgs(rawRequest, {
      dataHostDir: this.dataHostDir,
      allowedImages: this.allowedImages,
    });

    this.cleanupExpiredPersistentJobs();
    await this.ensureSandboxReady(request.image);

    if (this.persistentJobs.has(request.job_id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox job "${request.job_id}" already exists`,
      );
    }

    const activePersistentCount = this.countActivePersistentJobs();
    if (activePersistentCount >= this.maxConcurrentPersistentJobs) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Persistent sandbox concurrency cap reached (${this.maxConcurrentPersistentJobs} active jobs)`,
        { httpStatus: 429 },
      );
    }

    const nowMs = this.now();
    const record: PersistentJobRecord = {
      jobId: request.job_id,
      runId: request.run_id,
      workspaceSubdir: request.workspace_subdir,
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
    };

    const expiryTimer = setTimeout(() => {
      if (record.expiryTimer === expiryTimer) {
        record.expiryTimer = null;
      }
      this.expirePersistentJob(record.jobId);
    }, request.ttl_ms);
    expiryTimer.unref?.();
    record.expiryTimer = expiryTimer;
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
        this.persistentJobs.delete(request.job_id);
      }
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
    job.status = 'killed';
    job.endedAtMs = this.now();
    return { job_id: job.jobId, killed: true, status: 'killed' };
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

  async acquireBrowser(leaseOwner: string): Promise<BrokerBrowserStateResponse> {
    if (this.browserIdleTimer !== null) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
    }

    const prevCount = this.browserLeases.get(leaseOwner) ?? 0;
    this.browserLeases.set(leaseOwner, prevCount + 1);

    if (!this.browserActive) {
      await this.browserDriver?.start();
      this.browserActive = true;
    }

    return this.getBrowserState();
  }

  async releaseBrowser(leaseOwner: string): Promise<BrokerBrowserStateResponse> {
    const current = this.browserLeases.get(leaseOwner) ?? 0;
    if (current <= 1) {
      this.browserLeases.delete(leaseOwner);
    } else {
      this.browserLeases.set(leaseOwner, current - 1);
    }

    if (this.totalBrowserRefs() === 0 && this.browserActive && this.browserIdleTimer === null) {
      const timer = setTimeout(() => {
        this.browserIdleTimer = null;
        if (this.totalBrowserRefs() === 0 && this.browserActive) {
          this.browserActive = false;
          void this.browserDriver?.stop().catch(() => undefined);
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
      idle_reap_ms: this.browserIdleReapMs,
    };
  }

  shutdown(): void {
    if (this.browserIdleTimer !== null) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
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
    }
    this.persistentJobs.clear();
    if (this.browserActive) {
      this.browserActive = false;
      void this.browserDriver?.stop().catch(() => undefined);
    }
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
    if (snapshot.failed === true) {
      job.status = 'failed';
      job.endedAtMs = nowMs;
      job.handle = null;
      return;
    }
    if (snapshot.exitCode !== null) {
      job.status = 'exited';
      job.endedAtMs = nowMs;
      job.handle = null;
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
      job.status = 'killed';
      job.endedAtMs = nowMs;
    }
    if (handle) {
      try {
        void Promise.resolve(handle.kill()).catch(() => undefined);
      } catch {
        // ignore kill failures during expiry
      }
    }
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
