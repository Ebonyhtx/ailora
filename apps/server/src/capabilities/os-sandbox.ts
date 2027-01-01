/**
 * Optional OS-level kernel sandbox wrapper powered by `@anthropic-ai/sandbox-runtime`
 * (Linux `bubblewrap` + `socat` or macOS Seatbelt) for zero-Docker `LocalWorkspaceExecClient`
 * (ADR-0115).
 *
 * Security invariants:
 * - Controlled via `AILORA_OS_SANDBOX=auto|off|required` (default `'auto'`).
 * - Active only on Linux/macOS when runtime dependencies (`bwrap` + `socat` with working
 *   unprivileged user namespaces, or macOS `sandbox-exec`) verify cleanly.
 * - Fails closed (`ERR_SANDBOX_BROKER_UNAVAILABLE`) when `AILORA_OS_SANDBOX=required` and the
 *   kernel sandbox is unavailable; degrades honestly (`active: false`) on Windows or restricted
 *   containers so callers can report `os_sandbox_active` truthfully.
 * - Denies reads of host secret directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, Ailora vault,
 *   local-runner tokens, host-agent-tools) and scopes writes strictly to the task workspace dirs.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { AiloraError, SANDBOX_SKILLS_MOUNT_ROOT } from '@ailora/protocol';
import { resolveVaultSealKeyPath } from '../vault/index.js';

export type OsSandboxMode = 'auto' | 'off' | 'required';

export interface ReadOnlyBindMount {
  readonly source: string;
  readonly target: string;
}

export interface OsSandboxProbeResult {
  readonly mode: OsSandboxMode;
  readonly supported: boolean;
  readonly active: boolean;
  readonly platform: NodeJS.Platform;
  readonly reason: string;
}

export interface OsSandboxWrapInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly dataDir: string;
  readonly allowWritePaths: readonly string[];
  readonly allowReadPaths?: readonly string[] | undefined;
  /**
   * ADR-0123: When true (e.g. `'research'` template), enforces kernel `--ro-bind` over the entire
   * `<dataDir>/workspace` tree: strips all `<dataDir>/workspace` paths from `allowWritePaths` and
   * places `<dataDir>/workspace` in `allowReadPaths` + `denyWrite` so only isolated temp/cache
   * dirs outside `workspace/` remain writable.
   */
  readonly readOnlyWorkspace?: boolean | undefined;
  readonly readOnlyBinds?: readonly ReadOnlyBindMount[] | undefined;
  readonly readOnlyBindChdir?: string | undefined;
  readonly networkProfile?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly probeOverride?: OsSandboxProbeResult | undefined;
  readonly wrapCommandFn?:
    | ((
        command: string,
        shell: string,
        config: Partial<SandboxRuntimeConfig>,
        signal?: AbortSignal,
      ) => Promise<string>)
    | undefined;
}

export interface OsSandboxWrapResult {
  readonly executable: string;
  readonly args: readonly string[];
  readonly sandboxed: boolean;
  readonly appliedReadOnlyBinds: boolean;
  readonly reason: string;
  /** Releases per-command OS sandbox resources (e.g. Linux bwrap mount placeholders). */
  readonly cleanup: () => void;
}

export function parseOsSandboxMode(env: NodeJS.ProcessEnv = process.env): OsSandboxMode {
  const raw = (env['AILORA_OS_SANDBOX'] ?? 'auto').trim().toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'disabled') return 'off';
  if (raw === 'required' || raw === 'strict' || raw === 'enforce') return 'required';
  return 'auto';
}

