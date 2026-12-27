import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  AiloraError,
  AgentProfileCardSchema,
  HostAgentCredentialEnvVarSchema,
  RUNNER_HEARTBEAT_INTERVAL_MS,
  type AgentProfileCard,
  type HostAgentCredentialEnvVar,
} from '@ailora/protocol';
import { resolveWorkspaceRequest, validateAllowedWorkspaces } from './workspace-guard.js';

const ProfileIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9._:-]+$/, 'profile id contains unsupported characters');

export const ALLOWED_AGENT_PASSTHROUGH_ENV_VARS: ReadonlySet<HostAgentCredentialEnvVar> = new Set([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
]);

export const RunnerAgentProfileConfigSchema = z
  .object({
    id: ProfileIdSchema,
    display_name: z.string().min(1).max(160),
    /** Locally installed executable; spawned directly without a shell. */
    command: z.string().min(1).max(500),
    args: z.array(z.string().max(500)).max(32).default([]),
    workspace: z.string().min(1).max(1000).optional(),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
    tool_families: z.array(z.string().min(1).max(64)).max(32).default([]),
    /**
     * Closed allowlist of provider-auth env var NAMES forwarded from parent process memory
     * strictly to this profile's ACP child (values are never stored in config.json).
     */
    passthrough_env_vars: z.array(HostAgentCredentialEnvVarSchema).max(4).optional(),
    healthy: z.boolean().default(true),
  })
  .strict();
export type RunnerAgentProfileConfig = z.infer<typeof RunnerAgentProfileConfigSchema>;

export const RunnerConfigFileSchema = z
  .object({
    server_url: z.string().min(8).max(2048),
    pairing_code: z.string().min(32).max(256).optional(),
    display_name: z.string().min(1).max(200).default('Ailora Runner'),
    allow_insecure_loopback: z.boolean().default(false),
    allowed_workspaces: z.array(z.string().min(1).max(1000)).min(1).max(32),
    agent_profiles: z.array(RunnerAgentProfileConfigSchema).min(1).max(32),
    state_path: z.string().min(1).max(1024).optional(),
    heartbeat_ms: z.number().int().min(1000).max(60_000).default(RUNNER_HEARTBEAT_INTERVAL_MS),
    reconnect_min_ms: z.number().int().min(50).max(30_000).default(500),
    reconnect_max_ms: z.number().int().min(100).max(120_000).default(10_000),
    permission_timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(3_600_000)
      .default(10 * 60 * 1000),
    max_workspace_files: z.number().int().min(1).max(2000).default(500),
    max_artifact_bytes: z
      .number()
      .int()
      .min(1024)
      .max(2 * 1024 * 1024)
      .default(2 * 1024 * 1024),
  })
  .strict();

export type RunnerConfigFile = z.infer<typeof RunnerConfigFileSchema>;

export interface ResolvedRunnerConfig {
  readonly serverUrl: string;
  readonly wsUrl: string;
  readonly pairingCode: string | undefined;
  readonly displayName: string;
  readonly allowInsecureLoopback: boolean;
  readonly allowedWorkspaces: readonly string[];
  readonly profiles: readonly (RunnerAgentProfileConfig & {
    readonly canonicalWorkspace: string;
  })[];
  readonly statePath: string;
  readonly heartbeatMs: number;
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  readonly permissionTimeoutMs: number;
  readonly maxWorkspaceFiles: number;
  readonly maxArtifactBytes: number;
}

const RunnerStateSchema = z
  .object({
    device_id: z.string().min(1).max(120),
    device_token: z.string().min(32).max(256),
    server_url: z.string().min(8).max(2048),
    paired_at: z.string().min(1).max(64),
  })
  .strict();
export type RunnerState = z.infer<typeof RunnerStateSchema>;

