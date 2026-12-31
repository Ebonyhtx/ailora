import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  AiloraError,
  KNOWN_EXTERNAL_AGENT_CLIS,
  LocalHostRunnerStatusSchema,
  type HostAgentCredentialEnvVar,
  type LocalHostRunnerStatus,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import {
  appendAuditLog,
  appendEventLog,
  createRunnerPairingCode,
  getRunnerDeviceById,
  revokeRunnerDevice,
} from '../db/index.js';
import type { RunnerRegistry } from './runner-registry.js';
import {
  buildHostAgentPathEnv,
  findKnownExternalAgentSpec,
  hostAgentVaultHandle,
  isPathInsideDir,
  managedAgentEnvVarKey,
  resolveDefaultExternalWorkspace,
  resolveLocalRunnerDir,
  terminateChildProcessTree,
  type HostAgentVaultCredentialsPort,
} from './host-agent-paths.js';

const SENSITIVE_WORKSPACE_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.password-store',
  '.1password',
  'keychains',
  '.ailora-runner',
  'local-runner',
  'vault',
]);

interface LocalRunnerManifest {
  enabled: boolean;
  device_id: string | null;
  display_name: string;
  workspaces: string[];
  profile_ids: string[];
}

export interface SameHostRunnerManagerOptions {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly runnerRegistry: RunnerRegistry;
  readonly getServerPort: () => number;
  readonly vaultCredentials?: HostAgentVaultCredentialsPort | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly homeDir?: string | undefined;
  readonly runnerCliPath?: string | undefined;
  readonly onStateChanged?: (() => void) | undefined;
  readonly logger?: {
    info?(meta: Record<string, unknown>, msg: string): void;
    warn?(meta: Record<string, unknown>, msg: string): void;
  };
}

function writePrivateJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Non-POSIX filesystems may ignore chmod.
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort
  }
  renameSync(tmp, filePath);
}

function isReadableRegularFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.R_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export interface ResolveBundledRunnerCliPathOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly moduleDir?: string | undefined;
  readonly execPath?: string | undefined;
  readonly cwd?: string | undefined;
}

export function resolveBundledRunnerCliPath(
  options: ResolveBundledRunnerCliPathOptions = {},
): string {
  const env = options.env ?? process.env;
  const here = options.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const execDir = dirname(options.execPath ?? process.execPath);
  const cwd = options.cwd ?? process.cwd();

  const explicitRaw = env['AILORA_RUNNER_CLI_PATH']?.trim();
  if (explicitRaw && !explicitRaw.includes('\0')) {
    const explicitResolved = resolve(cwd, explicitRaw);
    if (isReadableRegularFile(explicitResolved)) {
      return explicitResolved;
    }
  }

  const candidates = [
    // Standalone packaged / installed layouts sibling to server module or dist
    resolve(here, '..', '..', 'ailora-runner', 'dist', 'cli.js'),
    resolve(here, '..', '..', 'ailora-runner', 'cli.js'),
    resolve(here, '..', '..', 'runner', 'dist', 'cli.js'),
    resolve(here, '..', '..', 'runner', 'cli.js'),
    resolve(here, '..', '..', '..', 'ailora-runner', 'dist', 'cli.js'),
    resolve(here, '..', '..', '..', 'ailora-runner', 'cli.js'),
    resolve(here, '..', '..', '..', 'services', 'ailora-runner', 'dist', 'cli.js'),
    // Dev/VPS monorepo layout: apps/server/{src,dist}/orchestrator -> services/ailora-runner/dist/cli.js
    resolve(here, '..', '..', '..', '..', 'services', 'ailora-runner', 'dist', 'cli.js'),
    // Standalone packaged binary / resources layouts relative to process.execPath
    resolve(execDir, 'ailora-runner', 'dist', 'cli.js'),
    resolve(execDir, 'ailora-runner', 'cli.js'),
    resolve(execDir, 'resources', 'ailora-runner', 'dist', 'cli.js'),
    resolve(execDir, 'resources', 'ailora-runner', 'cli.js'),
    resolve(execDir, 'resources', 'services', 'ailora-runner', 'dist', 'cli.js'),
    resolve(execDir, '..', 'ailora-runner', 'dist', 'cli.js'),
    resolve(execDir, '..', 'services', 'ailora-runner', 'dist', 'cli.js'),
    // Working-directory fallbacks
    resolve(cwd, 'services', 'ailora-runner', 'dist', 'cli.js'),
    resolve(cwd, 'ailora-runner', 'dist', 'cli.js'),
    resolve(cwd, 'ailora-runner', 'cli.js'),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isReadableRegularFile(candidate)) return candidate;
  }

  if (explicitRaw && !explicitRaw.includes('\0')) {
    return resolve(cwd, explicitRaw);
  }
  return resolve(here, '..', '..', '..', '..', 'services', 'ailora-runner', 'dist', 'cli.js');
}

function canonicalizeNearestPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  let probe = dirname(resolved);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!existsSync(probe)) return resolved;
  try {
    return resolve(realpathSync(probe), relative(probe, resolved));
  } catch {
    return resolved;
  }
}

function assertNotSymlinkIfPresent(targetPath: string, label: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', `${label} cannot be a symlink`);
    }
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && code !== 'ENOENT') {
      throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', `Cannot inspect ${label}`);
    }
  }
}

function hasSymlinkSegmentInside(rootCanonical: string, targetResolved: string): boolean {
  const rel = relative(rootCanonical, targetResolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  let current = rootCanonical;
  for (const part of rel.split(/[/\\]+/).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function validateSafeLocalWorkspace(
  rawPath: string,
  options: {
    readonly homeDir: string;
    readonly dataDir: string;
    readonly localRunnerDir: string;
    readonly platform: NodeJS.Platform;
  },
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Workspace must be an absolute directory path',
    );
  }
  const resolved = resolve(trimmed);
  const root = parse(resolved).root;
  if (resolved === root || resolved.replace(/[\\/]+$/, '') === root.replace(/[\\/]+$/, '')) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Filesystem root cannot be a workspace');
  }
  const home = canonicalizeNearestPath(options.homeDir);
  const resolvedDataDir = resolve(options.dataDir);
  const canonDataDir = canonicalizeNearestPath(options.dataDir);
  const canonLocalRunner = canonicalizeNearestPath(options.localRunnerDir);
  // Anchor external-workspaces strictly to canonDataDir WITHOUT following a symlink (even dangling).
  const expectedExternal = join(canonDataDir, 'external-workspaces');
  const lexicalExternal = join(resolvedDataDir, 'external-workspaces');
  assertNotSymlinkIfPresent(expectedExternal, 'external-workspaces root');
  if (resolved === home || isPathInsideDir(home, resolved, options.platform)) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Home directory or ancestor cannot be a workspace',
    );
  }
  if (
    isPathInsideDir(resolved, canonLocalRunner, options.platform) ||
    isPathInsideDir(canonLocalRunner, resolved, options.platform)
  ) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Workspace cannot overlap private runner configuration directory',
    );
  }
  let lstat;
  try {
    lstat = lstatSync(resolved);
  } catch {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace directory does not exist');
  }
  if (lstat.isSymbolicLink()) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Symlink paths cannot be used as a workspace');
  }
  const real = realpathSync(resolved);
  const realRoot = parse(real).root;
  if (real === realRoot || real.replace(/[\\/]+$/, '') === realRoot.replace(/[\\/]+$/, '')) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Filesystem root cannot be a workspace');
  }
  if (real === home || isPathInsideDir(home, real, options.platform)) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Home directory or ancestor cannot be a workspace',
    );
  }
  if (
    resolved === canonDataDir ||
    isPathInsideDir(canonDataDir, resolved, options.platform) ||
    resolved === resolvedDataDir ||
    isPathInsideDir(resolvedDataDir, resolved, options.platform) ||
    real === canonDataDir ||
    isPathInsideDir(canonDataDir, real, options.platform)
  ) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Ailora data directory root or ancestor cannot be a workspace',
    );
  }
  const touchesDataDir =
    isPathInsideDir(real, canonDataDir, options.platform) ||
    isPathInsideDir(resolved, canonDataDir, options.platform) ||
    isPathInsideDir(resolved, resolvedDataDir, options.platform);
  if (touchesDataDir) {
    const matchedExternalRoot = isPathInsideDir(resolved, expectedExternal, options.platform)
      ? expectedExternal
      : isPathInsideDir(resolved, lexicalExternal, options.platform)
        ? lexicalExternal
        : null;
    const insideExternal =
      matchedExternalRoot !== null &&
      isPathInsideDir(real, expectedExternal, options.platform) &&
      !isPathInsideDir(expectedExternal, real, options.platform) &&
      !hasSymlinkSegmentInside(matchedExternalRoot, resolved);
    if (!insideExternal) {
      throw new AiloraError(
        'ERR_WORKSPACE_FORBIDDEN',
        'Internal Ailora data directories cannot be mounted as an agent workspace',
      );
    }
  }
  const stat = statSync(real);
  if (!stat.isDirectory()) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace path must be a directory');
  }
  for (const seg of real.split(/[/\\]+/).filter(Boolean)) {
    if (SENSITIVE_WORKSPACE_SEGMENTS.has(seg.toLowerCase())) {
      throw new AiloraError(
        'ERR_WORKSPACE_FORBIDDEN',
        `Sensitive directory "${seg}" cannot be used as a workspace`,
      );
    }
  }
  if (
    isPathInsideDir(real, canonLocalRunner, options.platform) ||
    isPathInsideDir(canonLocalRunner, real, options.platform)
  ) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Workspace cannot overlap private runner configuration directory',
    );
  }
  return real;
}

