/**
 * Zero-Docker Local Workspace Execution Client (ADR-0096).
 *
 * Satisfies `SandboxClientLike` so main and subagents can run builds,
 * install open-source dependencies (`npm`, `pnpm`, `pip`, `git`, `vite`, `esbuild`, etc.),
 * and execute tests directly inside `<dataDir>/workspace/` (or legacy `<dataDir>/tasks/<run-id>`) without Docker.
 *
 * Security invariants (structural isolation, zero domain allowlists):
 * - Same `ActionAuthorizer` + `ApprovalGate` + `ConnectorPolicyStore` authorization boundary.
 * - Working directory & mount subdirs strictly confined via `prepareSandboxWorkspaceDir()`.
 * - Child environment sanitized via `buildWorkerChildEnv()` (zero `AILORA_*` / vault secrets / API keys)
 *   with isolated `<dataDir>/local-exec-home` & `<dataDir>/local-exec-cache`.
 * - Build/egress network routed through an in-process DNS-pinned SSRF egress proxy blocking
 *   private/loopback/link-local/metadata destinations before any upstream socket opens.
 * - Cross-platform shell resolution (POSIX `/bin/sh` or Windows Git `sh.exe` / `cmd.exe` fallback)
 *   and full OS process-tree cleanup on timeout, abort, kill, or server shutdown.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  AiloraError,
  BrokerExecInputSchema,
  BrokerExecResponseSchema,
  BrokerHealthResponseSchema,
  BrokerJobKillResponseSchema,
  BrokerJobListResponseSchema,
  BrokerJobPollResponseSchema,
  BrokerJobStartInputSchema,
  BrokerJobStartResponseSchema,
  BrokerJobWriteResponseSchema,
  CLAUDE_PLUGIN_MANIFEST_REL_PATH,
  SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  SandboxUseCaseSchema,
  type BrokerExecInput,
  type BrokerExecResponse,
  type BrokerHealthResponse,
  type BrokerJobKillResponse,
  type BrokerJobListResponse,
  type BrokerJobPollResponse,
  type BrokerJobStartInput,
  type BrokerJobStartResponse,
  type BrokerJobStatus,
  type BrokerJobWriteResponse,
  type PluginMount,
  type RiskTier,
  type SkillMount,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  type ApprovalGate,
  type ConnectorPolicyStore,
  type PreapprovalStore,
} from '../approval/index.js';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { killProcessTree, waitForChildExit } from '../config/process-tree.js';
import {
  ensureSharedWorkspaceLayout,
  isSafeSharedWorkspaceSubdir,
} from '../config/shared-workspace.js';
import { prepareSandboxWorkspaceDir, resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  resolveHostHttpProxyUrl,
  startLocalBrowserSsrfProxy,
  type BrowserSsrfProxyHandle,
} from './browser-ssrf-proxy.js';
import {
  probeOsSandboxSupport,
  wrapSpawnSpecWithOsSandbox,
  type ReadOnlyBindMount,
} from './os-sandbox.js';
import type {
  ExecSandboxApprovalContext,
  SandboxAuthorizationReceipt,
  SandboxClientLike,
} from './sandbox-client.js';

const MAX_STREAM_OUTPUT_BYTES = 256 * 1024;
const MAX_PERSISTENT_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_CONCURRENT_JOBS = 4;
const MAX_RETAINED_TERMINAL_JOBS = 64;

const LEGACY_TASK_SUBDIR_RE = /^tasks\/[a-zA-Z0-9_-]+$/;
const LocalWorkspaceSubdirSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => LEGACY_TASK_SUBDIR_RE.test(value) || isSafeSharedWorkspaceSubdir(value),
    'workspace_subdir must be tasks/<run-id> or a safe workspace/... shared workspace path',
  );
const LocalExecInputSchema = BrokerExecInputSchema.extend({
  workspace_subdir: LocalWorkspaceSubdirSchema,
});
const LocalJobStartInputSchema = BrokerJobStartInputSchema.extend({
  workspace_subdir: LocalWorkspaceSubdirSchema,
});

const FORBIDDEN_SAFE_ENV_KEYS = new Set([
  'path',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'temp',
  'tmp',
  'tmpdir',
  'xdg_cache_home',
  'xdg_config_home',
  'xdg_data_home',
  'shell',
  'comspec',
  'bash_env',
  'env',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'gopath',
  'gomodcache',
  'gocache',
  'gobin',
  'goproxy',
  'goenv',
  'gosumdb',
  'gonoproxy',
  'gonosumdb',
  'goprivate',
  'goflags',
  'gotoolchain',
  'goinsecure',
  'gocacheprog',
  'rustc',
  'rustc_wrapper',
  'rustc_workspace_wrapper',
  'rustflags',
  'rustdocflags',
  'node_options',
  'node_tls_reject_unauthorized',
  'node_extra_ca_certs',
  'ssl_cert_file',
  'ssl_cert_dir',
  'requests_ca_bundle',
  'curl_ca_bundle',
  'git_ssh_command',
  'git_askpass',
  'ld_preload',
  'ld_library_path',
  'dyld_insert_libraries',
  'dyld_library_path',
  'pythonstartup',
  'pythonpath',
]);

const FORBIDDEN_SAFE_ENV_PREFIXES = [
  'ailora_',
  'cargo_',
  'rustup_',
  'npm_config_',
  'pnpm_',
  'yarn_',
  'pip_',
  'uv_',
] as const;

function isForbiddenSafeEnvKey(rawKey: string): boolean {
  const lower = rawKey.toLowerCase();
  if (FORBIDDEN_SAFE_ENV_KEYS.has(lower)) return true;
  return FORBIDDEN_SAFE_ENV_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export interface LocalWorkspaceExecClientOptions {
  readonly dataDir: string;
  readonly approvalGate?: ApprovalGate | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly maxConcurrentJobs?: number | undefined;
  readonly startProxy?: typeof startLocalBrowserSsrfProxy | undefined;
  readonly now?: (() => number) | undefined;
  /** Optional override for `build_profile.enabled` (defaults to `AILORA_SANDBOX_ALLOW_BUILD_NETWORK !== 'false'`). */
  readonly buildNetworkEnabled?: boolean | undefined;
  /** Optional override for `egress_profile.enabled` (defaults to `AILORA_SANDBOX_ALLOW_EGRESS !== 'false'`). */
  readonly egressEnabled?: boolean | undefined;
}

interface ActivePersistentJob {
  readonly jobId: string;
  readonly runId: string;
  readonly workspaceSubdir: string;
  readonly approvalId: string;
  readonly useCase: string;
  readonly child: ChildProcess;
  readonly jobProxy: BrowserSsrfProxyHandle | null;
  readonly sandboxCleanup: () => void;
  readonly startedAt: string;
  readonly expiresAt: string;
  status: BrokerJobStatus;
  exitCode: number | null;
  endedAt: string | null;
  outputChunks: Buffer[];
  outputBytes: number;
  outputTruncated: boolean;
  ttlTimer: ReturnType<typeof setTimeout> | null;
}