export function shellQuotePosix(arg: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

const VALID_SKILL_MOUNT_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function toPosixNormPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function assertSafeBwrapBindTarget(target: string, allowedTargetRoot?: string): void {
  if (
    !target ||
    target.includes('\0') ||
    target.includes('..') ||
    target.includes('\\') ||
    /[\r\n]/.test(target)
  ) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Unsafe bwrap bind target "${target}"`);
  }
  const norm = toPosixNormPath(target);
  if (!norm.startsWith('/')) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `bwrap bind target "${target}" must be an absolute POSIX path`,
    );
  }
  const segments = norm.split('/').filter(Boolean);
  // Never emit nonexistent top-level root mountpoints (e.g. `/skills`, `/skills/<x>`, `/plugin-root`)
  // after `--ro-bind / /`: Linux bwrap fails with `Can't mkdir /skills: Read-only file system`.
  if (
    segments.length < 2 ||
    norm === '/plugin-root' ||
    norm === SANDBOX_SKILLS_MOUNT_ROOT ||
    norm.startsWith(`${SANDBOX_SKILLS_MOUNT_ROOT}/`)
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Disallowed root-level bwrap bind target "${target}" (must target an existing host mountpoint)`,
    );
  }
  if (allowedTargetRoot) {
    const normRoot = toPosixNormPath(allowedTargetRoot);
    if (!norm.startsWith(`${normRoot}/`)) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `bwrap bind target "${target}" escapes allowed mount root "${normRoot}"`,
      );
    }
  }
}

/**
 * Builds deterministic Linux `bwrap` arguments for read-only skill mounting onto existing host
 * mountpoint directories (`--ro-bind <source> <mountRoot>/<name>`), never creating nonexistent
 * top-level directories under read-only `/`.
 */
export function buildBwrapReadOnlySkillMountArgs(
  mounts: ReadonlyArray<{ readonly source: string; readonly mountName: string }>,
  mountRoot: string,
): string[] {
  if (mounts.length === 0) return [];
  const normRoot = toPosixNormPath(mountRoot);
  const rootSegments = normRoot.split('/').filter(Boolean);
  if (
    !normRoot.startsWith('/') ||
    normRoot.includes('..') ||
    normRoot.includes('\0') ||
    rootSegments.length < 2 ||
    normRoot === SANDBOX_SKILLS_MOUNT_ROOT ||
    normRoot === '/plugin-root'
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Unsupported skill mount root "${mountRoot}" (must be an existing non-root host mountpoint directory)`,
    );
  }
  const args: string[] = [];
  const seen = new Set<string>();
  for (const mount of mounts) {
    if (!VALID_SKILL_MOUNT_NAME_RE.test(mount.mountName) || mount.mountName.includes('..')) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Invalid skill mount name "${mount.mountName}"`,
      );
    }
    if (seen.has(mount.mountName)) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Duplicate skill mount name "${mount.mountName}"`,
      );
    }
    if (!mount.source || mount.source.includes('\0') || !isAbsolute(mount.source)) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Skill bind source must be an absolute path',
      );
    }
    seen.add(mount.mountName);
    const target = `${normRoot}/${mount.mountName}`;
    assertSafeBwrapBindTarget(target, normRoot);
    args.push('--ro-bind', mount.source, target);
  }
  return args;
}

/**
 * Injects validated read-only `--ro-bind` flags (and optional `--chdir` inside the bound mount)
 * into a `@anthropic-ai/sandbox-runtime` Linux `bwrap` command string right before `--dev /dev`
 * targeting existing host mountpoint directories (never nonexistent root paths after `--ro-bind / /`).
 */
export function injectBwrapReadOnlyBinds(
  wrappedCommand: string,
  binds: readonly ReadOnlyBindMount[],
  options: {
    readonly allowedTargetRoot?: string | undefined;
    readonly chdir?: string | undefined;
  } = {},
): { readonly command: string; readonly applied: boolean } {
  if (binds.length === 0) {
    return { command: wrappedCommand, applied: false };
  }
  const extraArgs: string[] = [];
  for (const bind of binds) {
    if (!bind.source || bind.source.includes('\0') || !isAbsolute(bind.source)) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', 'Invalid bwrap read-only bind source');
    }
    assertSafeBwrapBindTarget(bind.target, options.allowedTargetRoot);
    extraArgs.push('--ro-bind', bind.source, bind.target);
  }
  if (options.chdir) {
    assertSafeBwrapBindTarget(options.chdir, options.allowedTargetRoot);
    extraArgs.push('--chdir', options.chdir);
  }
  const marker = ' --dev /dev';
  const idx = wrappedCommand.indexOf(marker);
  if (idx === -1) {
    return { command: wrappedCommand, applied: false };
  }
  const quoted = extraArgs.map(shellQuotePosix).join(' ');
  return {
    command: `${wrappedCommand.slice(0, idx)} ${quoted}${wrappedCommand.slice(idx)}`,
    applied: true,
  };
}