function validateServerUrl(
  rawUrl: string,
  allowInsecureLoopback: boolean,
): { readonly serverUrl: string; readonly wsUrl: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Runner server_url must be a valid URL');
  }
  if (url.username || url.password) {
    throw new AiloraError('ERR_VALIDATION', 'Runner server_url must not embed credentials');
  }
  if (url.protocol === 'wss:') {
    // ok
  } else if (url.protocol === 'ws:') {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    if (!allowInsecureLoopback || !loopback) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Runner connection must use wss:// (ws:// requires allow_insecure_loopback=true for loopback dev/test)',
      );
    }
  } else {
    throw new AiloraError('ERR_VALIDATION', 'Runner server_url scheme must be wss://');
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  const wsPath = basePath.endsWith('/ws/runner') ? basePath : `${basePath}/ws/runner`;
  const wsUrl = new URL(url.toString());
  wsUrl.pathname = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  wsUrl.search = '';
  wsUrl.hash = '';
  return {
    serverUrl: url.origin + (basePath.endsWith('/ws/runner') ? basePath : ''),
    wsUrl: wsUrl.toString(),
  };
}

export function runnerProfilesToCards(
  profiles: readonly (RunnerAgentProfileConfig & { readonly canonicalWorkspace: string })[],
  allowedWorkspaces: readonly string[],
): AgentProfileCard[] {
  return profiles.map((profile) =>
    AgentProfileCardSchema.parse({
      id: profile.id,
      display_name: profile.display_name,
      runtime_kind: 'acp',
      capabilities: profile.capabilities,
      tool_families: profile.tool_families,
      workspace_requirements: ['local-allowlisted-workspace'],
      online: profile.healthy,
      local_only: true,
      allowed_workspaces: [...allowedWorkspaces],
      default_workspace: profile.canonicalWorkspace,
      health: profile.healthy ? 'online' : 'degraded',
      version: '0.1.0',
    }),
  );
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathWithinAnyWorkspace(
  candidate: string,
  allowedWorkspaces: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  return allowedWorkspaces.some((workspace) => {
    const normWs = normalizePathForCompare(workspace, platform);
    if (normCandidate === normWs || normCandidate.startsWith(`${normWs}${sep}`)) return true;
    try {
      const realWs = normalizePathForCompare(realpathSync(workspace), platform);
      return normCandidate === realWs || normCandidate.startsWith(`${realWs}${sep}`);
    } catch {
      return false;
    }
  });
}

/**
 * Canonicalizes a private runner file path by resolving symlinks on its nearest existing
 * ancestor (plus the file itself when present) so alias paths like `/var/...` and
 * `/private/var/...` resolve to the same canonical target before collision checks.
 */
export function canonicalizePrivateFilePath(filePath: string): string {
  const resolvedPath = resolve(filePath);
  let probe = dirname(resolvedPath);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!existsSync(probe)) return resolvedPath;
  const realProbe = realpathSync(probe);
  return resolve(realProbe, relative(probe, resolvedPath));
}

export function areSamePrivateFilePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const canonA = canonicalizePrivateFilePath(a);
  const canonB = canonicalizePrivateFilePath(b);
  return platform === 'win32' ? canonA.toLowerCase() === canonB.toLowerCase() : canonA === canonB;
}

/**
 * Ensures private runner files (`config_path` and `state_path`) stay strictly outside every
 * agent-writable `allowed_workspaces` root (both lexically and after symlink resolution) and
 * are never symlinks or non-regular files.
 */
