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
import { basename, dirname, join, resolve } from 'node:path';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { AiloraError } from '@ailora/protocol';
import { resolveVaultSealKeyPath } from '../vault/index.js';

export type OsSandboxMode = 'auto' | 'off' | 'required';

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
  readonly networkProfile?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
}

export interface OsSandboxWrapResult {
  readonly executable: string;
  readonly args: readonly string[];
  readonly sandboxed: boolean;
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
  readonly networkProfile?: string | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Partial<SandboxRuntimeConfig> {
  const env = input.baseEnv ?? process.env;
  const resolvedDataDir = resolve(input.dataDir);
  const literalPaths = new Set<string>([
    join(resolvedDataDir, 'vault'),
    join(resolvedDataDir, 'home'),
    join(resolvedDataDir, 'local-runner'),
    join(resolvedDataDir, 'host-agent-tools'),
    join(resolvedDataDir, 'data'),
    join(resolvedDataDir, 'plugins'),
    join(resolvedDataDir, 'voice'),
    join(resolvedDataDir, 'external-workspaces'),
  ]);

  // Block Ailora's external Vault master-key (`seal.key`) and config dir (ADR-0049 / ADR-0115).
  const sealKeyPath = resolveVaultSealKeyPath({
    env,
    platform: input.platform ?? process.platform,
  });
  literalPaths.add(sealKeyPath);
  const sealParent = dirname(sealKeyPath);
  if (basename(sealParent).toLowerCase() === 'ailora') {
    literalPaths.add(sealParent);
  }
  const xdgConfigHome = env['XDG_CONFIG_HOME']?.trim();
  if (xdgConfigHome) {
    literalPaths.add(join(resolve(xdgConfigHome), 'ailora'));
  }

  const blockedInternalDirs = Array.from(literalPaths).map((path) => ({
    path,
    literal: true as const,
  }));

  const uniqueAllowWrite = Array.from(
    new Set(input.allowWritePaths.map((p) => resolve(p)).filter(Boolean)),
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
  const denyWrite = [...blockedInternalDirs, '~/.config/ailora'];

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
      reason: probe.reason,
      cleanup: NOOP_CLEANUP,
    };
  }

  const runtimeConfig = buildOsSandboxRuntimeConfig({
    dataDir: input.dataDir,
    allowWritePaths: input.allowWritePaths,
    networkProfile: input.networkProfile,
    baseEnv: input.baseEnv,
  });

  const commandLine = [input.executable, ...input.args].map(shellQuotePosix).join(' ');
  try {
    const wrapped = await SandboxManager.wrapWithSandbox(
      commandLine,
      '/bin/sh',
      runtimeConfig,
      input.abortSignal,
    );
    let cleaned = false;
    return {
      executable: '/bin/sh',
      args: ['-c', wrapped],
      sandboxed: true,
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
      reason: `wrap_fallback:${err instanceof Error ? err.message : String(err)}`,
      cleanup: NOOP_CLEANUP,
    };
  }
}
