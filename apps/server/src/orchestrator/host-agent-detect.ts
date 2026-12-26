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
import { dirname, extname, join, resolve, sep } from 'node:path';
import {
  DetectedExternalAgentSchema,
  HostExternalAgentsResponseSchema,
  KNOWN_EXTERNAL_AGENT_CLIS,
  type DetectedExternalAgent,
  type HostExternalAgentsResponse,
  type KnownExternalAgentCliSpec,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';

export interface HostAgentProbeOptions {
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

interface ResolvedHostExecutable {
  readonly command: string;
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
    const match = /"%dp0%\\([^"\r\n]+?\.(?:c|m)?js)"/i.exec(raw);
    if (!match?.[1]) return null;
    const realShimDir = realpathSync(dirname(cmdAbsPath));
    const candidate = resolve(realShimDir, match[1].replace(/\\/g, sep));
    if (!existsSync(candidate)) return null;
    const realCandidate = realpathSync(candidate);
    if (!statSync(realCandidate).isFile()) return null;
    const normDir = platform === 'win32' ? realShimDir.toLowerCase() : realShimDir;
    const normCandidate = platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
    if (!normCandidate.startsWith(`${normDir}${sep}`)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

const WIN32_LAUNCHABLE_EXTS = new Set(['.exe', '.com', '.cmd', '.bat']);

function resolveHostExecutableOnPath(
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
            return { command, execCommand: process.execPath, execPrefixArgs: [jsEntry] };
          }
          // Skip unlaunchable or rejected .cmd/.bat shims rather than falsely marking ready.
          continue;
        }
        // Only Win32 PE executables (.exe/.com) are directly launchable with shell: false.
        if (lowerExt !== '.exe' && lowerExt !== '.com') continue;
        return { command, execCommand: absPath, execPrefixArgs: [] };
      }
    } else {
      const absPath = join(dir, command);
      if (!isRegularExecutable(absPath, platform)) continue;
      return { command, execCommand: absPath, execPrefixArgs: [] };
    }
  }
  return null;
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

async function detectHostCli(
  spec: KnownExternalAgentCliSpec,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly sanitizedEnv: Readonly<Record<string, string>>;
    readonly platform: NodeJS.Platform;
    readonly timeoutMs: number;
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
  return DetectedExternalAgentSchema.parse({
    id: spec.id,
    display_name: spec.display_name,
    status,
    acp_command: resolvedAcp?.command ?? null,
    acp_args: acpArgs,
    base_command: spec.base_command,
    base_installed: baseInstalled,
    version,
    install_command: spec.install_command,
    bridge_install_command: spec.bridge_install_command,
    login_command: spec.login_command,
    capabilities: [...spec.capabilities],
    tool_families: [...spec.tool_families],
  });
}

/**
 * Credential-free, no-shell read-only detection of coding CLIs installed on the Ailora host.
 * Never reads auth/token files or leaks environment secrets.
 */
export async function detectHostExternalAgents(
  options: HostAgentProbeOptions = {},
): Promise<HostExternalAgentsResponse> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = Math.max(200, Math.min(10_000, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const sanitizedEnv = buildWorkerChildEnv(env);
  const probeCommand = options.probeCommand ?? defaultProbeCommand;
  const items = await Promise.all(
    KNOWN_EXTERNAL_AGENT_CLIS.map((spec) =>
      detectHostCli(spec, { env, sanitizedEnv, platform, timeoutMs, probeCommand }),
    ),
  );
  return HostExternalAgentsResponseSchema.parse({
    detected_at: new Date().toISOString(),
    items,
  });
}

export function createCachedHostAgentDetector(
  probe: () => Promise<HostExternalAgentsResponse> = () => detectHostExternalAgents(),
): (options?: {
  readonly forceRefresh?: boolean | undefined;
}) => Promise<HostExternalAgentsResponse> {
  let cached: { readonly data: HostExternalAgentsResponse; readonly expiresAtMs: number } | null =
    null;
  let inFlight: Promise<HostExternalAgentsResponse> | null = null;
  return async (options = {}) => {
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
  };
}
