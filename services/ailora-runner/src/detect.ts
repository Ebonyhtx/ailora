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
  AiloraError,
  DetectedExternalAgentSchema,
  KNOWN_EXTERNAL_AGENT_CLIS,
  resolveExternalAgentInstallCommand,
  type DetectedExternalAgent,
  type KnownExternalAgentCliSpec,
} from '@ailora/protocol';
import { buildSanitizedChildEnv, type RunnerAgentProfileConfig } from './config.js';

export interface ResolvedExecutable {
  readonly command: string;
  readonly absPath: string;
  /** Safe direct launch tuple (never requires `shell: true`, even for Windows npm `.cmd` shims). */
  readonly execCommand: string;
  readonly execPrefixArgs: readonly string[];
}

export interface DetectExternalAgentsOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly timeoutMs?: number | undefined;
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

export interface DetectedLocalAgentResult {
  readonly agent: DetectedExternalAgent;
  readonly resolvedAcp: ResolvedExecutable | null;
}

const DEFAULT_PROBE_TIMEOUT_MS = 2500;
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

/**
 * Extracts a safe relative `.js`/`.mjs`/`.cjs` entrypoint from a Windows npm `.cmd` shim
 * without ever invoking `cmd.exe` or `shell: true`. Refuses traversal and symlink/junction
 * escapes outside the shim's canonical directory.
 */
export function extractSafeNodeScriptFromCmdShim(
  cmdAbsPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const shimLstat = lstatSync(cmdAbsPath);
    if (shimLstat.isSymbolicLink() || !shimLstat.isFile() || shimLstat.size > MAX_SHIM_BYTES) {
      return null;
    }
    const raw = readFileSync(cmdAbsPath, 'utf8');
    // Match official Node npm.cmd (`NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js`),
    // standard npm `.bin` shims (`"%dp0%\..\pkg\cli.js"`), or `%~dp0\...` node scripts.
    const npmCliMatch = /NPM_CLI_JS=%~?dp0%?[\\/]+([^"\r\n]+?\.(?:c|m)?js)/i.exec(raw);
    const dp0Match = /"%(?:~dp0|dp0%)[\\/]+([^"\r\n]+?\.(?:c|m)?js)"/i.exec(raw);
    const relTarget = npmCliMatch?.[1] ?? dp0Match?.[1];
    if (!relTarget) return null;
    const realShimDir = realpathSync(dirname(cmdAbsPath));
    // Allow sibling package resolution under enclosing `node_modules` when the shim resides
    // in `.../node_modules/.bin`, while strictly refusing escapes outside that boundary.
    const shimDirBase = basename(realShimDir).toLowerCase();
    const parentDir = dirname(realShimDir);
    const allowedRoot =
      shimDirBase === '.bin' && basename(parentDir).toLowerCase() === 'node_modules'
        ? realpathSync(parentDir)
        : realShimDir;
    const relNormalized = relTarget.replace(/\\/g, sep);
    const candidate = resolve(realShimDir, relNormalized);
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

export function resolveExecutableOnPath(
  command: string,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  } = {},
): ResolvedExecutable | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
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
            return {
              command,
              absPath,
              execCommand: process.execPath,
              execPrefixArgs: [jsEntry],
            };
          }
          // Unlaunchable or rejected .cmd/.bat shim: never fall back to cmd.exe; keep scanning PATH.
          continue;
        }
        // Only Win32 PE executables (.exe/.com) are directly launchable with shell: false.
        if (lowerExt !== '.exe' && lowerExt !== '.com') continue;
        return {
          command,
          absPath,
          execCommand: absPath,
          execPrefixArgs: [],
        };
      }
    } else {
      const absPath = join(dir, command);
      if (!isRegularExecutable(absPath, platform)) continue;
      return {
        command,
        absPath,
        execCommand: absPath,
        execPrefixArgs: [],
      };
    }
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

