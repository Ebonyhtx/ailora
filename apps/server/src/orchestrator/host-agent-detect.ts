import { execFile } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import {
  DetectedExternalAgentSchema,
  HostExternalAgentsResponseSchema,
  KNOWN_EXTERNAL_AGENT_CLIS,
  resolveExternalAgentInstallCommand,
  type DetectedExternalAgent,
  type HostAgentAuthStatus,
  type HostExternalAgentsResponse,
  type KnownExternalAgentCliSpec,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import {
  buildHostAgentPathEnv,
  isPathInsideDir,
  resolveHostAgentToolsRoot,
} from './host-agent-paths.js';

export interface HostAgentProbeOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly dataDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly timeoutMs?: number | undefined;
  readonly hasVaultCredential?: ((agentId: string) => boolean) | undefined;
  readonly probeCommand?:
    | ((
        command: string,
        args: readonly string[],
        options: {
          readonly env: Readonly<Record<string, string>>;
          readonly timeoutMs: number;
        },
      ) => Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }>)
    | undefined;
}

export interface ResolvedHostExecutable {
  readonly command: string;
  readonly absPath: string;
  readonly execCommand: string;
  readonly execPrefixArgs: readonly string[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 15_000;
const MAX_SHIM_BYTES = 4096;

function isRegularExecutable(absPath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(absPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function extractSafeNodeScriptFromCmdShim(
  cmdAbsPath: string,
  platform: NodeJS.Platform,
): string | null {
  try {
    const shimLstat = lstatSync(cmdAbsPath);
    if (shimLstat.isSymbolicLink() || !shimLstat.isFile() || shimLstat.size > MAX_SHIM_BYTES) {
      return null;
    }
    const raw = readFileSync(cmdAbsPath, 'utf8');
    // Support official Node.js `npm.cmd` (`NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js`),
    // standard npm `.bin` shims (`"%dp0%\..\pkg\cli.js"`), and `%~dp0\...` node wrappers.
    const npmCliMatch = /NPM_CLI_JS=%~?dp0%?[\\/]+([^"\r\n]+?\.(?:c|m)?js)/i.exec(raw);
    const dp0Match = /"%(?:~dp0|dp0%)[\\/]+([^"\r\n]+?\.(?:c|m)?js)"/i.exec(raw);
    const relTarget = npmCliMatch?.[1] ?? dp0Match?.[1];
    if (!relTarget) return null;
    const realShimDir = realpathSync(dirname(cmdAbsPath));
    // Permit sibling resolution within enclosing `node_modules` when shim lives in `.../node_modules/.bin`.
    const shimDirBase = basename(realShimDir).toLowerCase();
    const parentDir = dirname(realShimDir);
    const allowedRoot =
      shimDirBase === '.bin' && basename(parentDir).toLowerCase() === 'node_modules'
        ? realpathSync(parentDir)
        : realShimDir;
    const candidate = resolve(realShimDir, relTarget.replace(/\\/g, sep));
    if (!existsSync(candidate)) return null;
    const realCandidate = realpathSync(candidate);
    if (!statSync(realCandidate).isFile()) return null;
    const normRoot = platform === 'win32' ? allowedRoot.toLowerCase() : allowedRoot;
    const normCandidate = platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
    if (!normCandidate.startsWith(`${normRoot}${sep}`)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

const WIN32_LAUNCHABLE_EXTS = new Set(['.exe', '.com', '.cmd', '.bat']);

export function resolveHostExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ResolvedHostExecutable | null {
  const rawPath = env['PATH'] ?? env['Path'] ?? '';
  if (!rawPath.trim()) return null;
  const pathSep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(pathSep)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const rawPathExts =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.EXE;.COM;.CMD;.BAT')
          .split(';')
          .map((ext) => ext.trim().toLowerCase())
          .filter((ext) => WIN32_LAUNCHABLE_EXTS.has(ext))
      : [''];
  const pathExts =
    platform === 'win32' && rawPathExts.length === 0
      ? ['.exe', '.com', '.cmd', '.bat']
      : rawPathExts;

  for (const dir of dirs) {
    if (platform === 'win32') {
      const hasExt = extname(command).length > 0;
      const candidates = hasExt ? [command] : pathExts.map((ext) => `${command}${ext}`);
      for (const name of candidates) {
        const absPath = join(dir, name);
        if (!isRegularExecutable(absPath, platform)) continue;
        const lowerExt = extname(absPath).toLowerCase();
        if (lowerExt === '.cmd' || lowerExt === '.bat') {
          const jsEntry = extractSafeNodeScriptFromCmdShim(absPath, platform);
          if (jsEntry) {
            return { command, absPath, execCommand: process.execPath, execPrefixArgs: [jsEntry] };
          }
          // Skip unlaunchable or rejected .cmd/.bat shims rather than falsely marking ready.
          continue;
        }
        // Only Win32 PE executables (.exe/.com) are directly launchable with shell: false.
        if (lowerExt !== '.exe' && lowerExt !== '.com') continue;
        return { command, absPath, execCommand: absPath, execPrefixArgs: [] };
      }
    } else {
      const absPath = join(dir, command);
      if (!isRegularExecutable(absPath, platform)) continue;
      return { command, absPath, execCommand: absPath, execPrefixArgs: [] };
    }
  }
  return null;
}

export function stripAnsiAndControlChars(input: string): string {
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
    if (code < 32 || code === 127) {
      out += ' ';
      continue;
    }
    out += input[i]!;
  }
  return out;
}

function parseVersionLine(stdout: string, stderr: string): string | null {
  for (const rawLine of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cleaned = stripAnsiAndControlChars(line).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

function defaultProbeCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise) => {
    if (!command) {
      resolvePromise({ ok: false, stdout: '', stderr: '' });
      return;
    }
    execFile(
      command,
      [...args],
      {
        shell: false,
        timeout: options.timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { ...options.env },
      },
      (err, stdout, stderr) => {
        resolvePromise({
          ok: !err,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      },
    );
  });
}

async function probeCliAuthStatus(
  spec: KnownExternalAgentCliSpec,
  resolvedBase: ResolvedHostExecutable | null,
  options: {
    readonly sanitizedEnv: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly hasVaultCredential?: ((agentId: string) => boolean) | undefined;
    readonly probeCommand: NonNullable<HostAgentProbeOptions['probeCommand']>;
  },
): Promise<HostAgentAuthStatus> {
  if (options.hasVaultCredential?.(spec.id)) {
    return 'signed_in';
  }
  if (!resolvedBase?.execCommand) return 'unknown';
  const authTimeout = Math.min(options.timeoutMs, 1800);
  if (spec.id === 'agy') {
    const res = await options.probeCommand(
      resolvedBase.execCommand,
      [...resolvedBase.execPrefixArgs, 'login', '--status'],
      { env: options.sanitizedEnv, timeoutMs: authTimeout },
    );
    return res.ok ? 'signed_in' : 'signed_out';
  }
  if (spec.id === 'codex') {
    const res = await options.probeCommand(
      resolvedBase.execCommand,
      [...resolvedBase.execPrefixArgs, 'login', 'status'],
      { env: options.sanitizedEnv, timeoutMs: authTimeout },
    );
    return res.ok ? 'signed_in' : 'signed_out';
  }
  if (spec.id === 'claude-code') {
    const res = await options.probeCommand(
      resolvedBase.execCommand,
      [...resolvedBase.execPrefixArgs, 'auth', 'status'],
      { env: options.sanitizedEnv, timeoutMs: authTimeout },
    );
    if (!res.ok) return 'signed_out';
    const raw = res.stdout.trim();
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as { loggedIn?: unknown };
        if (typeof parsed.loggedIn === 'boolean') {
          return parsed.loggedIn ? 'signed_in' : 'signed_out';
        }
      } catch {
        // fall through to exit-0 semantics
      }
    }
    return 'signed_in';
  }
  return 'unknown';
}

async function detectHostCli(
  spec: KnownExternalAgentCliSpec,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly toolsRoot: string | null;
    readonly sanitizedEnv: Readonly<Record<string, string>>;
    readonly platform: NodeJS.Platform;
    readonly timeoutMs: number;
    readonly hasVaultCredential?: ((agentId: string) => boolean) | undefined;
    readonly probeCommand: NonNullable<HostAgentProbeOptions['probeCommand']>;
  },
): Promise<DetectedExternalAgent> {
  let resolvedAcp: ResolvedHostExecutable | null = null;
  for (const candidate of spec.acp_commands) {
    const found = resolveHostExecutableOnPath(candidate, options.env, options.platform);
    if (found) {
      resolvedAcp = found;
      break;
    }
  }
  const resolvedBase =
    resolvedAcp && resolvedAcp.command === spec.base_command
      ? resolvedAcp
      : resolveHostExecutableOnPath(spec.base_command, options.env, options.platform);

  const baseInstalled = Boolean(resolvedBase);
  const status = resolvedAcp ? 'ready' : baseInstalled ? 'needs_bridge' : 'not_installed';
  const versionTarget = resolvedAcp ?? resolvedBase;
  let version: string | null = null;
  if (versionTarget && versionTarget.execCommand) {
    const res = await options.probeCommand(
      versionTarget.execCommand,
      [...versionTarget.execPrefixArgs, '--version'],
      { env: options.sanitizedEnv, timeoutMs: options.timeoutMs },
    );
    if (res.ok) {
      version = parseVersionLine(res.stdout, res.stderr);
    }
  }
  let acpArgs = [...spec.acp_args];
  if (spec.id === 'gemini' && resolvedAcp?.execCommand) {
    const helpRes = await options.probeCommand(
      resolvedAcp.execCommand,
      [...resolvedAcp.execPrefixArgs, '--help'],
      { env: options.sanitizedEnv, timeoutMs: options.timeoutMs },
    );
    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    if (/(?:^|\s)--acp(?:\s|,|$)/.test(helpText)) {
      acpArgs = ['--acp'];
    } else if (/(?:^|\s)--experimental-acp(?:\s|,|$)/.test(helpText)) {
      acpArgs = ['--experimental-acp'];
    }
  }
  const managedInstall = Boolean(
    options.toolsRoot &&
    ((resolvedAcp && isPathInsideDir(resolvedAcp.absPath, options.toolsRoot, options.platform)) ||
      (resolvedBase && isPathInsideDir(resolvedBase.absPath, options.toolsRoot, options.platform))),
  );
  const authStatus =
    status === 'not_installed'
      ? 'unknown'
      : await probeCliAuthStatus(spec, resolvedBase, {
          sanitizedEnv: options.sanitizedEnv,
          timeoutMs: options.timeoutMs,
          hasVaultCredential: options.hasVaultCredential,
          probeCommand: options.probeCommand,
        });
  const installCommand = resolveExternalAgentInstallCommand(spec, options.platform);
  return DetectedExternalAgentSchema.parse({
    id: spec.id,
    display_name: spec.display_name,
    status,
    acp_command: resolvedAcp?.command ?? null,
    acp_args: acpArgs,
    base_command: spec.base_command,
    base_installed: baseInstalled,
    version,
    install_command: installCommand,
    bridge_install_command: spec.bridge_install_command,
    login_command: spec.login_command,
    auto_installable: spec.auto_installable,
    managed_install: managedInstall,
    login_modes: [...spec.login_modes],
    auth_status: authStatus,
    credential_env_options: spec.credential_env_options.map((opt) => ({ ...opt })),
    capabilities: [...spec.capabilities],
    tool_families: [...spec.tool_families],
  });
}

/**
 * Credential-free, no-shell read-only detection of coding CLIs installed on the Ailora host
 * (including Ailora's managed user-writable `<dataDir>/host-agent-tools` prefix).
 * Never reads raw token files or leaks environment secrets.
 */
export async function detectHostExternalAgents(
  options: HostAgentProbeOptions = {},
): Promise<HostExternalAgentsResponse> {
  const platform = options.platform ?? process.platform;
  const env = buildHostAgentPathEnv(options.env ?? process.env, options.dataDir, platform);
  const toolsRoot = options.dataDir ? resolveHostAgentToolsRoot(options.dataDir) : null;
  const timeoutMs = Math.max(200, Math.min(10_000, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const sanitizedEnv = buildWorkerChildEnv(env);
  const probeCommand = options.probeCommand ?? defaultProbeCommand;
  const items = await Promise.all(
    KNOWN_EXTERNAL_AGENT_CLIS.map((spec) =>
      detectHostCli(spec, {
        env,
        toolsRoot,
        sanitizedEnv,
        platform,
        timeoutMs,
        hasVaultCredential: options.hasVaultCredential,
        probeCommand,
      }),
    ),
  );
  return HostExternalAgentsResponseSchema.parse({
    detected_at: new Date().toISOString(),
    items,
  });
}

export type CachedHostAgentDetector = ((options?: {
  readonly forceRefresh?: boolean | undefined;
}) => Promise<HostExternalAgentsResponse>) & {
  invalidate(): void;
};

export function createCachedHostAgentDetector(
  probe: () => Promise<HostExternalAgentsResponse> = () => detectHostExternalAgents(),
): CachedHostAgentDetector {
  let cached: { readonly data: HostExternalAgentsResponse; readonly expiresAtMs: number } | null =
    null;
  let inFlight: Promise<HostExternalAgentsResponse> | null = null;
  const detect = (async (options = {}) => {
    const now = Date.now();
    if (!options.forceRefresh && cached && now < cached.expiresAtMs) {
      return cached.data;
    }
    if (inFlight) return inFlight;
    inFlight = probe()
      .then((data) => {
        cached = { data, expiresAtMs: Date.now() + CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }) as CachedHostAgentDetector;
  detect.invalidate = () => {
    cached = null;
  };
  return detect;
}