function toPosixPath(p: string): string {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

function isWslShimPath(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  return lower.includes('\\system32\\') || lower.includes('\\windowsapps\\');
}

function findWindowsPosixShell(env: NodeJS.ProcessEnv): string | null {
  const programFiles = env['ProgramFiles'] || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const fixedCandidates = [
    join(programFiles, 'Git', 'bin', 'sh.exe'),
    join(programFiles, 'Git', 'usr', 'bin', 'sh.exe'),
    join(programFilesX86, 'Git', 'bin', 'sh.exe'),
    join(programFilesX86, 'Git', 'usr', 'bin', 'sh.exe'),
  ];
  for (const candidate of fixedCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  const pathVal = env['PATH'] || env['Path'] || '';
  for (const dir of pathVal.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const exe of ['sh.exe', 'bash.exe']) {
      const candidate = join(trimmed, exe);
      if (!isWslShimPath(candidate) && existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function isDirectoryReadOnlyForCurrentUser(dirPath: string): boolean {
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, fsConstants.W_OK);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
  }
}

/**
 * Resolves a host Rust toolchain WITHOUT exposing a writable host `~/.rustup` directory as
 * child `RUSTUP_HOME`:
 * 1. If `RUSTUP_HOME` is explicitly set AND verified non-writable (e.g. root-owned `/opt/rustup`),
 *    it may be forwarded read-only.
 * 2. Otherwise, reads `<hostRustupHome>/settings.toml` (`default_toolchain = "..."`) and returns
 *    the concrete toolchain `bin` directory (`<hostRustupHome>/toolchains/<tc>/bin`) so direct
 *    `rustc`/`cargo` binaries can be invoked without `rustup` shims mutating host `~/.rustup`.
 */
function resolveHostRustToolchain(baseEnv: NodeJS.ProcessEnv): {
  readonly readOnlyRustupHome?: string | undefined;
  readonly toolchainBinDir?: string | undefined;
} {
  const explicit = baseEnv['RUSTUP_HOME']?.trim();
  const hostHome =
    process.platform === 'win32'
      ? baseEnv['USERPROFILE']?.trim() || baseEnv['HOME']?.trim()
      : baseEnv['HOME']?.trim();
  const candidateHome =
    explicit && existsSync(explicit) ? explicit : hostHome ? join(hostHome, '.rustup') : undefined;
  if (!candidateHome) return {};

  const readOnlyRustupHome =
    explicit && existsSync(explicit) && isDirectoryReadOnlyForCurrentUser(explicit)
      ? explicit
      : undefined;

  const settingsPath = join(candidateHome, 'settings.toml');
  if (!existsSync(settingsPath)) {
    return readOnlyRustupHome ? { readOnlyRustupHome } : {};
  }
  try {
    const text = readFileSync(settingsPath, 'utf8');
    const match = /^\s*default_toolchain\s*=\s*"([A-Za-z0-9._-]+)"/m.exec(text);
    const tcName = match?.[1];
    if (tcName && tcName !== '.' && !tcName.includes('..')) {
      const binDir = join(candidateHome, 'toolchains', tcName, 'bin');
      if (existsSync(binDir)) {
        return {
          ...(readOnlyRustupHome ? { readOnlyRustupHome } : {}),
          toolchainBinDir: binDir,
        };
      }
    }
  } catch {
    // Ignore unreadable settings.toml
  }
  return readOnlyRustupHome ? { readOnlyRustupHome } : {};
}

function resolveChildToolchainPath(
  currentPath: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
  rustToolchainBinDir?: string | undefined,
): string | undefined {
  const isWin = process.platform === 'win32';
  const hostHome = isWin
    ? baseEnv['USERPROFILE']?.trim() || baseEnv['HOME']?.trim()
    : baseEnv['HOME']?.trim();
  const normalizePathKey = (dir: string): string => {
    const resolved = resolve(dir);
    return isWin ? resolved.toLowerCase() : resolved;
  };
  const hostCargoBinKeys = new Set<string>();
  if (hostHome) {
    hostCargoBinKeys.add(normalizePathKey(join(hostHome, '.cargo', 'bin')));
  }
  const explicitCargoHome = baseEnv['CARGO_HOME']?.trim();
  if (explicitCargoHome) {
    hostCargoBinKeys.add(normalizePathKey(join(explicitCargoHome, 'bin')));
  }

  const rawParts = (currentPath ?? '')
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const normalizedParts: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (dir: string) => {
    const key = normalizePathKey(dir);
    if (seen.has(key)) return;
    seen.add(key);
    normalizedParts.push(dir);
  };

  for (const part of rawParts) {
    const key = normalizePathKey(part);
    // When a concrete rustup toolchain `bin` dir was resolved, swap out host `~/.cargo/bin`
    // (or `$CARGO_HOME/bin`) rustup proxy shims in-place so `cargo`/`rustc` invoke the real
    // toolchain directly while `RUSTUP_HOME` stays isolated per run (zero mutation of host `~/.rustup`).
    if (rustToolchainBinDir && hostCargoBinKeys.has(key)) {
      pushUnique(rustToolchainBinDir);
      continue;
    }
    pushUnique(part);
  }

  const appendCandidates: string[] = [];
  if (isWin) {
    const programFiles = baseEnv['ProgramFiles'] || baseEnv['PROGRAMFILES'] || 'C:\\Program Files';
    appendCandidates.push(join(programFiles, 'Go', 'bin'));
  } else {
    appendCandidates.push('/usr/local/go/bin');
  }
  if (rustToolchainBinDir) {
    appendCandidates.push(rustToolchainBinDir);
  }
  for (const dir of appendCandidates) {
    if (existsSync(dir)) {
      pushUnique(dir);
    }
  }
  return normalizedParts.length > 0 ? normalizedParts.join(delimiter) : currentPath;
}

function resolveDefaultCargoBuildJobs(baseEnv: NodeJS.ProcessEnv): string | undefined {
  const explicit = baseEnv['CARGO_BUILD_JOBS']?.trim();
  if (explicit && /^\d{1,2}$/.test(explicit)) {
    const parsed = Number.parseInt(explicit, 10);
    if (parsed >= 1 && parsed <= 64) return String(parsed);
  }
  // Automatically cap Rust parallel compilation on <= 8 GiB hosts (9 GiB threshold accounts for
  // VM RAM rounding) so 4C8G VPS instances avoid OOM alongside voice models and browser processes.
  if (totalmem() <= 9 * 1024 * 1024 * 1024) {
    const hostCpus = Math.max(1, cpus().length);
    return String(Math.min(2, hostCpus));
  }
  return undefined;
}

const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const SKILL_MOUNT_KEY_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const MAX_MATERIALIZED_SKILL_FILES = 2000;
const MAX_MATERIALIZED_SKILL_BYTES = 100 * 1024 * 1024;

interface ValidatedSkillMountHost {
  readonly pluginName: string;
  readonly skillKey: string;
  readonly mountName: string;
  readonly hostDir: string;
}

interface ResolvedLocalMounts {
  readonly scratchAbs: string;
  readonly artifactAbs?: string | undefined;
  readonly evidenceAbs?: string | undefined;
  readonly validatedSkills: readonly ValidatedSkillMountHost[];
  readonly skillsViewAbs?: string | undefined;
  readonly claudePluginRootHostAbs?: string | undefined;
  readonly claudePluginRootViewAbs?: string | undefined;
  readonly pluginRootHostAbs?: string | undefined;
  readonly pluginRootViewAbs?: string | undefined;
  readonly pluginWorkdirHostAbs?: string | undefined;
  readonly pluginWorkdirViewAbs?: string | undefined;
  readonly pluginDataAbs?: string | undefined;
  readonly pluginDataQuotaMb?: number | undefined;
  readonly materializeFallbackCopies: () => void;
  readonly cleanupViews: () => void;
}

function resolveContainedDirectory(
  rootDir: string,
  segments: readonly string[],
  label: string,
  options: { readonly create?: boolean | undefined } = {},
): string {
  const rootAbs = resolve(rootDir);
  if (options.create && !existsSync(rootAbs)) {
    mkdirSync(rootAbs, { recursive: true });
  }
  let rootStat;
  try {
    rootStat = lstatSync(rootAbs);
  } catch {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `${label} root does not exist`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${label} root cannot be a symlink or non-directory`,
    );
  }
  const rootReal = realpathSync(rootAbs);
  let cursor = rootReal;
  for (const seg of segments) {
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\') ||
      seg.includes('\0')
    ) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Unsafe ${label} path segment "${seg}"`);
    }
    cursor = join(cursor, seg);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options.create) {
        mkdirSync(cursor);
        st = lstatSync(cursor);
      } else {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `${label} path is missing or unreadable`,
        );
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${label} path cannot be or traverse a symbolic link`,
      );
    }
    const real = realpathSync(cursor);
    if (real !== rootReal && !real.startsWith(rootReal + sep)) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `${label} path escapes containment root`);
    }
    cursor = real;
  }
  return cursor;
}

function assertTreeNoSymlinksAndMeasure(
  dirAbs: string,
  label: string,
  options: { readonly skipRootHistory?: boolean | undefined } = {},
): number {
  const rootReal = realpathSync(dirAbs);
  let totalBytes = 0;
  let totalFiles = 0;
  const walk = (current: string, depth: number): void => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const ent of entries) {
      if (depth === 0 && options.skipRootHistory && ent.name === '.history') continue;
      if (ent.name === '.git') {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `${label} contains forbidden .git entry`,
        );
      }
      const abs = join(current, ent.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `${label} contains forbidden symlink "${ent.name}"`,
        );
      }
      const real = realpathSync(abs);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `${label} entry escapes root`);
      }
      if (st.isDirectory()) {
        walk(real, depth + 1);
      } else if (st.isFile()) {
        totalFiles += 1;
        totalBytes += st.size;
        if (
          totalFiles > MAX_MATERIALIZED_SKILL_FILES ||
          totalBytes > MAX_MATERIALIZED_SKILL_BYTES
        ) {
          throw new AiloraError(
            'ERR_SANDBOX_PATH_VIOLATION',
            `${label} exceeds mounted size/file ceiling`,
          );
        }
      } else {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `${label} contains unsupported special file "${ent.name}"`,
        );
      }
    }
  };
  walk(rootReal, 0);
  return totalBytes;
}

function readRegularFileNoFollow(absPath: string): Buffer {
  const fd = openSync(absPath, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Mounted skill entry is not a regular file',
      );
    }
    return readFileSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // best-effort fd close
    }
  }
}

function lockDirectoryReadOnly(dirAbs: string): void {
  const entries = readdirSync(dirAbs, { withFileTypes: true });
  for (const ent of entries) {
    const abs = join(dirAbs, ent.name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      lockDirectoryReadOnly(abs);
    } else if (st.isFile()) {
      try {
        chmodSync(abs, 0o444);
      } catch {
        // best-effort read-only lock
      }
    }
  }
  try {
    chmodSync(dirAbs, 0o555);
  } catch {
    // best-effort read-only lock
  }
}

function unlockAndRemoveDirectory(dirAbs: string): void {
  if (!existsSync(dirAbs)) return;
  const unlock = (current: string): void => {
    try {
      chmodSync(current, 0o700);
    } catch {
      // ignore
    }
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = join(current, ent.name);
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          unlock(abs);
        } else {
          chmodSync(abs, 0o600);
        }
      } catch {
        // ignore
      }
    }
  };
  unlock(dirAbs);
  try {
    rmSync(dirAbs, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

function materializeReadOnlyCopy(
  srcDir: string,
  dstDir: string,
  options: { readonly skipRootHistory?: boolean | undefined } = {},
): void {
  mkdirSync(dstDir, { recursive: true });
  const copyWalk = (currentSrc: string, currentDst: string, depth: number): void => {
    const entries = readdirSync(currentSrc, { withFileTypes: true });
    for (const ent of entries) {
      if (depth === 0 && options.skipRootHistory && ent.name === '.history') continue;
      if (ent.name === '.git') {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          'Mounted skill contains forbidden .git directory',
        );
      }
      const srcAbs = join(currentSrc, ent.name);
      const dstAbs = join(currentDst, ent.name);
      const st = lstatSync(srcAbs);
      if (st.isSymbolicLink()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Mounted skill contains forbidden symlink "${ent.name}"`,
        );
      }
      if (st.isDirectory()) {
        mkdirSync(dstAbs, { recursive: true });
        copyWalk(srcAbs, dstAbs, depth + 1);
      } else if (st.isFile()) {
        writeFileSync(dstAbs, readRegularFileNoFollow(srcAbs));
      }
    }
  };
  copyWalk(srcDir, dstDir, 0);
}

