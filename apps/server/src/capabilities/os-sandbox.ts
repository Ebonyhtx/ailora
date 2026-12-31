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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
  readonly readOnlyBinds?: readonly ReadOnlyBindMount[] | undefined;
  readonly readOnlyBindTmpfsRoots?: readonly string[] | undefined;
  readonly networkProfile?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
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

function assertSafeBwrapBindTarget(target: string): void {
  if (!target || target.includes('\0') || target.includes('..') || target.includes('\\')) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Unsafe bwrap bind target "${target}"`);
  }
  if (target === '/plugin-root') return;
  if (target.startsWith(`${SANDBOX_SKILLS_MOUNT_ROOT}/`)) {
    const rest = target.slice(SANDBOX_SKILLS_MOUNT_ROOT.length + 1);
    if (VALID_SKILL_MOUNT_NAME_RE.test(rest) && !rest.includes('..')) return;
  }
  throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Disallowed bwrap bind target "${target}"`);
}

/**
 * Builds deterministic Linux `bwrap` arguments for read-only skill mounting under `/skills/<name>`
 * (`--tmpfs /skills --ro-bind <source> /skills/<name>`).
 */
export function buildBwrapReadOnlySkillMountArgs(
  mounts: ReadonlyArray<{ readonly source: string; readonly mountName: string }>,
  mountRoot: string = SANDBOX_SKILLS_MOUNT_ROOT,
): string[] {
  if (mounts.length === 0) return [];
  if (mountRoot !== SANDBOX_SKILLS_MOUNT_ROOT) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Unsupported skill mount root "${mountRoot}"`,
    );
  }
  const args: string[] = ['--tmpfs', mountRoot];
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
    args.push('--ro-bind', mount.source, `${mountRoot}/${mount.mountName}`);
  }
  return args;
}

/**
 * Injects validated read-only `--tmpfs`/`--ro-bind` flags into a `@anthropic-ai/sandbox-runtime`
 * Linux `bwrap` command string right before `--dev /dev` so skill/plugin virtual roots are
 * kernel-enforced read-only without weakening any deny rule.
 */
export function injectBwrapReadOnlyBinds(
  wrappedCommand: string,
  binds: readonly ReadOnlyBindMount[],
  tmpfsRoots: readonly string[] = [],
): { readonly command: string; readonly applied: boolean } {
  if (binds.length === 0) {
    return { command: wrappedCommand, applied: false };
  }
  const extraArgs: string[] = [];
  for (const root of tmpfsRoots) {
    if (root !== SANDBOX_SKILLS_MOUNT_ROOT) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Unsupported bwrap tmpfs root "${root}"`);
    }
    extraArgs.push('--tmpfs', root);
  }
  for (const bind of binds) {
    if (!bind.source || bind.source.includes('\0') || !isAbsolute(bind.source)) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', 'Invalid bwrap read-only bind source');
    }
    assertSafeBwrapBindTarget(bind.target);
    extraArgs.push('--ro-bind', bind.source, bind.target);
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

export function buildOsSandboxRuntimeConfig(input: {
  readonly dataDir: string;
  readonly allowWritePaths: readonly string[];
  readonly allowReadPaths?: readonly string[] | undefined;
  readonly networkProfile?: string | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Partial<SandboxRuntimeConfig> {
  const env = input.baseEnv ?? process.env;
  const resolvedDataDir = resolve(input.dataDir);
  const forbiddenSecretRoots = new Set<string>([
    join(resolvedDataDir, 'vault'),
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
    join(resolvedDataDir, 'data'),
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

  const uniqueAllowWrite = Array.from(
    new Set(input.allowWritePaths.map((p) => resolve(p)).filter(Boolean)),
  ).map((path) => ({ path, literal: true as const }));

  const isUnderForbiddenSecret = (candidate: string): boolean => {
    const norm = resolve(candidate);
    for (const secretRoot of forbiddenSecretRoots) {
      const rootNorm = resolve(secretRoot);
      if (
        norm === rootNorm ||
        norm.startsWith(`${rootNorm}/`) ||
        norm.startsWith(`${rootNorm}\\`)
      ) {
        return true;
      }
    }
    return false;
  };
  const uniqueAllowRead = Array.from(
    new Set(
      (input.allowReadPaths ?? [])
        .map((p) => resolve(p))
        .filter((p) => Boolean(p) && !isUnderForbiddenSecret(p)),
    ),
  ).map((path) => ({ path, literal: true as const }));

  const denyRead = [
    ...blockedInternalDirs,
    '~/.config/ailora',
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~/.kube',
    '~/.config/gcloud',
  ];
  const denyWrite = [...blockedInternalDirs, ...uniqueAllowRead, '~/.config/ailora'];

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

const NOOP_CLEANUP = (): void => {};

/**
 * Wraps a POSIX spawn spec with `@anthropic-ai/sandbox-runtime` when kernel sandboxing is active.
 * Fails closed when `AILORA_OS_SANDBOX=required` and unavailable; returns the original spawn spec
 * with `sandboxed: false` otherwise.
 */
export async function wrapSpawnSpecWithOsSandbox(
  input: OsSandboxWrapInput,
): Promise<OsSandboxWrapResult> {
  const probe = await probeOsSandboxSupport({ env: input.baseEnv });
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
    networkProfile: input.networkProfile,
    baseEnv: input.baseEnv,
  });

  const commandLine = [input.executable, ...input.args].map(shellQuotePosix).join(' ');
  try {
    const rawWrapped = await SandboxManager.wrapWithSandbox(
      commandLine,
      '/bin/sh',
      runtimeConfig,
      input.abortSignal,
    );
    const bindResult =
      probe.platform === 'linux' && input.readOnlyBinds && input.readOnlyBinds.length > 0
        ? injectBwrapReadOnlyBinds(
            rawWrapped,
            input.readOnlyBinds,
            input.readOnlyBindTmpfsRoots ?? [],
          )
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