function defaultLinuxBwrapWorks(): boolean {
  try {
    // Exercise the exact namespace flags `@anthropic-ai/sandbox-runtime` invokes so hosts
    // where unprivileged user/pid/net namespaces are blocked degrade honestly at probe time.
    execFileSync(
      'bwrap',
      [
        '--unshare-user',
        '--unshare-pid',
        '--unshare-net',
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        'true',
      ],
      {
        stdio: 'ignore',
        timeout: 3_000,
      },
    );
    return true;
  } catch {
    return false;
  }
}

let cachedProbe: OsSandboxProbeResult | null = null;
let cachedProbeKey: string | null = null;

export function resetOsSandboxCacheForTests(): void {
  cachedProbe = null;
  cachedProbeKey = null;
}

export async function probeOsSandboxSupport(
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly checkDependencies?:
      (() => Promise<{ errors: string[]; warnings: string[] }>) | undefined;
    readonly testLinuxBwrap?: (() => boolean) | undefined;
    readonly forceRefresh?: boolean | undefined;
  } = {},
): Promise<OsSandboxProbeResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const mode = parseOsSandboxMode(env);
  const cacheKey = `${platform}:${mode}`;

  if (
    !options.forceRefresh &&
    !options.checkDependencies &&
    !options.testLinuxBwrap &&
    cachedProbe &&
    cachedProbeKey === cacheKey
  ) {
    return cachedProbe;
  }

  const finish = (result: OsSandboxProbeResult): OsSandboxProbeResult => {
    if (!options.checkDependencies && !options.testLinuxBwrap) {
      cachedProbe = result;
      cachedProbeKey = cacheKey;
    }
    return result;
  };

  if (mode === 'off') {
    return finish({
      mode,
      supported: false,
      active: false,
      platform,
      reason: 'disabled_by_env',
    });
  }

  if (platform !== 'linux' && platform !== 'darwin') {
    return finish({
      mode,
      supported: false,
      active: false,
      platform,
      reason: 'unsupported_platform',
    });
  }

  if (options.platform === undefined && !SandboxManager.isSupportedPlatform()) {
    return finish({
      mode,
      supported: false,
      active: false,
      platform,
      reason: 'runtime_platform_unsupported',
    });
  }

  try {
    const depCheck = options.checkDependencies
      ? await options.checkDependencies()
      : await SandboxManager.checkDependenciesAsync();
    if (depCheck.errors.length > 0) {
      return finish({
        mode,
        supported: false,
        active: false,
        platform,
        reason: `missing_dependencies:${depCheck.errors.join('; ').slice(0, 160)}`,
      });
    }
  } catch (err) {
    return finish({
      mode,
      supported: false,
      active: false,
      platform,
      reason: `dependency_probe_failed:${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (platform === 'linux') {
    const bwrapOk = options.testLinuxBwrap ? options.testLinuxBwrap() : defaultLinuxBwrapWorks();
    if (!bwrapOk) {
      return finish({
        mode,
        supported: false,
        active: false,
        platform,
        reason: 'linux_bwrap_userns_unavailable',
      });
    }
  }

  return finish({
    mode,
    supported: true,
    active: true,
    platform,
    reason: platform === 'linux' ? 'linux_bubblewrap_ready' : 'darwin_seatbelt_ready',
  });
}

/**
 * Pre-creates every host mountpoint directory referenced by `readOnlyBinds` before spawning
 * Linux `bwrap` so `bwrap` never fails trying to create a directory beneath `--ro-bind / /`.
 */
export function ensureBwrapHostMountpoints(
  binds: readonly ReadOnlyBindMount[],
  allowedTargetRoot?: string,
): void {
  for (const bind of binds) {
    assertSafeBwrapBindTarget(bind.target, allowedTargetRoot);
    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(bind.target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Cannot inspect bwrap host mountpoint "${bind.target}"`,
        );
      }
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `bwrap host mountpoint "${bind.target}" must be a non-symlink directory`,
        );
      }
      continue;
    }
    mkdirSync(bind.target, { recursive: true });
  }
}