/**
 * ADR-0102 zero-terminal same-host ACP runner manager.
 * Supervises an isolated loopback `ailora-runner` child process connecting to `ws://127.0.0.1:<port>`
 * with private `0600` config/state under `<dataDir>/local-runner/` and an allowlisted default
 * workspace under `<dataDir>/external-workspaces/default`.
 */
export class SameHostRunnerManager {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private readonly runnerRegistry: RunnerRegistry;
  private readonly getServerPort: () => number;
  private readonly vaultCredentials: HostAgentVaultCredentialsPort | undefined;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly runnerCliPath: string;
  private readonly onStateChanged: (() => void) | undefined;
  private readonly logger: SameHostRunnerManagerOptions['logger'];

  private readonly localRunnerDir: string;
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly manifestPath: string;
  private readonly defaultWorkspace: string;

  private child: ChildProcess | null = null;
  private startedAt: string | null = null;
  private lastError: string | null = null;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private opLock: Promise<unknown> = Promise.resolve();

  constructor(options: SameHostRunnerManagerOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.runnerRegistry = options.runnerRegistry;
    this.getServerPort = options.getServerPort;
    this.vaultCredentials = options.vaultCredentials;
    this.baseEnv = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? homedir();
    this.runnerCliPath =
      options.runnerCliPath ?? resolveBundledRunnerCliPath({ env: this.baseEnv });
    this.onStateChanged = options.onStateChanged;
    this.logger = options.logger;

    this.localRunnerDir = resolveLocalRunnerDir(this.dataDir);
    this.configPath = join(this.localRunnerDir, 'config.json');
    this.statePath = join(this.localRunnerDir, 'state.json');
    this.manifestPath = join(this.localRunnerDir, 'manifest.json');
    this.defaultWorkspace = resolveDefaultExternalWorkspace(this.dataDir);
  }