function mapContainerPathArg(
  arg: string,
  mounts: {
    readonly scratchAbs: string;
    readonly artifactAbs?: string | undefined;
    readonly evidenceAbs?: string | undefined;
    readonly skillsViewAbs?: string | undefined;
    readonly pluginRootViewAbs?: string | undefined;
    readonly pluginDataAbs?: string | undefined;
  },
  usePosixStyle: boolean,
): string {
  const mapPrefix = (prefix: string, hostRoot: string | undefined): string | null => {
    if (!hostRoot) return null;
    if (arg === prefix) return usePosixStyle ? toPosixPath(hostRoot) : hostRoot;
    if (!arg.startsWith(`${prefix}/`)) return null;
    const rel = arg.slice(prefix.length + 1);
    const segments = rel.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\'))) {
      throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Unsafe container path argument: ${arg}`);
    }
    const resolved = resolve(hostRoot, ...segments);
    return usePosixStyle ? toPosixPath(resolved) : resolved;
  };
  return (
    mapPrefix('/evidence', mounts.evidenceAbs) ??
    mapPrefix('/artifact', mounts.artifactAbs) ??
    mapPrefix('/scratch', mounts.scratchAbs) ??
    mapPrefix(SANDBOX_SKILLS_MOUNT_ROOT, mounts.skillsViewAbs) ??
    mapPrefix('/plugin-root', mounts.pluginRootViewAbs) ??
    mapPrefix('/plugin-data', mounts.pluginDataAbs) ??
    arg
  );
}

export class LocalWorkspaceExecClient implements SandboxClientLike {
  private readonly dataDir: string;
  private readonly homeDir: string;
  private readonly cacheDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly maxConcurrentJobs: number;
  private readonly now: () => number;
  private readonly startProxyFn: typeof startLocalBrowserSsrfProxy;
  private readonly persistentJobs = new Map<string, ActivePersistentJob>();
  private readonly activeOneShotChildren = new Set<ChildProcess>();
  private activeOneShotCount = 0;
  private pendingPersistentStarts = 0;
  private cancelEpoch = 0;
  private buildExecTail: Promise<void> = Promise.resolve();
  private proxyHandle: BrowserSsrfProxyHandle | null = null;
  private proxyStartPromise: Promise<BrowserSsrfProxyHandle> | null = null;
  private disposed = false;
  private cachedWinShell: string | null | undefined = undefined;

  constructor(private readonly options: LocalWorkspaceExecClientOptions) {
    this.dataDir = resolve(options.dataDir);
    this.homeDir = join(this.dataDir, 'local-exec-home');
    this.cacheDir = join(this.dataDir, 'local-exec-cache');
    this.baseEnv = options.baseEnv ?? process.env;
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
    this.now = options.now ?? Date.now;
    this.startProxyFn = options.startProxy ?? startLocalBrowserSsrfProxy;
  }

  private getWindowsPosixShell(): string | null {
    if (process.platform !== 'win32') return null;
    if (this.cachedWinShell === undefined) {
      this.cachedWinShell = findWindowsPosixShell(this.baseEnv);
    }
    return this.cachedWinShell;
  }

  private async ensureSsrfProxy(): Promise<BrowserSsrfProxyHandle> {
    if (this.disposed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local workspace executor has shut down',
      );
    }
    if (this.proxyHandle) return this.proxyHandle;
    if (!this.proxyStartPromise) {
      const upstreamProxyUrl = resolveHostHttpProxyUrl(this.baseEnv);
      this.proxyStartPromise = this.startProxyFn({
        host: '127.0.0.1',
        port: 0,
        ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
      })
        .then((handle) => {
          if (this.disposed) {
            void handle.close().catch(() => undefined);
            throw new AiloraError(
              'ERR_SANDBOX_BROKER_UNAVAILABLE',
              'Local workspace executor has shut down',
            );
          }
          this.proxyHandle = handle;
          return handle;
        })
        .finally(() => {
          this.proxyStartPromise = null;
        });
    }
    return this.proxyStartPromise;
  }

  async health(): Promise<BrokerHealthResponse> {
    const runningPersistent = [...this.persistentJobs.values()].filter(
      (j) => j.status === 'running' || j.status === 'starting',
    ).length;
    const osProbe = await probeOsSandboxSupport({ env: this.baseEnv });
    const windowsPosixShellFields =
      process.platform === 'win32'
        ? (() => {
            const winPosixShell = this.getWindowsPosixShell();
            return {
              windows_posix_shell_available: winPosixShell !== null,
              windows_posix_shell_reason:
                winPosixShell !== null
                  ? 'windows_posix_shell_ready'
                  : 'windows_posix_shell_missing',
            };
          })()
        : {};
    return BrokerHealthResponseSchema.parse({
      status: this.disposed ? 'degraded' : 'ok',
      execution_mode: 'local_process',
      os_sandbox_active: osProbe.active,
      os_sandbox_reason: osProbe.reason,
      ...windowsPosixShellFields,
      active_jobs: this.activeOneShotCount + runningPersistent,
      max_concurrent_jobs: this.maxConcurrentJobs,
      browser_active: false,
      docker_ready: false,
      sandbox_image_present: false,
      degraded_reasons: [],
      build_profile: {
        enabled: this.isBuildProfileEnabled(),
        mode: 'public',
        cache_dir: this.cacheDir,
      },
      package_profile: {
        enabled: false,
        registry_configured: false,
        cache_dir: this.cacheDir,
      },
      browser_profile: {
        enabled: false,
        active: false,
        refs: 0,
        max_sessions: 1,
        idle_reap_ms: 300_000,
      },
      egress_profile: {
        enabled: this.isEgressProfileEnabled(),
        network_name: 'local-ssrf-proxy',
        proxy_container: null,
        proxy_running: this.proxyHandle !== null,
        active_tokens: 0,
      },
    });
  }

  private isBuildProfileEnabled(): boolean {
    if (this.options.buildNetworkEnabled !== undefined) {
      return this.options.buildNetworkEnabled === true;
    }
    const raw = this.baseEnv['AILORA_SANDBOX_ALLOW_BUILD_NETWORK']?.trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  private isEgressProfileEnabled(): boolean {
    if (this.options.egressEnabled !== undefined) {
      return this.options.egressEnabled === true;
    }
    const raw = this.baseEnv['AILORA_SANDBOX_ALLOW_EGRESS']?.trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  authorizeSandboxAction(request: {
    readonly run_id: string;
    readonly workspace_subdir: string;
    readonly use_case: string;
    readonly approval_id?: string | undefined;
    readonly routine_id?: string | undefined;
    readonly permission_mode?: 'auto' | 'ask' | undefined;
    readonly risk_tier?: RiskTier | undefined;
    readonly impact_summary?: string | undefined;
    readonly script_preview?: string | undefined;
    readonly actor?: string | undefined;
    readonly approval_destination?: string | undefined;
    readonly package_resolved?: boolean | undefined;
    readonly read_only_workspace?: boolean | undefined;
    readonly origin_channel?: string | undefined;
  }): SandboxAuthorizationReceipt {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    if (!this.options.approvalGate) {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'ApprovalGate is required to authorize workspace execution',
      );
    }
    const approvalDestination = request.approval_destination?.trim();
    if (approvalDestination !== undefined && approvalDestination.length > 0) {
      if (
        request.use_case !== 'worker_package_install' ||
        !/^package:[a-z0-9.+-]+:[A-Za-z0-9._-]+@[0-9a-f]{16,64}$/.test(approvalDestination)
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'approval_destination is only permitted for normalized package install identities',
        );
      }
    }
    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.options.preapprovalStore,
    });
    const source = authorizer.authorize({
      connector: 'sandbox',
      destination: request.workspace_subdir,
      use_case: request.use_case,
      run_id: request.run_id,
      risk_tier: request.risk_tier ?? 'medium',
      ...(request.approval_id ? { approval_id: request.approval_id } : {}),
      ...(request.routine_id ? { routine_id: request.routine_id } : {}),
      ...(request.permission_mode ? { permission_mode: request.permission_mode } : {}),
      ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
      ...(request.impact_summary ? { impact_summary: request.impact_summary } : {}),
      ...(request.script_preview ? { script_preview: request.script_preview } : {}),
      ...(approvalDestination && approvalDestination.length > 0
        ? {
            detail: {
              package_identity: approvalDestination,
              package_resolved: request.package_resolved === true,
            },
          }
        : {}),
      actor: request.actor ?? 'capabilities:local-exec-client',
    });
    const approvalId =
      source.mode === 'approval'
        ? source.approval.id
        : source.mode === 'autonomy_grant'
          ? `ag:${source.grant.id}`
          : source.mode === 'policy_allow'
            ? `policy:${source.action_key}`
            : `auto:${source.action_key}`;
    return {
      approval_id: approvalId,
      use_case: request.use_case,
      destination: request.workspace_subdir,
      run_id: request.run_id,
      ...(request.read_only_workspace !== undefined
        ? { read_only_workspace: request.read_only_workspace }
        : {}),
      ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
    };
  }

  private assertValidReceipt(
    receipt: SandboxAuthorizationReceipt,
    runId: string,
    workspaceSubdir: string,
  ): void {
    if (receipt.run_id !== runId || receipt.destination !== workspaceSubdir) {
      throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Sandbox receipt does not match request');
    }
    if (!receipt.approval_id || receipt.approval_id.trim().length === 0) {
      throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Sandbox receipt missing approval_id');
    }
    if (!SandboxUseCaseSchema.safeParse(receipt.use_case).success) {
      throw new AiloraError('ERR_VALIDATION', `Invalid sandbox use_case "${receipt.use_case}"`);
    }
  }

  private assertValidControlInput(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
  }): void {
    if (!input.job_id.trim() || !input.run_id.trim()) {
      throw new AiloraError('ERR_VALIDATION', 'Job control request requires job_id and run_id');
    }
    if (!input.approval_id || input.approval_id.trim().length === 0) {
      throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Job control request requires approval_id');
    }
    if (!SandboxUseCaseSchema.safeParse(input.use_case).success) {
      throw new AiloraError('ERR_VALIDATION', `Invalid sandbox use_case "${input.use_case}"`);
    }
  }

  private assertLocalFeaturesSupported(input: {
    readonly clean_room?: boolean | undefined;
    readonly plugin_mount?: PluginMount | undefined;
    readonly skill_mounts?: readonly SkillMount[] | undefined;
    readonly network_profile?: 'none' | 'build' | 'egress' | 'package' | undefined;
    readonly egress_allowlist?: readonly string[] | undefined;
  }): void {
    if (input.clean_room === true) {
      if (input.plugin_mount) {
        throw new AiloraError('ERR_VALIDATION', 'clean_room sandbox requests cannot mount plugins');
      }
      if (input.skill_mounts && input.skill_mounts.length > 0) {
        throw new AiloraError('ERR_VALIDATION', 'clean_room sandbox requests cannot mount skills');
      }
    }
    if (
      input.plugin_mount &&
      (input.network_profile === 'build' || input.network_profile === 'package')
    ) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Plugin stdio execution cannot use the build or package network profile',
      );
    }
    const allowlist = input.egress_allowlist ?? [];
    if (input.network_profile === 'build' && !this.isBuildProfileEnabled()) {
      throw new AiloraError(
        'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
        'Sandbox build network profile is disabled on this deployment',
      );
    }
    if (input.network_profile === 'egress' && !this.isEgressProfileEnabled()) {
      throw new AiloraError(
        'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
        'Sandbox egress network profile is disabled on this deployment',
      );
    }
    if (input.network_profile === 'egress' && allowlist.length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'network_profile "egress" requires a non-empty egress_allowlist',
      );
    }
    if (
      allowlist.length > 0 &&
      input.network_profile !== 'build' &&
      input.network_profile !== 'egress'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'egress_allowlist is only permitted with network_profile "build" or "egress"',
      );
    }
  }

  private resolveMounts(
    input: {
      readonly job_id: string;
      readonly workspace_subdir: string;
      readonly mounts?:
        | {
            readonly artifact_subdir?: string | undefined;
            readonly evidence_subdir?: string | undefined;
          }
        | undefined;
      readonly plugin_mount?: PluginMount | undefined;
      readonly skill_mounts?: readonly SkillMount[] | undefined;
    },
    options: { readonly useEmptyMountpointsForBwrap?: boolean | undefined } = {},
  ): ResolvedLocalMounts {
    if (isSafeSharedWorkspaceSubdir(input.workspace_subdir)) {
      ensureSharedWorkspaceLayout(this.dataDir);
    }
    const scratchAbs = prepareSandboxWorkspaceDir(this.dataDir, input.workspace_subdir);
    // Never call prepareSandboxWorkspaceDir on frozen artifact snapshots or evidence mounts:
    // resolve safely within dataDir without mutating permissions or creating sibling dirs.
    const artifactAbs = input.mounts?.artifact_subdir
      ? resolveSafeDataPath(this.dataDir, input.mounts.artifact_subdir).absPath
      : undefined;
    let evidenceAbs: string | undefined;
    if (input.mounts?.evidence_subdir) {
      evidenceAbs = resolveSafeDataPath(this.dataDir, input.mounts.evidence_subdir).absPath;
      mkdirSync(evidenceAbs, { recursive: true });
    }

    const tempViewDirs: string[] = [];
    const safeJobTag = input.job_id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'job';
    const viewsBaseDir = join(this.dataDir, 'cache', 'local-exec-skills');
    const cleanupViews = (): void => {
      for (const dir of tempViewDirs) {
        unlockAndRemoveDirectory(dir);
      }
    };

    try {
      const validatedSkills: ValidatedSkillMountHost[] = [];
      let skillsViewAbs: string | undefined;
      let claudePluginRootHostAbs: string | undefined;
      let claudePluginRootViewAbs: string | undefined;
      if (input.skill_mounts && input.skill_mounts.length > 0) {
        const pluginsRootReal = resolveContainedDirectory(
          this.dataDir,
          ['workspace', 'plugins'],
          'Plugins',
        );
        const seenMountNames = new Set<string>();
        for (const mount of input.skill_mounts) {
          const mountName = mount.mount_name ?? mount.skill_key;
          if (!SKILL_MOUNT_KEY_RE.test(mountName) || mountName.includes('..')) {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Invalid skill mount name "${mountName}"`,
            );
          }
          if (seenMountNames.has(mountName)) {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Duplicate skill mount name "${mountName}"`,
            );
          }
          const pluginDirReal = resolveContainedDirectory(
            pluginsRootReal,
            [mount.plugin_name],
            `Plugin "${mount.plugin_name}"`,
          );
          let skillDirReal: string | null = null;
          const nestedCandidate = join(pluginDirReal, 'skills', mount.skill_key);
          if (existsSync(nestedCandidate)) {
            skillDirReal = resolveContainedDirectory(
              pluginDirReal,
              ['skills', mount.skill_key],
              `Skill "${mount.plugin_name}/${mount.skill_key}"`,
            );
          } else {
            const rootSkillMd = join(pluginDirReal, 'SKILL.md');
            if (existsSync(rootSkillMd)) {
              const mdStat = lstatSync(rootSkillMd);
              if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
                throw new AiloraError(
                  'ERR_SANDBOX_PATH_VIOLATION',
                  `Skill "${mount.plugin_name}" SKILL.md cannot be a symlink`,
                );
              }
              skillDirReal = pluginDirReal;
            }
          }
          if (!skillDirReal) {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Skill "${mount.plugin_name}/${mount.skill_key}" is missing under workspace/plugins`,
            );
          }
          assertTreeNoSymlinksAndMeasure(
            skillDirReal,
            `Skill "${mount.plugin_name}/${mount.skill_key}"`,
            { skipRootHistory: skillDirReal === pluginDirReal },
          );
          // ADR-0124 WS2: If the first mounted skill comes from a `.claude-plugin/plugin.json`
          // package and no explicit `plugin_mount` is attached, expose its plugin root read-only
          // via `$CLAUDE_PLUGIN_ROOT`.
          if (
            !input.plugin_mount &&
            !claudePluginRootHostAbs &&
            existsSync(join(pluginDirReal, CLAUDE_PLUGIN_MANIFEST_REL_PATH))
          ) {
            assertTreeNoSymlinksAndMeasure(pluginDirReal, `Plugin "${mount.plugin_name}"`, {
              skipRootHistory: true,
            });
            claudePluginRootHostAbs = pluginDirReal;
          }
          seenMountNames.add(mountName);
          validatedSkills.push({
            pluginName: mount.plugin_name,
            skillKey: mount.skill_key,
            mountName,
            hostDir: skillDirReal,
          });
        }

        // Create isolated per-job host directory under `<dataDir>/cache/local-exec-skills/`.
        // On Linux with active `bwrap`, create real empty mountpoint directories so `--ro-bind`
        // mounts directly onto existing host directories (zero `mkdir` on read-only `/`, zero copy
        // overhead). On non-bwrap hosts, materialize locked read-only copies immediately.
        mkdirSync(viewsBaseDir, { recursive: true });
        skillsViewAbs = join(viewsBaseDir, `${safeJobTag}-${Date.now().toString(36)}-skills`);
        tempViewDirs.push(skillsViewAbs);
        mkdirSync(skillsViewAbs, { recursive: true });
        if (options.useEmptyMountpointsForBwrap) {
          for (const item of validatedSkills) {
            mkdirSync(join(skillsViewAbs, item.mountName), { recursive: true });
          }
        } else {
          for (const item of validatedSkills) {
            const targetDir = join(skillsViewAbs, item.mountName);
            materializeReadOnlyCopy(item.hostDir, targetDir, { skipRootHistory: true });
          }
          lockDirectoryReadOnly(skillsViewAbs);
        }

        if (claudePluginRootHostAbs) {
          claudePluginRootViewAbs = join(
            viewsBaseDir,
            `${safeJobTag}-${Date.now().toString(36)}-claude-plugin`,
          );
          tempViewDirs.push(claudePluginRootViewAbs);
          if (options.useEmptyMountpointsForBwrap) {
            mkdirSync(claudePluginRootViewAbs, { recursive: true });
          } else {
            materializeReadOnlyCopy(claudePluginRootHostAbs, claudePluginRootViewAbs, {
              skipRootHistory: true,
            });
            lockDirectoryReadOnly(claudePluginRootViewAbs);
          }
        }
      }

      let pluginRootHostAbs: string | undefined;
      let pluginRootViewAbs: string | undefined;
      let pluginWorkdirHostAbs: string | undefined;
      let pluginWorkdirViewAbs: string | undefined;
      let pluginDataAbs: string | undefined;
      let pluginDataQuotaMb: number | undefined;
      if (input.plugin_mount) {
        const pluginsRootReal = resolveContainedDirectory(
          this.dataDir,
          ['workspace', 'plugins'],
          'Plugins',
        );
        pluginRootHostAbs = resolveContainedDirectory(
          pluginsRootReal,
          [input.plugin_mount.name],
          `Plugin "${input.plugin_mount.name}"`,
        );
        assertTreeNoSymlinksAndMeasure(pluginRootHostAbs, `Plugin "${input.plugin_mount.name}"`, {
          skipRootHistory: true,
        });

        const cwdSegments = input.plugin_mount.cwd
          ? input.plugin_mount.cwd.replace(/\\/g, '/').split('/').filter(Boolean)
          : [];
        pluginWorkdirHostAbs =
          cwdSegments.length > 0
            ? resolveContainedDirectory(
                pluginRootHostAbs,
                cwdSegments,
                `Plugin "${input.plugin_mount.name}" cwd`,
              )
            : pluginRootHostAbs;

        const pluginDataRootReal = resolveContainedDirectory(
          this.dataDir,
          ['workspace', 'plugin-data'],
          'Plugin data',
          { create: true },
        );
        pluginDataAbs = resolveContainedDirectory(
          pluginDataRootReal,
          [input.plugin_mount.name],
          `Plugin data "${input.plugin_mount.name}"`,
          { create: true },
        );
        pluginDataQuotaMb = Math.min(
          512,
          Math.max(1, Math.trunc(input.plugin_mount.data_quota_mb ?? 64)),
        );
        const quotaBytes = pluginDataQuotaMb * 1024 * 1024;
        const usedBytes = assertTreeNoSymlinksAndMeasure(
          pluginDataAbs,
          `Plugin data "${input.plugin_mount.name}"`,
        );
        if (usedBytes > quotaBytes) {
          throw new AiloraError(
            'ERR_SANDBOX_PATH_VIOLATION',
            `Plugin data directory "${input.plugin_mount.name}" already exceeds its ${pluginDataQuotaMb} MB quota`,
          );
        }

        mkdirSync(viewsBaseDir, { recursive: true });
        pluginRootViewAbs = join(viewsBaseDir, `${safeJobTag}-${Date.now().toString(36)}-plugin`);
        tempViewDirs.push(pluginRootViewAbs);
        pluginWorkdirViewAbs =
          cwdSegments.length > 0 ? join(pluginRootViewAbs, ...cwdSegments) : pluginRootViewAbs;
        if (options.useEmptyMountpointsForBwrap) {
          mkdirSync(pluginWorkdirViewAbs, { recursive: true });
        } else {
          materializeReadOnlyCopy(pluginRootHostAbs, pluginRootViewAbs, { skipRootHistory: true });
          lockDirectoryReadOnly(pluginRootViewAbs);
        }
      }

      let copiesMaterialized = !options.useEmptyMountpointsForBwrap;
      const materializeFallbackCopies = (): void => {
        if (copiesMaterialized) return;
        copiesMaterialized = true;
        if (skillsViewAbs && validatedSkills.length > 0) {
          for (const item of validatedSkills) {
            const targetDir = join(skillsViewAbs, item.mountName);
            materializeReadOnlyCopy(item.hostDir, targetDir, { skipRootHistory: true });
          }
          lockDirectoryReadOnly(skillsViewAbs);
        }
        if (pluginRootViewAbs && pluginRootHostAbs) {
          materializeReadOnlyCopy(pluginRootHostAbs, pluginRootViewAbs, { skipRootHistory: true });
          lockDirectoryReadOnly(pluginRootViewAbs);
        }
        if (claudePluginRootViewAbs && claudePluginRootHostAbs) {
          materializeReadOnlyCopy(claudePluginRootHostAbs, claudePluginRootViewAbs, {
            skipRootHistory: true,
          });
          lockDirectoryReadOnly(claudePluginRootViewAbs);
        }
      };

      return {
        scratchAbs,
        artifactAbs,
        evidenceAbs,
        validatedSkills,
        skillsViewAbs,
        claudePluginRootHostAbs,
        claudePluginRootViewAbs,
        pluginRootHostAbs,
        pluginRootViewAbs,
        pluginWorkdirHostAbs,
        pluginWorkdirViewAbs,
        pluginDataAbs,
        pluginDataQuotaMb,
        materializeFallbackCopies,
        cleanupViews,
      };
    } catch (err) {
      cleanupViews();
      throw err;
    }
  }

  private pruneTerminalPersistentJobs(): void {
    const terminal: string[] = [];
    for (const [id, job] of this.persistentJobs.entries()) {
      if (job.status !== 'running' && job.status !== 'starting') {
        terminal.push(id);
      }
    }
    const excess = terminal.length - MAX_RETAINED_TERMINAL_JOBS;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i += 1) {
      const id = terminal[i];
      if (id) this.persistentJobs.delete(id);
    }
  }

  private resolveRunHomeDir(runId: string): string {
    const safeSegment = runId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96) || 'default';
    return join(this.homeDir, safeSegment);
  }

  private async buildChildEnvironment(input: {
    readonly runId: string;
    readonly envSafe: Record<string, string>;
    readonly networkProfile?: 'none' | 'build' | 'egress' | 'package' | undefined;
    readonly egressAllowlist?: readonly string[] | undefined;
    readonly mounts?:
      | {
          readonly scratchAbs: string;
          readonly artifactAbs?: string | undefined;
          readonly evidenceAbs?: string | undefined;
          readonly skillsViewAbs?: string | undefined;
          readonly claudePluginRootViewAbs?: string | undefined;
          readonly pluginRootViewAbs?: string | undefined;
          readonly pluginDataAbs?: string | undefined;
          readonly pluginDataQuotaMb?: number | undefined;
        }
      | undefined;
    readonly usePosixMountPaths: boolean;
  }): Promise<{
    readonly env: NodeJS.ProcessEnv;
    readonly jobProxy: BrowserSsrfProxyHandle | null;
  }> {
    const isWin = process.platform === 'win32';
    // Isolate HOME, Go (GOPATH/GOMODCACHE/GOCACHE/GOBIN), and Rust (CARGO_HOME/RUSTUP_HOME)
    // strictly per runId so .profile, .cargo/config.toml, unpacked crates/modules, and compiled
    // .a artifacts from Run A can NEVER poison Run B. Share only content-addressed download caches
    // (npm, pnpm with copy import mode, yarn, pip, uv) under `<dataDir>/local-exec-cache`.
    const runHomeDir = this.resolveRunHomeDir(input.runId);
    const runBinDir = join(runHomeDir, 'bin');
    const runGoRoot = join(runHomeDir, 'go');
    const runGoModCache = join(runGoRoot, 'pkg', 'mod');
    const runGoBuildCache = join(runHomeDir, '.cache', 'go-build');
    const runCargoHome = join(runHomeDir, '.cargo');
    const runRustupHome = join(runHomeDir, '.rustup');
    const tmpDir = join(runHomeDir, 'tmp');
    const pnpmStoreDir = join(this.cacheDir, 'pnpm-store');
    const yarnCacheDir = join(this.cacheDir, 'yarn');
    const uvCacheDir = join(this.cacheDir, 'uv');
    const appDataDir = join(runHomeDir, 'appdata');
    const localAppDataDir = join(runHomeDir, 'localappdata');
    mkdirSync(runBinDir, { recursive: true });
    mkdirSync(runGoModCache, { recursive: true });
    mkdirSync(runGoBuildCache, { recursive: true });
    mkdirSync(runCargoHome, { recursive: true });
    mkdirSync(runRustupHome, { recursive: true });
    mkdirSync(join(this.cacheDir, 'npm'), { recursive: true });
    mkdirSync(pnpmStoreDir, { recursive: true });
    mkdirSync(yarnCacheDir, { recursive: true });
    mkdirSync(join(this.cacheDir, 'pip'), { recursive: true });
    mkdirSync(uvCacheDir, { recursive: true });
    mkdirSync(join(this.cacheDir, 'xdg'), { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    if (isWin) {
      mkdirSync(appDataDir, { recursive: true });
      mkdirSync(localAppDataDir, { recursive: true });
    }

    const baseChild = buildWorkerChildEnv(this.baseEnv);
    // Never inherit real host Windows home/profile roots pointing at seal.key / ailora.db / vault.enc.
    delete baseChild['HOMEDRIVE'];
    delete baseChild['HOMEPATH'];
    delete baseChild['APPDATA'];
    delete baseChild['LOCALAPPDATA'];
    delete baseChild['USERPROFILE'];
    delete baseChild['TEMP'];
    delete baseChild['TMP'];
    delete baseChild['TMPDIR'];

    const hostRust = resolveHostRustToolchain(this.baseEnv);
    const augmentedPath = resolveChildToolchainPath(
      baseChild['PATH'],
      this.baseEnv,
      hostRust.toolchainBinDir,
    );
    const workspaceRootDir = join(this.dataDir, 'workspace');
    const workspaceToolsDir = join(workspaceRootDir, 'tools');
    const workspaceToolsBinDir = join(workspaceToolsDir, 'bin');
    const workspaceVenvDir = join(workspaceToolsDir, '.venv');
    const workspaceVenvBinDir = isWin
      ? join(workspaceVenvDir, 'Scripts')
      : join(workspaceVenvDir, 'bin');
    const prependToolPaths: string[] = [];
    if (existsSync(workspaceVenvBinDir)) prependToolPaths.push(workspaceVenvBinDir);
    if (existsSync(workspaceToolsBinDir)) prependToolPaths.push(workspaceToolsBinDir);
    if (existsSync(workspaceToolsDir)) prependToolPaths.push(workspaceToolsDir);
    const combinedPath =
      prependToolPaths.length > 0
        ? [...prependToolPaths, ...(augmentedPath ? [augmentedPath] : [])].join(delimiter)
        : augmentedPath;
    if (combinedPath) {
      baseChild['PATH'] = combinedPath;
    }

    const cargoJobs = resolveDefaultCargoBuildJobs(this.baseEnv);

    const env: NodeJS.ProcessEnv = {
      ...baseChild,
      HOME: runHomeDir,
      NPM_CONFIG_CACHE: join(this.cacheDir, 'npm'),
      NPM_CONFIG_STORE_DIR: pnpmStoreDir,
      PNPM_STORE_DIR: pnpmStoreDir,
      // Force copy import mode so editing node_modules or .venv in one run cannot mutate shared store inodes.
      PNPM_PACKAGE_IMPORT_METHOD: 'copy',
      NPM_CONFIG_PACKAGE_IMPORT_METHOD: 'copy',
      YARN_CACHE_FOLDER: yarnCacheDir,
      PIP_CACHE_DIR: join(this.cacheDir, 'pip'),
      UV_CACHE_DIR: uvCacheDir,
      UV_LINK_MODE: 'copy',
      GOPATH: runGoRoot,
      GOMODCACHE: runGoModCache,
      GOCACHE: runGoBuildCache,
      GOBIN: runBinDir,
      // Strictly per-run CARGO_HOME (never exposes host ~/.cargo/credentials.toml or cross-run config.toml).
      CARGO_HOME: runCargoHome,
      RUSTUP_HOME: hostRust.readOnlyRustupHome ?? runRustupHome,
      ...(cargoJobs ? { CARGO_BUILD_JOBS: cargoJobs } : {}),
      XDG_CACHE_HOME: join(this.cacheDir, 'xdg'),
      XDG_CONFIG_HOME: join(runHomeDir, '.config'),
      XDG_DATA_HOME: join(runHomeDir, '.local', 'share'),
      TMPDIR: tmpDir,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      CI: '1',
    };
    if (isWin) {
      env['USERPROFILE'] = runHomeDir;
      env['APPDATA'] = appDataDir;
      env['LOCALAPPDATA'] = localAppDataDir;
      env['TEMP'] = tmpDir;
      env['TMP'] = tmpDir;
      const driveMatch = /^([A-Za-z]:)(.*)$/.exec(runHomeDir);
      if (driveMatch && driveMatch[1] && driveMatch[2]) {
        env['HOMEDRIVE'] = driveMatch[1];
        env['HOMEPATH'] = driveMatch[2];
      }
    } else {
      env['npm_config_cache'] = join(this.cacheDir, 'npm');
      env['npm_config_store_dir'] = pnpmStoreDir;
      env['npm_config_package_import_method'] = 'copy';
    }

    const existingLower = isWin ? new Set(Object.keys(env).map((k) => k.toLowerCase())) : undefined;
    for (const [key, value] of Object.entries(input.envSafe)) {
      if (isForbiddenSafeEnvKey(key)) continue;
      const lower = key.toLowerCase();
      if (existingLower?.has(lower)) continue;
      env[key] = value;
      existingLower?.add(lower);
    }

    if (input.mounts) {
      const fmt = (p: string) => (input.usePosixMountPaths ? toPosixPath(p) : p);
      env['AILORA_SCRATCH_DIR'] = fmt(input.mounts.scratchAbs);
      if (existsSync(workspaceRootDir)) {
        env['AILORA_WORKSPACE_DIR'] = fmt(workspaceRootDir);
      }
      if (existsSync(workspaceToolsDir)) {
        env['AILORA_TOOLS_DIR'] = fmt(workspaceToolsDir);
      }
      if (existsSync(workspaceVenvDir)) {
        env['VIRTUAL_ENV'] = fmt(workspaceVenvDir);
      }
      if (input.mounts.artifactAbs) {
        env['AILORA_ARTIFACT_DIR'] = fmt(input.mounts.artifactAbs);
      }
      if (input.mounts.evidenceAbs) {
        env['AILORA_EVIDENCE_DIR'] = fmt(input.mounts.evidenceAbs);
      }
      if (input.mounts.skillsViewAbs) {
        env[SANDBOX_SKILLS_ENV_VAR] = fmt(input.mounts.skillsViewAbs);
      }
      if (input.mounts.pluginRootViewAbs) {
        env['AILORA_PLUGIN_ROOT'] = fmt(input.mounts.pluginRootViewAbs);
        env[SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR] = fmt(input.mounts.pluginRootViewAbs);
      } else if (input.mounts.claudePluginRootViewAbs) {
        env[SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR] = fmt(input.mounts.claudePluginRootViewAbs);
      }
      if (input.mounts.pluginDataAbs) {
        env['AILORA_PLUGIN_DATA'] = fmt(input.mounts.pluginDataAbs);
      }
      if (input.mounts.pluginDataQuotaMb !== undefined) {
        env['AILORA_PLUGIN_DATA_QUOTA_MB'] = String(input.mounts.pluginDataQuotaMb);
      }
    }

    const wantsNetwork =
      input.networkProfile === 'build' ||
      input.networkProfile === 'egress' ||
      input.networkProfile === 'package';
    let jobProxy: BrowserSsrfProxyHandle | null = null;
    if (wantsNetwork) {
      const narrowAllowlist =
        input.egressAllowlist &&
        input.egressAllowlist.length > 0 &&
        !input.egressAllowlist.some((entry) => entry.trim() === '*')
          ? input.egressAllowlist
          : undefined;
      let proxy: BrowserSsrfProxyHandle;
      if (narrowAllowlist) {
        const upstreamProxyUrl = resolveHostHttpProxyUrl(this.baseEnv);
        jobProxy = await this.startProxyFn({
          host: '127.0.0.1',
          port: 0,
          allowedHosts: narrowAllowlist,
          ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
        });
        proxy = jobProxy;
      } else {
        proxy = await this.ensureSsrfProxy();
      }
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      env['HTTP_PROXY'] = proxyUrl;
      env['HTTPS_PROXY'] = proxyUrl;
      env['NPM_CONFIG_PROXY'] = proxyUrl;
      env['NPM_CONFIG_HTTPS_PROXY'] = proxyUrl;
      // Keep NO_PROXY empty so loopback targets route through the SSRF proxy and fail closed.
      env['NO_PROXY'] = '';
      if (!isWin) {
        env['http_proxy'] = proxyUrl;
        env['https_proxy'] = proxyUrl;
        env['npm_config_proxy'] = proxyUrl;
        env['npm_config_https_proxy'] = proxyUrl;
        env['no_proxy'] = '';
      }
    } else {
      // Offline profile: point standard HTTP/HTTPS proxy clients to closed loopback port.
      env['HTTP_PROXY'] = 'http://127.0.0.1:1';
      env['HTTPS_PROXY'] = 'http://127.0.0.1:1';
      env['NO_PROXY'] = '';
      if (!isWin) {
        env['http_proxy'] = 'http://127.0.0.1:1';
        env['https_proxy'] = 'http://127.0.0.1:1';
        env['no_proxy'] = '';
      }
    }
    return { env, jobProxy };
  }

  private resolveSpawnSpec(
    command: readonly string[],
    mounts: {
      readonly scratchAbs: string;
      readonly artifactAbs?: string | undefined;
      readonly evidenceAbs?: string | undefined;
      readonly skillsViewAbs?: string | undefined;
      readonly pluginRootViewAbs?: string | undefined;
      readonly pluginDataAbs?: string | undefined;
    },
  ): {
    readonly executable: string;
    readonly args: string[];
    readonly usePosixMountPaths: boolean;
  } {
    const first = command[0] ?? '';
    const isPosixShellInvocation = first === '/bin/sh' || first === 'sh';
    const normalizePosixShellArgs = (rawArgs: readonly string[]): string[] => {
      // Rewrite login `-lc` -> non-login `-c` on BOTH POSIX and Windows Git Bash so `/etc/profile`
      // and `$HOME/.profile` can never clobber proxy/NO_PROXY/HOME isolation or persist payloads.
      // Also leave the raw `-c <script>` payload untouched so shell scripts starting with
      // `/scratch/...` or containing `..` are not mangled by argument path mapping.
      if ((rawArgs[0] === '-lc' || rawArgs[0] === '-c') && typeof rawArgs[1] === 'string') {
        return [
          '-c',
          rawArgs[1],
          ...rawArgs.slice(2).map((a) => mapContainerPathArg(a, mounts, true)),
        ];
      }
      return rawArgs.map((a) => mapContainerPathArg(a, mounts, true));
    };

    if (process.platform !== 'win32') {
      const mappedArgs = isPosixShellInvocation
        ? normalizePosixShellArgs(command.slice(1))
        : command.slice(1).map((a) => mapContainerPathArg(a, mounts, true));
      return { executable: first, args: mappedArgs, usePosixMountPaths: true };
    }

    if (isPosixShellInvocation) {
      const winSh = this.getWindowsPosixShell();
      if (winSh) {
        return {
          executable: winSh,
          args: normalizePosixShellArgs(command.slice(1)),
          usePosixMountPaths: true,
        };
      }
      // Fallback when Git Bash is absent on Windows: strip `umask 007` and run via cmd.exe.
      if ((command[1] === '-lc' || command[1] === '-c') && typeof command[2] === 'string') {
        const cleaned = command[2].replace(/^umask\s+\d+\r?\n/, '').trim();
        return {
          executable: this.baseEnv['ComSpec'] || this.baseEnv['COMSPEC'] || 'cmd.exe',
          args: ['/d', '/s', '/c', cleaned],
          usePosixMountPaths: false,
        };
      }
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'POSIX sh.exe (Git for Windows) is required to run shell script verification on Windows',
      );
    }

    const mappedArgs = command.slice(1).map((a) => mapContainerPathArg(a, mounts, false));
    return { executable: first, args: mappedArgs, usePosixMountPaths: false };
  }

  async execJob(
    rawRequest: BrokerExecInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse> {
    const input = LocalExecInputSchema.parse(rawRequest);
    const receipt = this.authorizeSandboxAction({
      run_id: input.run_id,
      workspace_subdir: input.workspace_subdir,
      use_case: auth.use_case,
      ...(auth.approval_id ? { approval_id: auth.approval_id } : {}),
      ...(auth.routine_id ? { routine_id: auth.routine_id } : {}),
      ...(auth.permission_mode ? { permission_mode: auth.permission_mode } : {}),
      ...(auth.origin_channel ? { origin_channel: auth.origin_channel } : {}),
      ...(auth.risk_tier ? { risk_tier: auth.risk_tier } : {}),
      ...(auth.impact_summary ? { impact_summary: auth.impact_summary } : {}),
      ...(auth.script_preview ? { script_preview: auth.script_preview } : {}),
      ...(auth.actor ? { actor: auth.actor } : {}),
      ...(auth.approval_destination ? { approval_destination: auth.approval_destination } : {}),
      ...(auth.package_resolved !== undefined ? { package_resolved: auth.package_resolved } : {}),
      ...(auth.read_only_workspace !== undefined
        ? { read_only_workspace: auth.read_only_workspace }
        : {}),
    });
    return this.execJobWithReceipt(input, receipt, signal);
  }

  private assertInboundEmailNoNetwork(
    runId: string,
    networkProfile: string | undefined,
    originChannel?: string | undefined,
  ): void {
    if (!networkProfile || networkProfile === 'none') return;
    if (originChannel === 'inbound_email') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Inbound-email-originated sandbox executions cannot enable network egress',
      );
    }
    const db = this.options.approvalGate?.getDatabase();
    if (!db) return;
    try {
      const metaRow = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json?: string } | undefined;
      if (!metaRow?.value_json) return;
      const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      if (parsed['origin_channel'] === 'inbound_email') {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Inbound-email-originated sandbox executions cannot enable network egress',
        );
      }
    } catch (err) {
      if (err instanceof AiloraError) throw err;
    }
  }

  async execJobWithReceipt(
    rawRequest: BrokerExecInput,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const input = LocalExecInputSchema.parse(rawRequest);
    this.assertValidReceipt(receipt, input.run_id, input.workspace_subdir);
    this.assertInboundEmailNoNetwork(input.run_id, input.network_profile, receipt.origin_channel);
    this.assertLocalFeaturesSupported(input);
    const epoch = this.cancelEpoch;
    const readOnlyWorkspace = receipt.read_only_workspace === true;
    const runOneShot = () => {
      if (this.disposed || this.cancelEpoch !== epoch) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Local workspace execution cancelled by reset or shutdown',
        );
      }
      return this.executeLocalOneShot(input, epoch, signal, readOnlyWorkspace);
    };
    if (input.sandbox_profile === 'build') {
      return this.withBuildExecSlot(signal, runOneShot);
    }
    return runOneShot();
  }

  private async executeLocalOneShot(
    input: BrokerExecInput,
    epoch: number,
    signal?: AbortSignal,
    readOnlyWorkspace = false,
  ): Promise<BrokerExecResponse> {
    if (this.disposed || this.cancelEpoch !== epoch) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local workspace executor has shut down or been cancelled',
      );
    }
    if (this.activeOneShotCount >= this.maxConcurrentJobs) {
      throw new AiloraError('ERR_RATE_LIMITED', 'Local workspace concurrency cap reached', {
        httpStatus: 429,
        retryable: true,
      });
    }

    // Reserve concurrency slot synchronously BEFORE any async proxy startup (prevents TOCTOU burst).
    this.activeOneShotCount += 1;
    let jobProxy: BrowserSsrfProxyHandle | null = null;
    let sandboxCleanup: (() => void) | null = null;
    let mountsCleanup: (() => void) | null = null;
    try {
      const osProbe = await probeOsSandboxSupport({ env: this.baseEnv });
      const useLinuxBwrapMountpoints = osProbe.active && osProbe.platform === 'linux';
      const mounts = this.resolveMounts(input, {
        useEmptyMountpointsForBwrap: useLinuxBwrapMountpoints,
      });
      mountsCleanup = mounts.cleanupViews;
      const spawnSpec = this.resolveSpawnSpec(input.command, mounts);
      const built = await this.buildChildEnvironment({
        runId: input.run_id,
        envSafe: input.env_safe ?? {},
        networkProfile: input.network_profile,
        egressAllowlist: input.egress_allowlist,
        mounts,
        usePosixMountPaths: spawnSpec.usePosixMountPaths,
      });
      jobProxy = built.jobProxy;
      if (this.disposed || this.cancelEpoch !== epoch) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Local workspace executor has shut down or been cancelled',
        );
      }
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      // Bind directly onto existing per-job host mountpoint directories under
      // `<dataDir>/cache/local-exec-skills/` so Linux `bwrap` NEVER attempts `mkdir` on read-only
      // `/` and `AILORA_SKILLS_DIR`, `AILORA_PLUGIN_ROOT`, `resolveSpawnSpec`, and `allowReadPaths`
      // all share the exact same canonical path.
      const readOnlyBinds: ReadOnlyBindMount[] = [
        ...(mounts.skillsViewAbs
          ? mounts.validatedSkills.map((s) => ({
              source: s.hostDir,
              target: toPosixPath(join(mounts.skillsViewAbs!, s.mountName)),
            }))
          : []),
        ...(mounts.claudePluginRootHostAbs && mounts.claudePluginRootViewAbs
          ? [
              {
                source: mounts.claudePluginRootHostAbs,
                target: toPosixPath(mounts.claudePluginRootViewAbs),
              },
            ]
          : []),
        ...(mounts.pluginRootHostAbs && mounts.pluginRootViewAbs
          ? [{ source: mounts.pluginRootHostAbs, target: toPosixPath(mounts.pluginRootViewAbs) }]
          : []),
      ];
      const isSharedWorkspace = isSafeSharedWorkspaceSubdir(input.workspace_subdir);
      const sharedWorkspaceRoot = join(this.dataDir, 'workspace');
      const allowReadPaths = [
        ...(readOnlyWorkspace ? [isSharedWorkspace ? sharedWorkspaceRoot : mounts.scratchAbs] : []),
        ...(mounts.artifactAbs ? [mounts.artifactAbs] : []),
        ...(mounts.skillsViewAbs ? [mounts.skillsViewAbs] : []),
        ...(mounts.claudePluginRootViewAbs ? [mounts.claudePluginRootViewAbs] : []),
        ...(mounts.pluginRootViewAbs ? [mounts.pluginRootViewAbs] : []),
      ];
      const allowWritePaths = [
        ...(readOnlyWorkspace
          ? []
          : [
              ...(isSharedWorkspace ? [sharedWorkspaceRoot] : []),
              mounts.scratchAbs,
              ...(mounts.evidenceAbs ? [mounts.evidenceAbs] : []),
              ...(mounts.pluginDataAbs ? [mounts.pluginDataAbs] : []),
            ]),
        this.resolveRunHomeDir(input.run_id),
        this.cacheDir,
      ];

      const startMs = this.now();
      const effectiveSpec = await wrapSpawnSpecWithOsSandbox({
        executable: spawnSpec.executable,
        args: spawnSpec.args,
        dataDir: this.dataDir,
        allowWritePaths,
        allowReadPaths,
        ...(readOnlyWorkspace ? { readOnlyWorkspace: true } : {}),
        ...(readOnlyBinds.length > 0 ? { readOnlyBinds } : {}),
        ...(mounts.pluginWorkdirViewAbs
          ? { readOnlyBindChdir: toPosixPath(mounts.pluginWorkdirViewAbs) }
          : {}),
        networkProfile: input.network_profile,
        abortSignal: signal,
        baseEnv: this.baseEnv,
      });
      sandboxCleanup = effectiveSpec.cleanup;
      if (
        useLinuxBwrapMountpoints &&
        (!effectiveSpec.sandboxed || !effectiveSpec.appliedReadOnlyBinds)
      ) {
        mounts.materializeFallbackCopies();
      }
      const effectiveCwd = mounts.pluginWorkdirViewAbs ?? mounts.scratchAbs;
      // Re-check cancellation/shutdown AFTER async sandbox wrap before spawning a child.
      if (this.disposed || this.cancelEpoch !== epoch) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Local workspace executor has shut down or been cancelled',
        );
      }
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      return await new Promise<BrokerExecResponse>((resolveExec, rejectExec) => {
        const child = spawn(effectiveSpec.executable, [...effectiveSpec.args], {
          cwd: effectiveCwd,
          env: built.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
        this.activeOneShotChildren.add(child);
        child.stdin?.on('error', () => undefined);

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        let timedOut = false;
        let settled = false;

        const appendBounded = (chunks: Buffer[], chunk: Buffer, currentBytes: number): number => {
          const remaining = MAX_STREAM_OUTPUT_BYTES - currentBytes;
          if (remaining <= 0) {
            truncated = true;
            return currentBytes;
          }
          if (chunk.byteLength > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            truncated = true;
            return currentBytes + remaining;
          }
          chunks.push(chunk);
          return currentBytes + chunk.byteLength;
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutBytes = appendBounded(stdoutChunks, chunk, stdoutBytes);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBytes = appendBounded(stderrChunks, chunk, stderrBytes);
        });

        const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 60_000, 1_000), 600_000);
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          killProcessTree(child);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const cleanupListeners = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.activeOneShotChildren.delete(child);
        };

        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolveExec(
            BrokerExecResponseSchema.parse({
              job_id: input.job_id,
              exit_code: 127,
              timed_out: false,
              oom_killed: false,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: `${Buffer.concat(stderrChunks).toString('utf8')}${stderrBytes > 0 ? '\n' : ''}${err.message}`,
              truncated,
              duration_ms: Math.max(0, this.now() - startMs),
            }),
          );
        });

        child.once('close', (code) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (signal?.aborted) {
            rejectExec(
              signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'),
            );
            return;
          }
          resolveExec(
            BrokerExecResponseSchema.parse({
              job_id: input.job_id,
              exit_code: timedOut ? null : (code ?? 1),
              timed_out: timedOut,
              oom_killed: false,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              truncated,
              duration_ms: Math.max(0, this.now() - startMs),
            }),
          );
        });

        if (input.stdin_text !== undefined) {
          child.stdin?.end(input.stdin_text, 'utf8');
        } else {
          child.stdin?.end();
        }
      });
    } finally {
      this.activeOneShotCount = Math.max(0, this.activeOneShotCount - 1);
      sandboxCleanup?.();
      mountsCleanup?.();
      if (jobProxy) {
        await jobProxy.close().catch(() => undefined);
      }
    }
  }

  private async withBuildExecSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const abortError = (): unknown =>
      signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    if (signal?.aborted) throw abortError();

    const prev = this.buildExecTail;
    let releaseSlot!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseSlot = resolveGate;
    });
    this.buildExecTail = prev.then(
      () => gate,
      () => gate,
    );

    let slotAcquired = false;
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      releaseSlot();
    };
    try {
      if (signal) {
        await new Promise<void>((resolveWait, rejectWait) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            rejectWait(abortError());
          };
          if (signal.aborted) {
            settled = true;
            rejectWait(abortError());
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          const onReady = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) rejectWait(abortError());
            else {
              slotAcquired = true;
              resolveWait();
            }
          };
          prev.then(onReady, onReady);
        });
      } else {
        await prev;
        slotAcquired = true;
      }
      return await fn();
    } finally {
      if (slotAcquired) {
        releaseOnce();
      } else {
        void prev.then(releaseOnce, releaseOnce);
      }
    }
  }

  async startJob(
    rawRequest: BrokerJobStartInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse> {
    const input = LocalJobStartInputSchema.parse(rawRequest);
    const receipt = this.authorizeSandboxAction({
      run_id: input.run_id,
      workspace_subdir: input.workspace_subdir,
      use_case: auth.use_case,
      ...(auth.approval_id ? { approval_id: auth.approval_id } : {}),
      ...(auth.routine_id ? { routine_id: auth.routine_id } : {}),
      ...(auth.permission_mode ? { permission_mode: auth.permission_mode } : {}),
      ...(auth.origin_channel ? { origin_channel: auth.origin_channel } : {}),
      ...(auth.risk_tier ? { risk_tier: auth.risk_tier } : {}),
      ...(auth.impact_summary ? { impact_summary: auth.impact_summary } : {}),
      ...(auth.actor ? { actor: auth.actor } : {}),
      ...(auth.approval_destination ? { approval_destination: auth.approval_destination } : {}),
      ...(auth.package_resolved !== undefined ? { package_resolved: auth.package_resolved } : {}),
      ...(auth.read_only_workspace !== undefined
        ? { read_only_workspace: auth.read_only_workspace }
        : {}),
    });
    return this.startJobWithReceipt(input, receipt, signal);
  }

  async startJobWithReceipt(
    rawInput: Omit<BrokerJobStartInput, 'use_case'>,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const input = LocalJobStartInputSchema.parse(rawInput);
    this.assertValidReceipt(receipt, input.run_id, input.workspace_subdir);
    this.assertInboundEmailNoNetwork(input.run_id, input.network_profile, receipt.origin_channel);
    this.assertLocalFeaturesSupported(input);
    if (this.disposed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Local workspace executor has shut down',
      );
    }
    if (this.persistentJobs.has(input.job_id)) {
      throw new AiloraError('ERR_CONFLICT', `Local job "${input.job_id}" already exists`);
    }
    const activePersistent = [...this.persistentJobs.values()].filter(
      (j) => j.status === 'running' || j.status === 'starting',
    ).length;
    if (activePersistent + this.pendingPersistentStarts >= this.maxConcurrentJobs * 2) {
      throw new AiloraError('ERR_RATE_LIMITED', 'Local persistent job concurrency cap reached', {
        httpStatus: 429,
        retryable: true,
      });
    }

    const epoch = this.cancelEpoch;
    this.pendingPersistentStarts += 1;
    let jobProxy: BrowserSsrfProxyHandle | null = null;
    let sandboxCleanup: (() => void) | null = null;
    let mountsCleanup: (() => void) | null = null;
    try {
      const osProbe = await probeOsSandboxSupport({ env: this.baseEnv });
      const useLinuxBwrapMountpoints = osProbe.active && osProbe.platform === 'linux';
      const mounts = this.resolveMounts(input, {
        useEmptyMountpointsForBwrap: useLinuxBwrapMountpoints,
      });
      mountsCleanup = mounts.cleanupViews;
      const spawnSpec = this.resolveSpawnSpec(input.command, mounts);
      const built = await this.buildChildEnvironment({
        runId: input.run_id,
        envSafe: input.env_safe ?? {},
        networkProfile: input.network_profile,
        egressAllowlist: input.egress_allowlist,
        mounts,
        usePosixMountPaths: spawnSpec.usePosixMountPaths,
      });
      jobProxy = built.jobProxy;
      if (this.disposed || this.cancelEpoch !== epoch) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Local workspace executor has shut down or been cancelled',
        );
      }
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      if (this.persistentJobs.has(input.job_id)) {
        throw new AiloraError('ERR_CONFLICT', `Local job "${input.job_id}" already exists`);
      }

      const readOnlyBinds: ReadOnlyBindMount[] = [
        ...(mounts.skillsViewAbs
          ? mounts.validatedSkills.map((s) => ({
              source: s.hostDir,
              target: toPosixPath(join(mounts.skillsViewAbs!, s.mountName)),
            }))
          : []),
        ...(mounts.claudePluginRootHostAbs && mounts.claudePluginRootViewAbs
          ? [
              {
                source: mounts.claudePluginRootHostAbs,
                target: toPosixPath(mounts.claudePluginRootViewAbs),
              },
            ]
          : []),
        ...(mounts.pluginRootHostAbs && mounts.pluginRootViewAbs
          ? [{ source: mounts.pluginRootHostAbs, target: toPosixPath(mounts.pluginRootViewAbs) }]
          : []),
      ];
      const readOnlyWorkspace = receipt.read_only_workspace === true;
      const isSharedWorkspace = isSafeSharedWorkspaceSubdir(input.workspace_subdir);
      const sharedWorkspaceRoot = join(this.dataDir, 'workspace');
      const allowReadPaths = [
        ...(readOnlyWorkspace ? [isSharedWorkspace ? sharedWorkspaceRoot : mounts.scratchAbs] : []),
        ...(mounts.artifactAbs ? [mounts.artifactAbs] : []),
        ...(mounts.skillsViewAbs ? [mounts.skillsViewAbs] : []),
        ...(mounts.claudePluginRootViewAbs ? [mounts.claudePluginRootViewAbs] : []),
        ...(mounts.pluginRootViewAbs ? [mounts.pluginRootViewAbs] : []),
      ];
      const allowWritePaths = [
        ...(readOnlyWorkspace
          ? []
          : [
              ...(isSharedWorkspace ? [sharedWorkspaceRoot] : []),
              mounts.scratchAbs,
              ...(mounts.evidenceAbs ? [mounts.evidenceAbs] : []),
              ...(mounts.pluginDataAbs ? [mounts.pluginDataAbs] : []),
            ]),
        this.resolveRunHomeDir(input.run_id),
        this.cacheDir,
      ];

      const effectiveSpec = await wrapSpawnSpecWithOsSandbox({
        executable: spawnSpec.executable,
        args: spawnSpec.args,
        dataDir: this.dataDir,
        allowWritePaths,
        allowReadPaths,
        ...(readOnlyWorkspace ? { readOnlyWorkspace: true } : {}),
        ...(readOnlyBinds.length > 0 ? { readOnlyBinds } : {}),
        ...(mounts.pluginWorkdirViewAbs
          ? { readOnlyBindChdir: toPosixPath(mounts.pluginWorkdirViewAbs) }
          : {}),
        networkProfile: input.network_profile,
        abortSignal: signal,
        baseEnv: this.baseEnv,
      });
      sandboxCleanup = effectiveSpec.cleanup;
      if (
        useLinuxBwrapMountpoints &&
        (!effectiveSpec.sandboxed || !effectiveSpec.appliedReadOnlyBinds)
      ) {
        mounts.materializeFallbackCopies();
      }
      const effectiveCwd = mounts.pluginWorkdirViewAbs ?? mounts.scratchAbs;
      // Re-check cancellation/shutdown/duplicate ID AFTER async sandbox wrap before spawning.
      if (this.disposed || this.cancelEpoch !== epoch) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Local workspace executor has shut down or been cancelled',
        );
      }
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      if (this.persistentJobs.has(input.job_id)) {
        throw new AiloraError('ERR_CONFLICT', `Local job "${input.job_id}" already exists`);
      }

      const child = spawn(effectiveSpec.executable, [...effectiveSpec.args], {
        cwd: effectiveCwd,
        env: built.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      child.stdin?.on('error', () => undefined);

      const startedMs = this.now();
      const ttlMs = Math.min(Math.max(input.ttl_ms ?? 300_000, 1_000), 1_800_000);
      const startedAt = new Date(startedMs).toISOString();
      const expiresAt = new Date(startedMs + ttlMs).toISOString();

      const ownedProxy = jobProxy;
      jobProxy = null;
      const ownedSandboxCleanup = sandboxCleanup;
      sandboxCleanup = null;
      const ownedMountsCleanup = mountsCleanup;
      mountsCleanup = null;
      const ownedCleanup = () => {
        ownedSandboxCleanup();
        ownedMountsCleanup();
      };
      const closeOwnedProxy = () => {
        if (ownedProxy) {
          void ownedProxy.close().catch(() => undefined);
        }
      };
      const closeOwnedResources = () => {
        ownedCleanup();
        closeOwnedProxy();
      };

      const record: ActivePersistentJob = {
        jobId: input.job_id,
        runId: input.run_id,
        workspaceSubdir: input.workspace_subdir,
        approvalId: receipt.approval_id,
        useCase: receipt.use_case,
        child,
        jobProxy: ownedProxy,
        sandboxCleanup: ownedCleanup,
        startedAt,
        expiresAt,
        status: 'running',
        exitCode: null,
        endedAt: null,
        outputChunks: [],
        outputBytes: 0,
        outputTruncated: false,
        ttlTimer: null,
      };

      const appendOutput = (chunk: Buffer) => {
        const remaining = MAX_PERSISTENT_OUTPUT_BYTES - record.outputBytes;
        if (remaining <= 0) {
          record.outputTruncated = true;
          return;
        }
        if (chunk.byteLength > remaining) {
          record.outputChunks.push(chunk.subarray(0, remaining));
          record.outputBytes += remaining;
          record.outputTruncated = true;
          return;
        }
        record.outputChunks.push(chunk);
        record.outputBytes += chunk.byteLength;
      };

      child.stdout?.on('data', appendOutput);
      child.stderr?.on('data', appendOutput);

      child.once('error', (err) => {
        appendOutput(Buffer.from(`\n${err.message}\n`, 'utf8'));
        record.status = 'failed';
        record.exitCode = 127;
        record.endedAt = new Date(this.now()).toISOString();
        if (record.ttlTimer) {
          clearTimeout(record.ttlTimer);
          record.ttlTimer = null;
        }
        closeOwnedResources();
        this.pruneTerminalPersistentJobs();
      });

      child.once('close', (code) => {
        if (record.status === 'running' || record.status === 'starting') {
          record.status = 'exited';
        }
        record.exitCode = code;
        record.endedAt = new Date(this.now()).toISOString();
        if (record.ttlTimer) {
          clearTimeout(record.ttlTimer);
          record.ttlTimer = null;
        }
        closeOwnedResources();
        this.pruneTerminalPersistentJobs();
      });

      record.ttlTimer = setTimeout(() => {
        record.ttlTimer = null;
        if (record.status === 'running' || record.status === 'starting') {
          record.status = 'killed';
          record.endedAt = new Date(this.now()).toISOString();
          killProcessTree(child);
        }
        // Close egress proxy immediately; sandbox mount cleanup runs once the child actually exits.
        closeOwnedProxy();
      }, ttlMs);
      record.ttlTimer.unref?.();

      this.persistentJobs.set(input.job_id, record);
      this.pruneTerminalPersistentJobs();
      return BrokerJobStartResponseSchema.parse({
        job_id: record.jobId,
        status: record.status,
        started_at: record.startedAt,
        expires_at: record.expiresAt,
      });
    } finally {
      this.pendingPersistentStarts = Math.max(0, this.pendingPersistentStarts - 1);
      sandboxCleanup?.();
      mountsCleanup?.();
      if (jobProxy) {
        await jobProxy.close().catch(() => undefined);
      }
    }
  }

  private getAuthorizedJob(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
  }): ActivePersistentJob {
    this.assertValidControlInput(input);
    const job = this.persistentJobs.get(input.job_id);
    if (!job || job.runId !== input.run_id) {
      throw new AiloraError('ERR_NOT_FOUND', `Local job "${input.job_id}" not found`);
    }
    if (job.approvalId !== input.approval_id || job.useCase !== input.use_case) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        `Job control credentials do not match local job "${input.job_id}"`,
      );
    }
    return job;
  }

  async pollJob(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
  }): Promise<BrokerJobPollResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const job = this.getAuthorizedJob(input);
    const output = Buffer.concat(job.outputChunks).toString('utf8');
    return BrokerJobPollResponseSchema.parse({
      job_id: job.jobId,
      status: job.status,
      exit_code: job.exitCode,
      output,
      output_bytes: job.outputBytes,
      output_truncated: job.outputTruncated,
      ports: [],
      started_at: job.startedAt,
      ended_at: job.endedAt,
      expires_at: job.expiresAt,
    });
  }

  async writeJob(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
    readonly input_text: string;
  }): Promise<BrokerJobWriteResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const job = this.getAuthorizedJob(input);
    if (job.status !== 'running' || !job.child.stdin || job.child.stdin.destroyed) {
      throw new AiloraError('ERR_CONFLICT', `Local job "${input.job_id}" is not accepting input`);
    }
    const buf = Buffer.from(input.input_text, 'utf8');
    job.child.stdin.write(buf);
    return BrokerJobWriteResponseSchema.parse({
      job_id: job.jobId,
      written_bytes: buf.byteLength,
    });
  }

  async killPersistentJob(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
  }): Promise<BrokerJobKillResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const job = this.getAuthorizedJob(input);
    if (job.ttlTimer) {
      clearTimeout(job.ttlTimer);
      job.ttlTimer = null;
    }
    const wasActive = job.status === 'running' || job.status === 'starting';
    if (wasActive) {
      job.status = 'killed';
      job.endedAt = new Date(this.now()).toISOString();
      killProcessTree(job.child);
    }
    if (job.jobProxy) {
      await job.jobProxy.close().catch(() => undefined);
    }
    if (job.child.exitCode !== null || job.child.signalCode !== null) {
      job.sandboxCleanup();
    }
    this.pruneTerminalPersistentJobs();
    return BrokerJobKillResponseSchema.parse({
      job_id: job.jobId,
      killed: wasActive,
      status: job.status,
    });
  }

  async listPersistentJobs(input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case: string;
    readonly approval_id: string;
  }): Promise<BrokerJobListResponse['jobs']> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    this.assertValidControlInput(input);
    const jobs = [...this.persistentJobs.values()]
      .filter((j) => j.runId === input.run_id && j.useCase === input.use_case)
      .map((j) => ({
        job_id: j.jobId,
        run_id: j.runId,
        workspace_subdir: j.workspaceSubdir,
        status: j.status,
        started_at: j.startedAt,
        expires_at: j.expiresAt,
      }));
    return BrokerJobListResponseSchema.parse({ jobs }).jobs;
  }

  /**
   * Stops all active one-shot & persistent child processes without permanently disposing the
   * executor. Called before factory reset and backup restore so file locks clear cleanly.
   */
  async cancelAllJobs(): Promise<void> {
    this.cancelEpoch += 1;
    const waitExits: Promise<void>[] = [];
    const closeProxies: Promise<void>[] = [];
    const pendingCleanups: Array<() => void> = [];
    for (const child of [...this.activeOneShotChildren]) {
      killProcessTree(child);
      waitExits.push(waitForChildExit(child));
    }
    this.activeOneShotChildren.clear();
    for (const job of this.persistentJobs.values()) {
      if (job.ttlTimer) {
        clearTimeout(job.ttlTimer);
        job.ttlTimer = null;
      }
      if (job.status === 'running' || job.status === 'starting') {
        job.status = 'killed';
        job.endedAt = new Date(this.now()).toISOString();
        killProcessTree(job.child);
        waitExits.push(waitForChildExit(job.child));
      } else if (job.child.exitCode === null && job.child.signalCode === null) {
        killProcessTree(job.child);
        waitExits.push(waitForChildExit(job.child));
      }
      if (job.jobProxy) {
        closeProxies.push(job.jobProxy.close().catch(() => undefined));
      }
      pendingCleanups.push(job.sandboxCleanup);
    }
    this.persistentJobs.clear();
    await Promise.all([...waitExits, ...closeProxies]);
    for (const cleanup of pendingCleanups) {
      cleanup();
    }
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    await this.cancelAllJobs();
    const proxy = this.proxyHandle;
    this.proxyHandle = null;
    if (proxy) {
      await proxy.close().catch(() => undefined);
    }
  }
}