export function buildOsSandboxRuntimeConfig(input: {
  readonly dataDir: string;
  readonly allowWritePaths: readonly string[];
  readonly allowReadPaths?: readonly string[] | undefined;
  readonly readOnlyWorkspace?: boolean | undefined;
  readonly networkProfile?: string | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Partial<SandboxRuntimeConfig> {
  const env = input.baseEnv ?? process.env;
  const resolvedDataDir = resolve(input.dataDir);
  const sharedWorkspaceRoot = join(resolvedDataDir, 'workspace');
  // ADR-0115 / ADR-0123: Secret & authoritative state roots unconditionally blocked from both
  // reads and writes (never allowed in allowWrite or allowRead even if accidentally passed).
  const forbiddenSecretRoots = new Set<string>([
    join(resolvedDataDir, 'vault'),
    join(resolvedDataDir, 'memory'),
    join(resolvedDataDir, 'data'),
    join(resolvedDataDir, 'data', 'ailora.db'),
    join(resolvedDataDir, 'data', 'ailora.db-wal'),
    join(resolvedDataDir, 'data', 'ailora.db-shm'),
    join(resolvedDataDir, 'home'),
    join(resolvedDataDir, 'local-runner'),
    join(resolvedDataDir, 'host-agent-tools'),
    join(resolvedDataDir, 'voice'),
    join(resolvedDataDir, 'external-workspaces'),
    join(resolvedDataDir, 'ailora.db'),
    join(resolvedDataDir, 'ailora.db-wal'),
    join(resolvedDataDir, 'ailora.db-shm'),
  ]);
  const literalPaths = new Set<string>([
    ...forbiddenSecretRoots,
    join(resolvedDataDir, 'plugins'),
    join(resolvedDataDir, 'workspace', 'plugins'),
    join(resolvedDataDir, 'workspace', 'plugin-data'),
    join(resolvedDataDir, 'tasks'),
    join(resolvedDataDir, 'cache'),
  ]);

  // Block Ailora's external Vault master-key (`seal.key`) and config dir (ADR-0049 / ADR-0115).
  const sealKeyPath = resolveVaultSealKeyPath({
    env,
    platform: input.platform ?? process.platform,
  });
  literalPaths.add(sealKeyPath);
  forbiddenSecretRoots.add(sealKeyPath);
  const sealParent = dirname(sealKeyPath);
  if (basename(sealParent).toLowerCase() === 'ailora') {
    literalPaths.add(sealParent);
    forbiddenSecretRoots.add(sealParent);
  }
  const xdgConfigHome = env['XDG_CONFIG_HOME']?.trim();
  if (xdgConfigHome) {
    const xdgAilora = join(resolve(xdgConfigHome), 'ailora');
    literalPaths.add(xdgAilora);
    forbiddenSecretRoots.add(xdgAilora);
  }

  const blockedInternalDirs = Array.from(literalPaths).map((path) => ({
    path,
    literal: true as const,
  }));

  const isSameOrSubpath = (candidate: string, ancestor: string): boolean => {
    const normCandidate = resolve(candidate);
    const normAncestor = resolve(ancestor);
    if (normCandidate === normAncestor) return true;
    const prefix =
      normAncestor.endsWith('/') || normAncestor.endsWith('\\')
        ? normAncestor
        : `${normAncestor}${sep}`;
    return normCandidate.startsWith(prefix);
  };

  const isUnderForbiddenSecret = (candidate: string): boolean => {
    for (const secretRoot of forbiddenSecretRoots) {
      if (isSameOrSubpath(candidate, secretRoot)) {
        return true;
      }
    }
    return false;
  };

  const readOnlyWs = input.readOnlyWorkspace === true;
  const uniqueAllowWritePaths = Array.from(
    new Set(
      input.allowWritePaths
        .map((p) => resolve(p))
        .filter((p) => {
          if (!p || isUnderForbiddenSecret(p)) return false;
          // For read-only templates (`research`), strip all `<dataDir>/workspace` paths from
          // allowWrite so kernel `--ro-bind` holds over the entire shared workspace tree.
          if (readOnlyWs && isSameOrSubpath(p, sharedWorkspaceRoot)) return false;
          return true;
        }),
    ),
  );
  const uniqueAllowWrite = uniqueAllowWritePaths.map((path) => ({ path, literal: true as const }));

  const rawReadOnlyAllowRead = [
    ...(input.allowReadPaths ?? []),
    ...(readOnlyWs ? [sharedWorkspaceRoot] : []),
  ];
  const uniqueReadOnlyAllowReadPaths = Array.from(
    new Set(
      rawReadOnlyAllowRead
        .map((p) => resolve(p))
        .filter((p) => Boolean(p) && !isUnderForbiddenSecret(p)),
    ),
  );
  const uniqueReadOnlyAllowRead = uniqueReadOnlyAllowReadPaths.map((path) => ({
    path,
    literal: true as const,
  }));

  // Include non-secret `allowWritePaths` in `allowRead` (without adding them to `denyWrite`) so
  // macOS Seatbelt permits reading `<dataDir>/tasks/<run-id>`, `<dataDir>/workspace`, and
  // `workspace/plugin-data/<plugin>` carved out under `denyRead`; Linux `bwrap` skips redundant
  // `--ro-bind` for `restoredWrites`.
  const uniqueAllowRead = Array.from(
    new Set([...uniqueReadOnlyAllowReadPaths, ...uniqueAllowWritePaths]),
  ).map((path) => ({ path, literal: true as const }));

  // Writes outside `allowWrite` are default-deny (`--ro-bind / /` on Linux bwrap,
  // `(deny default)` on macOS Seatbelt). NEVER place any non-secret ancestor of an `allowWrite`
  // path (including `<dataDir>/workspace`, `<dataDir>/tasks` when a task dir is writable, or
  // `workspace/plugin-data` when a plugin's data dir is writable) in `denyWrite`, or
  // sandbox-runtime emits `--ro-bind` LAST and triggers `EROFS` on writable paths!
  // Conversely, when `<dataDir>/tasks` or `workspace/plugin-data` has NO writable descendant
  // (e.g. ADR-0123 shared workspace runs), it remains in `denyWrite` (read-only/blocked).
  const isAncestorOfAllowedWrite = (candidate: string): boolean =>
    uniqueAllowWritePaths.some((writePath) => isSameOrSubpath(writePath, candidate));
  const blockedWriteDirs = Array.from(literalPaths)
    .filter((dir) => forbiddenSecretRoots.has(dir) || !isAncestorOfAllowedWrite(dir))
    .map((path) => ({ path, literal: true as const }));

  const denyRead = [
    ...blockedInternalDirs,
    '~/.config/ailora',
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~/.kube',
    '~/.config/gcloud',
  ];
  const denyWrite = [...blockedWriteDirs, ...uniqueReadOnlyAllowRead, '~/.config/ailora'];

  const offline = !input.networkProfile || input.networkProfile === 'none';

  // For offline jobs, pass an explicit empty `network.allowedDomains` so Linux `bwrap --unshare-net`
  // and macOS Seatbelt cut off all sockets at the kernel level.
  // For network-enabled jobs (`build` / `egress`), omit `network` so `SandboxManager` enforces
  // full kernel filesystem + PID isolation without blackholing Ailora's host-side per-job
  // DNS-pinned SSRF `jobProxy` on `127.0.0.1:<ephemeralPort>` (ADR-0115).
  return {
    ...(offline
      ? {
          network: {
            allowedDomains: [],
            deniedDomains: [],
          },
        }
      : {}),
    filesystem: {
      allowWrite: uniqueAllowWrite,
      ...(uniqueAllowRead.length > 0 ? { allowRead: uniqueAllowRead } : {}),
      denyRead,
      denyWrite,
    },
  };
}

export interface SharedWorkspaceSandboxPolicy {
  readonly role: 'main' | 'worker' | 'browser' | 'research';
  readonly readOnlyWorkspace: boolean;
  readonly allowWritePaths: readonly string[];
  readonly allowReadPaths: readonly string[];
  readonly runtimeConfig: Partial<SandboxRuntimeConfig>;
}

/**
 * Builds the canonical ADR-0123 OS sandbox mount policy for `main` / `worker` / `browser`
 * (writable `<dataDir>/workspace`, zero `EROFS`, legacy `tasks/` read-only, `workspace/plugins` &
 * `workspace/plugin-data` blocked unless granted) vs `research` (`readOnlyWorkspace: true` ->
 * kernel-enforced `--ro-bind` on `<dataDir>/workspace`, only isolated temp/cache writable).
 */
export function buildSharedWorkspaceSandboxPolicy(input: {
  readonly dataDir: string;
  readonly role: 'main' | 'worker' | 'browser' | 'research';
  readonly runHomeDir: string;
  readonly cacheDir: string;
  readonly extraWritePaths?: readonly string[] | undefined;
  readonly extraReadPaths?: readonly string[] | undefined;
  readonly networkProfile?: string | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): SharedWorkspaceSandboxPolicy {
  const resolvedDataDir = resolve(input.dataDir);
  const sharedWorkspaceRoot = join(resolvedDataDir, 'workspace');
  const readOnlyWorkspace = input.role === 'research';
  const allowWritePaths = readOnlyWorkspace
    ? [resolve(input.runHomeDir), resolve(input.cacheDir)]
    : [
        sharedWorkspaceRoot,
        resolve(input.runHomeDir),
        resolve(input.cacheDir),
        ...(input.extraWritePaths ?? []).map((p) => resolve(p)),
      ];
  const allowReadPaths = [
    ...(readOnlyWorkspace ? [sharedWorkspaceRoot] : []),
    ...(input.extraReadPaths ?? []).map((p) => resolve(p)),
  ];
  const runtimeConfig = buildOsSandboxRuntimeConfig({
    dataDir: resolvedDataDir,
    allowWritePaths,
    allowReadPaths,
    readOnlyWorkspace,
    networkProfile: input.networkProfile,
    baseEnv: input.baseEnv,
    platform: input.platform,
  });
  return {
    role: input.role,
    readOnlyWorkspace,
    allowWritePaths,
    allowReadPaths,
    runtimeConfig,
  };
}

const NOOP_CLEANUP = (): void => {};

/**
 * Wraps a POSIX spawn spec with `@anthropic-ai/sandbox-runtime` when kernel sandboxing is active.
 * Fails closed when `AILORA_OS_SANDBOX=required` and unavailable; returns the original spawn spec
 * with `sandboxed: false` otherwise.
 */
/**
 * Pre-creates `<dataDir>/workspace/plugins` and `<dataDir>/workspace/plugin-data` (`0o700`) before
 * Linux `bwrap` wraps a command so `@anthropic-ai/sandbox-runtime` always mounts clean `--tmpfs`
 * over existing directories with zero 0-byte ghost-file race against `manage_plugins`.
 */
export function ensureBwrapWorkspacePluginBarrierDirs(dataDir: string): void {
  const workspaceRoot = join(resolve(dataDir), 'workspace');
  for (const segment of ['plugins', 'plugin-data'] as const) {
    const target = join(workspaceRoot, segment);
    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Cannot inspect workspace barrier directory "${target}"`,
        );
      }
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Workspace barrier directory "${target}" must be a non-symlink directory`,
        );
      }
      continue;
    }
    mkdirSync(target, { recursive: true, mode: 0o700 });
    try {
      chmodSync(target, 0o700);
    } catch {
      // Non-POSIX platforms ignore POSIX mode bits.
    }
  }
}