  private readManifest(): LocalRunnerManifest | null {
    if (!existsSync(this.manifestPath)) return null;
    try {
      const stat = lstatSync(this.manifestPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return null;
      const raw = JSON.parse(
        readFileSync(this.manifestPath, 'utf8'),
      ) as Partial<LocalRunnerManifest>;
      return {
        enabled: raw.enabled === true,
        device_id: typeof raw.device_id === 'string' && raw.device_id ? raw.device_id : null,
        display_name:
          typeof raw.display_name === 'string' && raw.display_name.trim()
            ? raw.display_name.trim()
            : `${hostname() || 'Host'} (Local)`,
        workspaces: Array.isArray(raw.workspaces)
          ? raw.workspaces.filter((w): w is string => typeof w === 'string' && w.length > 0)
          : [],
        profile_ids: Array.isArray(raw.profile_ids)
          ? raw.profile_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [],
      };
    } catch {
      return null;
    }
  }

  getStatus(): LocalHostRunnerStatus {
    const manifest = this.readManifest();
    const deviceId = manifest?.device_id ?? null;
    const online = Boolean(deviceId && this.runnerRegistry.isOnline(deviceId));
    return LocalHostRunnerStatusSchema.parse({
      enabled: manifest?.enabled === true,
      running: Boolean(this.child && this.child.exitCode === null),
      online,
      device_id: deviceId,
      display_name: manifest?.display_name ?? null,
      workspaces: manifest?.workspaces ?? [],
      default_workspace: this.defaultWorkspace,
      profile_ids: manifest?.profile_ids ?? [],
      last_error: this.lastError,
      started_at: this.startedAt,
    });
  }

  private emitUpdated(deviceId: string | null): void {
    try {
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'runner_local_host',
        entityId: deviceId ?? 'local_host',
        payload: { device_id: deviceId, enabled: this.readManifest()?.enabled === true },
        createdAt: new Date().toISOString(),
      });
    } catch {
      // ignore during shutdown
    }
    this.onStateChanged?.();
  }

  private buildSanitizedRunnerEnv(): Record<string, string> {
    const withTools = buildHostAgentPathEnv(this.baseEnv, this.dataDir, this.platform);
    // Same-host runner connects strictly over loopback 127.0.0.1 and strips proxies from ACP children;
    // do not forward host proxy env vars (which may contain proxy credentials).
    return buildWorkerChildEnv(withTools);
  }

  private buildVaultScopedEnvForChild(): Record<string, string> {
    const env = this.buildSanitizedRunnerEnv();
    env['AILORA_MANAGED_RUNNER'] = '1';
    if (!this.vaultCredentials || !this.vaultCredentials.isUnlocked()) return env;
    for (const spec of KNOWN_EXTERNAL_AGENT_CLIS) {
      for (const opt of spec.credential_env_options) {
        const handle = hostAgentVaultHandle(spec.id, opt.env_var);
        if (!this.vaultCredentials.hasSecret(handle)) continue;
        const secret = this.vaultCredentials.getSecret(handle);
        if (secret && secret.trim().length > 0) {
          env[managedAgentEnvVarKey(spec.id, opt.env_var)] = secret;
        }
      }
    }
    return env;
  }

  private patchConfigPassthroughVarNames(): string[] {
    const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as {
      agent_profiles?: Array<{ id?: string; passthrough_env_vars?: HostAgentCredentialEnvVar[] }>;
    };
    const profileIds: string[] = [];
    const vaultReady = Boolean(this.vaultCredentials && this.vaultCredentials.isUnlocked());
    if (Array.isArray(raw.agent_profiles)) {
      for (const profile of raw.agent_profiles) {
        if (!profile || typeof profile.id !== 'string') continue;
        profileIds.push(profile.id);
        const spec = findKnownExternalAgentSpec(profile.id);
        if (spec && spec.credential_env_options.length > 0 && vaultReady && this.vaultCredentials) {
          const bound = spec.credential_env_options
            .filter((opt) =>
              this.vaultCredentials!.hasSecret(hostAgentVaultHandle(spec.id, opt.env_var)),
            )
            .map((opt) => opt.env_var);
          if (bound.length > 0) {
            profile.passthrough_env_vars = bound;
          } else {
            delete profile.passthrough_env_vars;
          }
        } else {
          delete profile.passthrough_env_vars;
        }
      }
    }
    writePrivateJson(this.configPath, raw);
    return profileIds;
  }

  private async stopChildOnly(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const existing = this.child;
    this.child = null;
    this.startedAt = null;
    await terminateChildProcessTree(existing, this.platform);
  }

  private spawnManagedDaemon(): void {
    if (!existsSync(this.runnerCliPath)) {
      this.lastError = 'Built ailora-runner CLI was not found (run pnpm build)';
      return;
    }
    if (!existsSync(this.configPath) || !existsSync(this.statePath)) {
      this.lastError = 'Same-host runner config/state is missing';
      return;
    }
    this.stopping = false;
    const childEnv = this.buildVaultScopedEnvForChild();
    const child = spawn(
      process.execPath,
      [this.runnerCliPath, 'start', '--config', this.configPath],
      {
        env: childEnv,
        shell: false,
        windowsHide: true,
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    this.child = child;
    this.startedAt = new Date().toISOString();
    this.lastError = null;
    // Reset backoff counter after 60s of sustained healthy uptime so scattered crashes over
    // weeks of 7x24 operation never permanently disable the same-host runner (ADR-0111).
    const healthyTimer = setTimeout(() => {
      if (this.child === child && !this.stopping) {
        this.restartAttempts = 0;
      }
    }, 60_000);
    healthyTimer.unref?.();

    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail =
        `${stderrTail}${typeof chunk === 'string' ? chunk : chunk.toString('utf8')}`.slice(-1024);
    });
    child.once('error', (err) => {
      clearTimeout(healthyTimer);
      if (this.child !== child) return;
      this.child = null;
      this.startedAt = null;
      this.lastError = err.message.slice(0, 400);
      this.logger?.warn?.({ error: this.lastError }, 'runner.local_host.spawn_error');
    });
    child.once('exit', (code, signal) => {
      clearTimeout(healthyTimer);
      if (this.child !== child) return;
      this.child = null;
      this.startedAt = null;
      if (this.stopping) return;
      this.lastError = `Same-host runner exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.logger?.warn?.(
        { code, signal, tail: stderrTail.slice(-240) },
        'runner.local_host.exited_unexpectedly',
      );
      const manifest = this.readManifest();
      if (!manifest?.enabled || !manifest.device_id) return;
      const device = getRunnerDeviceById(this.db, manifest.device_id);
      if (!device || device.revoked_at) return;
      if (this.restartAttempts >= 5) return;
      this.restartAttempts += 1;
      const delayMs = Math.min(15_000, 1000 * 2 ** (this.restartAttempts - 1));
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.stopping) return;
        const fresh = this.readManifest();
        if (fresh?.enabled && !this.child) {
          this.spawnManagedDaemon();
        }
      }, delayMs);
      this.restartTimer.unref?.();
    });
  }

  private async waitUntilOnline(deviceId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.runnerRegistry.isOnline(deviceId)) return true;
      if (!this.child || this.child.exitCode !== null) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.runnerRegistry.isOnline(deviceId);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opLock.then(fn, fn);
    this.opLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async enable(input: {
    readonly workspaces?: readonly string[] | undefined;
    readonly agents?: readonly string[] | undefined;
    readonly displayName?: string | undefined;
    readonly actorDeviceId?: string | null | undefined;
  }): Promise<LocalHostRunnerStatus> {
    return this.enqueue(async () => {
      if (!existsSync(this.runnerCliPath)) {
        throw new AiloraError(
          'ERR_RUNNER_UNAVAILABLE',
          'Built ailora-runner CLI not found (run pnpm build first)',
          { httpStatus: 503 },
        );
      }
      const port = this.getServerPort();
      if (!Number.isInteger(port) || port <= 0) {
        throw new AiloraError('ERR_RUNNER_UNAVAILABLE', 'Local server port is not bound yet', {
          httpStatus: 503,
        });
      }

      if (input.agents && input.agents.length > 0) {
        for (const agentId of input.agents) {
          if (!findKnownExternalAgentSpec(agentId)) {
            throw new AiloraError('ERR_VALIDATION', `Unknown external agent "${agentId}"`);
          }
        }
      }

      const useDefaultWorkspace = !input.workspaces || input.workspaces.length === 0;
      if (useDefaultWorkspace) {
        const canonDataDir = canonicalizeNearestPath(this.dataDir);
        const expectedExternal = join(canonDataDir, 'external-workspaces');
        assertNotSymlinkIfPresent(expectedExternal, 'external-workspaces root');
        assertNotSymlinkIfPresent(join(expectedExternal, 'default'), 'default external workspace');
        mkdirSync(this.defaultWorkspace, { recursive: true, mode: 0o700 });
      }
      const requestedWorkspaces = useDefaultWorkspace ? [this.defaultWorkspace] : input.workspaces!;
      const canonicalWorkspaces = requestedWorkspaces.map((ws) =>
        validateSafeLocalWorkspace(ws, {
          homeDir: this.homeDir,
          dataDir: this.dataDir,
          localRunnerDir: this.localRunnerDir,
          platform: this.platform,
        }),
      );

      // Cleanly replace any existing managed same-host runner registration and persist
      // disabled state before invoking `pair` so a mid-pair failure never leaves a stale manifest.
      const prior = this.readManifest();
      await this.stopChildOnly();
      if (prior?.device_id) {
        try {
          revokeRunnerDevice(this.db, prior.device_id);
          this.runnerRegistry.revokeDevice(prior.device_id);
        } catch {
          // best effort
        }
      }
      if (prior) {
        writePrivateJson(this.manifestPath, {
          ...prior,
          enabled: false,
          device_id: null,
        });
      }

      const displayName =
        input.displayName?.trim() || `${hostname() || 'This Host'} · Local Runner`;
      const pairing = createRunnerPairingCode(this.db, {
        createdByDeviceId: input.actorDeviceId ?? null,
        ttlSeconds: 120,
      });

      const pairArgs = [
        this.runnerCliPath,
        'pair',
        `--server=ws://127.0.0.1:${port}`,
        `--code=${pairing.pairing_code}`,
        `--name=${displayName}`,
        `--config=${this.configPath}`,
        `--state=${this.statePath}`,
        '--allow-insecure-loopback',
        '--no-start',
      ];
      for (const ws of canonicalWorkspaces) {
        pairArgs.push(`--workspace=${ws}`);
      }
      if (input.agents && input.agents.length > 0) {
        pairArgs.push(`--agent=${input.agents.join(',')}`);
      }

      const pairEnv = this.buildSanitizedRunnerEnv();
      try {
        await new Promise<void>((resolvePair, rejectPair) => {
          execFile(
            process.execPath,
            pairArgs,
            {
              env: pairEnv,
              shell: false,
              windowsHide: true,
              timeout: 25_000,
              maxBuffer: 256 * 1024,
            },
            (err, _stdout, stderr) => {
              if (!err) {
                resolvePair();
                return;
              }
              const errText = String(stderr || err.message || 'Same-host pairing failed');
              if (errText.includes('ERR_AGENT_NOT_FOUND')) {
                rejectPair(
                  new AiloraError(
                    'ERR_AGENT_NOT_FOUND',
                    'No ready ACP external CLI found on this host. Install one first.',
                    { httpStatus: 400 },
                  ),
                );
                return;
              }
              rejectPair(
                new AiloraError('ERR_RUNNER_PAIRING_FAILED', errText.slice(0, 320), {
                  httpStatus: 500,
                }),
              );
            },
          );
        });
      } catch (err) {
        this.lastError =
          err instanceof Error ? err.message.slice(0, 400) : 'Same-host pairing failed';
        this.emitUpdated(null);
        throw err;
      }

      const profileIds = this.patchConfigPassthroughVarNames();
      const stateRaw = JSON.parse(readFileSync(this.statePath, 'utf8')) as { device_id?: string };
      const deviceId = typeof stateRaw.device_id === 'string' ? stateRaw.device_id : null;
      if (!deviceId) {
        throw new AiloraError(
          'ERR_RUNNER_PAIRING_FAILED',
          'Managed runner state missing device_id',
        );
      }

      const manifest: LocalRunnerManifest = {
        enabled: true,
        device_id: deviceId,
        display_name: displayName,
        workspaces: canonicalWorkspaces,
        profile_ids: profileIds,
      };
      writePrivateJson(this.manifestPath, manifest);

      this.restartAttempts = 0;
      this.spawnManagedDaemon();
      await this.waitUntilOnline(deviceId, 4_000);

      appendAuditLog(this.db, {
        actor: input.actorDeviceId ?? 'user',
        plane: 'interaction',
        action: 'runner.local_host.enabled',
        targetRef: deviceId,
        metadata: {
          device_id: deviceId,
          profile_count: profileIds.length,
          workspace_count: canonicalWorkspaces.length,
        },
      });
      this.emitUpdated(deviceId);
      return this.getStatus();
    });
  }

  async disable(
    options: {
      readonly actorDeviceId?: string | null | undefined;
      readonly skipRevoke?: boolean;
    } = {},
  ): Promise<LocalHostRunnerStatus> {
    return this.enqueue(async () => {
      const prior = this.readManifest();
      await this.stopChildOnly();
      if (!options.skipRevoke && prior?.device_id) {
        try {
          revokeRunnerDevice(this.db, prior.device_id);
          this.runnerRegistry.revokeDevice(prior.device_id);
        } catch {
          // best effort
        }
      }
      if (prior) {
        writePrivateJson(this.manifestPath, {
          ...prior,
          enabled: false,
          device_id: null,
        });
      }
      this.lastError = null;
      if (!options.skipRevoke && prior?.device_id) {
        appendAuditLog(this.db, {
          actor: options.actorDeviceId ?? 'user',
          plane: 'interaction',
          action: 'runner.local_host.disabled',
          targetRef: prior.device_id,
          metadata: { device_id: prior.device_id },
        });
      }
      this.emitUpdated(null);
      return this.getStatus();
    });
  }

  async startIfEnabled(): Promise<void> {
    await this.enqueue(async () => {
      const manifest = this.readManifest();
      if (!manifest?.enabled || !manifest.device_id) return;
      if (!existsSync(this.configPath) || !existsSync(this.statePath)) return;
      const device = getRunnerDeviceById(this.db, manifest.device_id);
      if (!device || device.revoked_at) return;
      if (this.child && this.child.exitCode === null) return;
      this.restartAttempts = 0;
      this.spawnManagedDaemon();
      await this.waitUntilOnline(manifest.device_id, 3_000);
    });
  }

  async reloadIfRunning(): Promise<void> {
    await this.enqueue(async () => {
      const manifest = this.readManifest();
      if (!manifest?.enabled || !manifest.device_id) return;
      if (!existsSync(this.configPath) || !existsSync(this.statePath)) return;
      const device = getRunnerDeviceById(this.db, manifest.device_id);
      if (!device || device.revoked_at) return;
      await this.stopChildOnly();
      this.patchConfigPassthroughVarNames();
      this.restartAttempts = 0;
      this.spawnManagedDaemon();
      await this.waitUntilOnline(manifest.device_id, 3_000);
      this.emitUpdated(manifest.device_id);
    });
  }

  async shutdown(): Promise<void> {
    await this.enqueue(async () => {
      await this.stopChildOnly();
    });
  }
}