function stripAnsiAndControlChars(input: string): string {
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

export function parseVersionLine(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`;
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cleaned = stripAnsiAndControlChars(line).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

async function detectOneCli(
  spec: KnownExternalAgentCliSpec,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly sanitizedEnv: Readonly<Record<string, string>>;
    readonly platform: NodeJS.Platform;
    readonly timeoutMs: number;
    readonly probeCommand: NonNullable<DetectExternalAgentsOptions['probeCommand']>;
  },
): Promise<DetectedLocalAgentResult> {
  let resolvedAcp: ResolvedExecutable | null = null;
  for (const candidate of spec.acp_commands) {
    const found = resolveExecutableOnPath(candidate, {
      env: options.env,
      platform: options.platform,
    });
    if (found) {
      resolvedAcp = found;
      break;
    }
  }
  const resolvedBase =
    resolvedAcp && resolvedAcp.command === spec.base_command
      ? resolvedAcp
      : resolveExecutableOnPath(spec.base_command, {
          env: options.env,
          platform: options.platform,
        });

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

  const agent = DetectedExternalAgentSchema.parse({
    id: spec.id,
    display_name: spec.display_name,
    status,
    acp_command: resolvedAcp?.command ?? null,
    acp_args: acpArgs,
    base_command: spec.base_command,
    base_installed: baseInstalled,
    version,
    install_command: resolveExternalAgentInstallCommand(spec, options.platform),
    bridge_install_command: spec.bridge_install_command,
    login_command: spec.login_command,
    auto_installable: spec.auto_installable,
    managed_install: false,
    login_modes: [...spec.login_modes],
    auth_status: 'unknown',
    credential_env_options: spec.credential_env_options.map((o) => ({ ...o })),
    capabilities: [...spec.capabilities],
    tool_families: [...spec.tool_families],
  });
  return { agent, resolvedAcp };
}

/**
 * Credential-free, no-shell discovery of installed ACP-capable external CLIs on `PATH`.
 * Never reads home auth directories, token stores, or secret environment variables.
 */
export async function detectInstalledExternalAgents(
  options: DetectExternalAgentsOptions = {},
): Promise<DetectedLocalAgentResult[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = Math.max(200, Math.min(10_000, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const sanitizedEnv = buildSanitizedChildEnv(env);
  const probeCommand = options.probeCommand ?? defaultProbeCommand;
  return Promise.all(
    KNOWN_EXTERNAL_AGENT_CLIS.map((spec) =>
      detectOneCli(spec, { env, sanitizedEnv, platform, timeoutMs, probeCommand }),
    ),
  );
}

/**
 * Converts ready detected CLIs into strict `RunnerAgentProfileConfig` entries.
 * On Windows, npm `.cmd` shims resolve safely to `[process.execPath, script.js, ...args]`
 * so the managed Job Object launcher never requires `shell: true`.
 */
export function detectedAgentsToRunnerProfiles(
  detected: readonly DetectedLocalAgentResult[],
  options: {
    readonly defaultWorkspace?: string | undefined;
    readonly filterAgentIds?: readonly string[] | undefined;
  } = {},
): RunnerAgentProfileConfig[] {
  const filterSet =
    options.filterAgentIds && options.filterAgentIds.length > 0
      ? new Set(options.filterAgentIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
      : null;
  const profiles: RunnerAgentProfileConfig[] = [];
  for (const item of detected) {
    if (item.agent.status !== 'ready' || !item.resolvedAcp?.execCommand) continue;
    if (filterSet && !filterSet.has(item.agent.id.toLowerCase())) continue;
    const launchCommand = item.resolvedAcp.execCommand;
    const launchArgs = [...item.resolvedAcp.execPrefixArgs, ...item.agent.acp_args];
    profiles.push({
      id: item.agent.id,
      display_name: item.agent.display_name,
      command: launchCommand,
      args: launchArgs,
      ...(options.defaultWorkspace ? { workspace: options.defaultWorkspace } : {}),
      capabilities: [...item.agent.capabilities],
      tool_families: [...item.agent.tool_families],
      passthrough_env_vars: [],
      healthy: true,
    });
  }
  return profiles;
}

/**
 * Normalizes user-provided server URLs (`https://...` -> `wss://...`, loopback `http://...` -> `ws://...`)
 * while preserving strict scheme validation inside `resolveRunnerConfig`.
 */
export function normalizeRunnerServerUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Server URL must be a valid https:// or wss:// URL');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError('ERR_VALIDATION', 'Server URL must not embed credentials');
  }
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new AiloraError('ERR_VALIDATION', 'Server URL scheme must be https:// or wss://');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}