export async function wrapSpawnSpecWithOsSandbox(
  input: OsSandboxWrapInput,
): Promise<OsSandboxWrapResult> {
  const probe = input.probeOverride ?? (await probeOsSandboxSupport({ env: input.baseEnv }));
  if (!probe.active) {
    if (probe.mode === 'required') {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `AILORA_OS_SANDBOX=required but kernel OS sandbox is unavailable (${probe.reason})`,
      );
    }
    return {
      executable: input.executable,
      args: input.args,
      sandboxed: false,
      appliedReadOnlyBinds: false,
      reason: probe.reason,
      cleanup: NOOP_CLEANUP,
    };
  }

  const runtimeConfig = buildOsSandboxRuntimeConfig({
    dataDir: input.dataDir,
    allowWritePaths: input.allowWritePaths,
    allowReadPaths: input.allowReadPaths,
    readOnlyWorkspace: input.readOnlyWorkspace,
    networkProfile: input.networkProfile,
    baseEnv: input.baseEnv,
    platform: probe.platform,
  });

  const commandLine = [input.executable, ...input.args].map(shellQuotePosix).join(' ');
  const allowedMountRoot =
    probe.platform === 'linux' && input.dataDir.startsWith('/')
      ? `${toPosixNormPath(input.dataDir)}/cache/local-exec-skills`
      : toPosixNormPath(join(resolve(input.dataDir), 'cache', 'local-exec-skills'));
  if (probe.platform === 'linux' && !input.wrapCommandFn) {
    ensureBwrapWorkspacePluginBarrierDirs(input.dataDir);
    if (input.readOnlyBinds && input.readOnlyBinds.length > 0) {
      ensureBwrapHostMountpoints(input.readOnlyBinds, allowedMountRoot);
    }
  }
  try {
    const rawWrapped = input.wrapCommandFn
      ? await input.wrapCommandFn(commandLine, '/bin/sh', runtimeConfig, input.abortSignal)
      : await SandboxManager.wrapWithSandbox(
          commandLine,
          '/bin/sh',
          runtimeConfig,
          input.abortSignal,
        );
    const bindResult =
      probe.platform === 'linux' && input.readOnlyBinds && input.readOnlyBinds.length > 0
        ? injectBwrapReadOnlyBinds(rawWrapped, input.readOnlyBinds, {
            allowedTargetRoot: allowedMountRoot,
            chdir: input.readOnlyBindChdir,
          })
        : { command: rawWrapped, applied: false };
    let cleaned = false;
    return {
      executable: '/bin/sh',
      args: ['-c', bindResult.command],
      sandboxed: true,
      appliedReadOnlyBinds: bindResult.applied,
      reason: probe.reason,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try {
          SandboxManager.cleanupAfterCommand();
        } catch {
          // best-effort mount placeholder cleanup
        }
      },
    };
  } catch (err) {
    if (probe.mode === 'required') {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `OS sandbox wrap failed under AILORA_OS_SANDBOX=required: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {
      executable: input.executable,
      args: input.args,
      sandboxed: false,
      appliedReadOnlyBinds: false,
      reason: `wrap_fallback:${err instanceof Error ? err.message : String(err)}`,
      cleanup: NOOP_CLEANUP,
    };
  }
}
