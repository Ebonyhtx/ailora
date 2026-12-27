import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AiloraError, HostAgentInstallJobSchema, type HostAgentInstallJob } from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { resolveHostExecutableOnPath } from './host-agent-detect.js';
import {
  findKnownExternalAgentSpec,
  resolveHostAgentToolsRoot,
  terminateChildProcessTree,
} from './host-agent-paths.js';

const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const MAX_LOG_TAIL_CHARS = 3000;

export interface HostAgentInstallSpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface HostAgentInstallerOptions {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onCompleted?: ((agentId: string) => void) | undefined;
  readonly spawnInstall?: ((input: HostAgentInstallSpawnInput) => ChildProcess) | undefined;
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

function buildInstallerEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const sanitized = buildWorkerChildEnv(baseEnv);
  // Allow operator-configured network proxy/registry settings for npm package downloads
  // without exposing any Ailora secrets, tokens, or vault keys.
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'npm_config_registry',
    'NPM_CONFIG_REGISTRY',
  ]) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      sanitized[key] = value;
    }
  }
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

/**
 * ADR-0102 approval-gated 1-click official CLI installer.
 * Resolves npm package names exclusively from the closed `KNOWN_EXTERNAL_AGENT_CLIS` catalog
 * and installs into `<dataDir>/host-agent-tools` without `sudo`, `shell: true`, or global writes.
 */
export class HostAgentInstaller {
  private readonly dataDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly onCompleted: ((agentId: string) => void) | undefined;
  private readonly spawnInstall: ((input: HostAgentInstallSpawnInput) => ChildProcess) | undefined;
  private readonly jobs = new Map<string, InternalInstallJob>();

  constructor(options: HostAgentInstallerOptions) {
    this.dataDir = options.dataDir;
    this.baseEnv = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = Math.max(
      5_000,
      Math.min(300_000, options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS),
    );
    this.onCompleted = options.onCompleted;
    this.spawnInstall = options.spawnInstall;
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
    if (!spec.auto_installable || spec.npm_packages.length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `${spec.display_name} does not support 1-click npm installation`,
      );
    }
    const packages =
      input.bridgeOnly && spec.bridge_npm_packages.length > 0
        ? spec.bridge_npm_packages
        : spec.npm_packages;

    const key = spec.id.toLowerCase();
    const existing = this.jobs.get(key);
    if (existing && existing.status === 'running') {
      throw new AiloraError('ERR_CONFLICT', `${spec.display_name} is already installing`, {
        httpStatus: 409,
        retryable: true,
      });
    }
    // Enforce single active install across the shared `<dataDir>/host-agent-tools` npm prefix so
    // parallel npm invocations cannot corrupt package.json/lockfile or hit Windows EBUSY locks.
    const activeOther = [...this.jobs.values()].find((job) => job.status === 'running');
    if (activeOther) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Another CLI installation (${activeOther.agentId}) is already in progress`,
        { httpStatus: 409, retryable: true },
      );
    }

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

    const args = [
      ...execPrefixArgs,
      'install',
      '--prefix',
      toolsRoot,
      '--no-audit',
      '--no-fund',
      '--loglevel=warn',
      ...packages,
    ];
    const installEnv = buildInstallerEnv(this.baseEnv);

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

  async shutdown(): Promise<void> {
    const running = [...this.jobs.values()].filter((job) => job.status === 'running');
    await Promise.all(
      running.map(async (job) => {
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        const child = job.child;
        job.child = null;
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = 'ERR_SHUTDOWN';
        job.errorMessage = 'Server shut down during installation';
        job.detachLogListeners?.();
        job.detachLogListeners = null;
        job.rawLogTail = '';
        if (child) {
          await terminateChildProcessTree(child, this.platform);
        }
      }),
    );
  }
}
