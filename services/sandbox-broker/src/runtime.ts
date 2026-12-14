import { execFile, spawn } from 'node:child_process';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  type BrokerBrowserStateResponse,
  type BrokerExecRequest,
  type BrokerExecResponse,
  type BrokerHealthResponse,
} from '@ailora/protocol';
import {
  BROWSER_IDLE_REAP_MS,
  MAX_CONCURRENT_SANDBOX_JOBS,
  MAX_SANDBOX_OUTPUT_BYTES,
  buildHardenedDockerArgs,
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

export interface BrowserLifecycleDriver {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export class DockerCliRunner implements SandboxProcessRunner {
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
        resolve({
          exitCode: code,
          timedOut,
          oomKilled: code === 137 && !timedOut,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          truncated,
        });
      });
    });
  }

  async killContainer(containerName: string): Promise<void> {
    await new Promise<void>((resolve) => {
      execFile('docker', ['kill', containerName], { timeout: 5000 }, () => {
        resolve();
      });
    });
  }
}

export interface BrokerRuntimeOptions {
  readonly dataHostDir: string;
  readonly allowedImages?: readonly string[] | undefined;
  readonly maxConcurrentJobs?: number | undefined;
  readonly browserIdleReapMs?: number | undefined;
  readonly runner?: SandboxProcessRunner | undefined;
  readonly browserDriver?: BrowserLifecycleDriver | undefined;
}

/**
 * Coordinates isolated sandbox jobs (`max 2` concurrent) and lazy ref-counted browser sidecars.
 */
export class SandboxBrokerRuntime {
  private readonly allowedImages: readonly string[];
  private readonly maxConcurrentJobs: number;
  private readonly browserIdleReapMs: number;
  private readonly runner: SandboxProcessRunner;
  private readonly browserDriver: BrowserLifecycleDriver | undefined;

  private readonly activeJobs = new Map<
    string,
    { readonly containerName: string; readonly abortController: AbortController }
  >();
  private readonly browserLeases = new Map<string, number>();
  private browserActive = false;
  private browserIdleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: BrokerRuntimeOptions) {
    this.allowedImages = options.allowedImages ?? [DEFAULT_SANDBOX_IMAGE];
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? MAX_CONCURRENT_SANDBOX_JOBS;
    this.browserIdleReapMs = options.browserIdleReapMs ?? BROWSER_IDLE_REAP_MS;
    this.runner = options.runner ?? new DockerCliRunner();
    this.browserDriver = options.browserDriver;
  }

  health(): BrokerHealthResponse {
    return {
      status: 'ok',
      active_jobs: this.activeJobs.size,
      max_concurrent_jobs: this.maxConcurrentJobs,
      browser_active: this.browserActive,
    };
  }

  async execJob(rawRequest: BrokerExecRequest): Promise<BrokerExecResponse> {
    const { request, containerName, dockerArgs } = buildHardenedDockerArgs(rawRequest, {
      dataHostDir: this.options.dataHostDir,
      allowedImages: this.allowedImages,
    });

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

    try {
      const res = await this.runner.runContainer({
        containerName,
        dockerArgs,
        timeoutMs: request.timeout_ms,
        maxOutputBytes: MAX_SANDBOX_OUTPUT_BYTES,
        signal: abortController.signal,
        ...(request.stdin_text !== undefined ? { stdinText: request.stdin_text } : {}),
      });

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
    if (this.browserActive) {
      this.browserActive = false;
      void this.browserDriver?.stop().catch(() => undefined);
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