export function assertPrivateRunnerFilePath(
  filePath: string,
  allowedWorkspaces: readonly string[],
  label: 'state_path' | 'config_path',
  platform: NodeJS.Platform = process.platform,
): string {
  const resolvedPath = resolve(filePath);
  if (isPathWithinAnyWorkspace(resolvedPath, allowedWorkspaces, platform)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Runner ${label} must not be inside an allowed workspace`,
    );
  }
  try {
    const realTarget = canonicalizePrivateFilePath(resolvedPath);
    if (isPathWithinAnyWorkspace(realTarget, allowedWorkspaces, platform)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Runner ${label} resolves inside an allowed workspace`,
      );
    }
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    throw new AiloraError('ERR_VALIDATION', `Runner ${label} cannot be resolved safely`);
  }
  // lstat directly so dangling symlinks at filePath are refused instead of skipped.
  try {
    const stat = lstatSync(resolvedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new AiloraError('ERR_VALIDATION', `Runner ${label} must be a regular file`);
    }
    const realFile = realpathSync(resolvedPath);
    if (isPathWithinAnyWorkspace(realFile, allowedWorkspaces, platform)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Runner ${label} resolves inside an allowed workspace`,
      );
    }
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AiloraError('ERR_VALIDATION', `Runner ${label} cannot be inspected safely`);
    }
  }
  return resolvedPath;
}

export function resolveRunnerConfig(
  raw: RunnerConfigFile,
  options: { readonly homeDir?: string | undefined; readonly cwd?: string | undefined } = {},
): ResolvedRunnerConfig {
  const parsed = RunnerConfigFileSchema.parse(raw);
  const connection = validateServerUrl(parsed.server_url, parsed.allow_insecure_loopback);
  const allowedWorkspaces = validateAllowedWorkspaces(parsed.allowed_workspaces, {
    homeDir: options.homeDir,
  });
  const seenProfileIds = new Set<string>();
  const profiles = parsed.agent_profiles.map((profile) => {
    if (seenProfileIds.has(profile.id)) {
      throw new AiloraError('ERR_VALIDATION', `Duplicate runner profile id "${profile.id}"`);
    }
    seenProfileIds.add(profile.id);
    const requestedWorkspace = profile.workspace;
    if (requestedWorkspace !== undefined && !isAbsolute(requestedWorkspace)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Profile "${profile.id}" workspace must be an absolute path`,
      );
    }
    const canonicalWorkspace = resolveWorkspaceRequest(allowedWorkspaces, requestedWorkspace, {
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    });
    if (!allowedWorkspaces.includes(canonicalWorkspace)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Profile "${profile.id}" workspace must be one of the canonical allowed_workspaces roots`,
      );
    }
    return { ...profile, canonicalWorkspace };
  });
  const statePath = assertPrivateRunnerFilePath(
    parsed.state_path !== undefined
      ? parsed.state_path
      : join(options.homeDir ?? homedir(), '.ailora-runner', 'state.json'),
    allowedWorkspaces,
    'state_path',
  );
  if (parsed.reconnect_max_ms < parsed.reconnect_min_ms) {
    throw new AiloraError('ERR_VALIDATION', 'reconnect_max_ms must be >= reconnect_min_ms');
  }
  return {
    serverUrl: connection.serverUrl,
    wsUrl: connection.wsUrl,
    pairingCode: parsed.pairing_code,
    displayName: parsed.display_name,
    allowInsecureLoopback: parsed.allow_insecure_loopback,
    allowedWorkspaces,
    profiles,
    statePath,
    heartbeatMs: parsed.heartbeat_ms,
    reconnectMinMs: parsed.reconnect_min_ms,
    reconnectMaxMs: parsed.reconnect_max_ms,
    permissionTimeoutMs: parsed.permission_timeout_ms,
    maxWorkspaceFiles: parsed.max_workspace_files,
    maxArtifactBytes: parsed.max_artifact_bytes,
  };
}

export function loadRunnerConfigFile(
  configPath: string,
  options: { readonly homeDir?: string | undefined } = {},
): ResolvedRunnerConfig {
  if (!existsSync(configPath)) {
    throw new AiloraError('ERR_VALIDATION', `Runner config not found: ${configPath}`);
  }
  try {
    const stat = lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new AiloraError('ERR_VALIDATION', 'Runner config_path must be a regular file');
    }
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    throw new AiloraError('ERR_VALIDATION', 'Runner config_path cannot be inspected safely');
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Runner config is not valid JSON');
  }
  const parsed = RunnerConfigFileSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Runner config failed validation', {
      details: { issues: parsed.error.issues },
    });
  }
  const resolved = resolveRunnerConfig(parsed.data, options);
  assertPrivateRunnerFilePath(configPath, resolved.allowedWorkspaces, 'config_path');
  return resolved;
}

export function loadRunnerState(statePath: string): RunnerState | null {
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
    const state = RunnerStateSchema.safeParse(parsed);
    return state.success ? state.data : null;
  } catch {
    return null;
  }
}

/** Persists only device token + non-secret metadata, with owner-only permissions. */
export function saveRunnerState(statePath: string, state: RunnerState): void {
  const dir = dirname(statePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Non-POSIX platforms may not support POSIX modes; best effort.
  }
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(RunnerStateSchema.parse(state), null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort
  }
  renameSync(tmp, statePath);
}

const CHILD_ENV_ALLOWLIST = new Set([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'OS',
]);

const CHILD_ENV_FORBIDDEN =
  /(?:AILORA|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|API[_-]?KEY|PROXY)/i;

/**
 * Builds a sanitized child environment for locally installed CLI agents. Local login files
 * under HOME stay available to the CLI itself, but all runner/server tokens, API keys,
 * proxy credentials and unrelated environment variables are stripped.
 */
export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue;
    if (!CHILD_ENV_ALLOWLIST.has(key)) continue;
    if (CHILD_ENV_FORBIDDEN.test(key)) continue;
    env[key] = value;
  }
  env['CI'] = '1';
  env['NO_COLOR'] = '1';
  if (!env['TERM']) env['TERM'] = 'dumb';
  return env;
}

export function managedAgentEnvVarKey(
  profileId: string,
  envVar: HostAgentCredentialEnvVar,
): string {
  const safeId = profileId.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
  return `AILORA_AGENT_ENV__${safeId}__${envVar}`;
}

/**
 * Merges strictly allowlisted provider-auth env vars from parent process memory into a single
 * ACP profile's sanitized child env. In managed same-host mode (`AILORA_MANAGED_RUNNER=1`),
 * reads ONLY profile-scoped keys (`AILORA_AGENT_ENV__<PROFILE>__<VAR>`) so neither host server
 * credentials nor sibling agent keys can ever cross-contaminate.
 */
export function buildProfileChildEnv(
  baseSanitizedEnv: Readonly<Record<string, string>>,
  parentEnv: NodeJS.ProcessEnv,
  passthroughVars: readonly HostAgentCredentialEnvVar[] | undefined,
  profileId?: string | undefined,
): Record<string, string> {
  const env: Record<string, string> = { ...baseSanitizedEnv };
  if (!passthroughVars || passthroughVars.length === 0) return env;
  const managedMode = parentEnv['AILORA_MANAGED_RUNNER'] === '1';
  for (const name of passthroughVars) {
    if (!ALLOWED_AGENT_PASSTHROUGH_ENV_VARS.has(name)) continue;
    let val: string | undefined;
    if (profileId) {
      const scoped = parentEnv[managedAgentEnvVarKey(profileId, name)];
      if (typeof scoped === 'string' && scoped.trim().length > 0) {
        val = scoped;
      }
    }
    if (!val && !managedMode) {
      const flat = parentEnv[name];
      if (typeof flat === 'string' && flat.trim().length > 0) {
        val = flat;
      }
    }
    if (val) {
      env[name] = val;
    }
  }
  return env;
}

export function redactRunnerConfigForLog(config: ResolvedRunnerConfig): Record<string, unknown> {
  return {
    server_url: config.serverUrl,
    display_name: config.displayName,
    allowed_workspace_count: config.allowedWorkspaces.length,
    profile_ids: config.profiles.map((profile) => profile.id),
    state_path: config.statePath,
  };
}
