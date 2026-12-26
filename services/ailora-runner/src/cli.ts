#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiloraError } from '@ailora/protocol';
import {
  areSamePrivateFilePath,
  assertPrivateRunnerFilePath,
  loadRunnerConfigFile,
  redactRunnerConfigForLog,
  resolveRunnerConfig,
  type ResolvedRunnerConfig,
  type RunnerConfigFile,
  type RunnerState,
} from './config.js';
import { pairRunner, RunnerConnectionClient } from './connection.js';
import {
  detectInstalledExternalAgents,
  detectedAgentsToRunnerProfiles,
  normalizeRunnerServerUrl,
  type DetectExternalAgentsOptions,
  type DetectedLocalAgentResult,
} from './detect.js';
import { validateAllowedWorkspaces } from './workspace-guard.js';

export type ParsedRunnerCliCommand =
  | { readonly command: 'help' }
  | { readonly command: 'detect'; readonly json: boolean }
  | {
      readonly command: 'pair';
      readonly serverUrl: string;
      readonly pairingCode: string;
      readonly workspaces: readonly string[];
      readonly displayName: string | undefined;
      readonly configPath: string | undefined;
      readonly statePath: string | undefined;
      readonly agents: readonly string[];
      readonly allowInsecureLoopback: boolean;
      readonly noStart: boolean;
    }
  | {
      readonly command: 'start';
      readonly configPath: string | null;
    };

export function defaultRunnerConfigPath(homeDir: string = homedir()): string {
  return join(homeDir, '.ailora-runner', 'config.json');
}

export function parseRunnerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedRunnerCliCommand {
  const args = [...argv];
  if (args.includes('--help') || args.includes('-h')) {
    return { command: 'help' };
  }
  const sub = args[0];
  if (sub === 'detect') {
    return { command: 'detect', json: args.includes('--json') };
  }
  if (sub === 'pair') {
    let serverUrl = '';
    let pairingCode = '';
    const workspaces: string[] = [];
    let displayName: string | undefined;
    let configPath: string | undefined = env['AILORA_RUNNER_CONFIG']?.trim() || undefined;
    let statePath: string | undefined;
    const agents: string[] = [];
    let allowInsecureLoopback = false;
    let noStart = false;

    const readValue = (index: number, flag: string): { value: string; nextIndex: number } => {
      const current = args[index] ?? '';
      const eqPos = current.indexOf('=');
      if (eqPos !== -1) {
        const value = current.slice(eqPos + 1).trim();
        if (!value) {
          throw new AiloraError('ERR_VALIDATION', `Missing value for ${flag}`);
        }
        return { value, nextIndex: index };
      }
      const next = args[index + 1];
      if (!next || next.startsWith('--') || !next.trim()) {
        throw new AiloraError('ERR_VALIDATION', `Missing value for ${flag}`);
      }
      return { value: next.trim(), nextIndex: index + 1 };
    };

    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i] ?? '';
      if (arg === '--server' || arg.startsWith('--server=')) {
        const res = readValue(i, '--server');
        serverUrl = res.value;
        i = res.nextIndex;
      } else if (arg === '--code' || arg.startsWith('--code=')) {
        const res = readValue(i, '--code');
        pairingCode = res.value;
        i = res.nextIndex;
      } else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
        const res = readValue(i, '--workspace');
        workspaces.push(res.value);
        i = res.nextIndex;
      } else if (arg === '--name' || arg.startsWith('--name=')) {
        const res = readValue(i, '--name');
        displayName = res.value;
        i = res.nextIndex;
      } else if (arg === '--config' || arg.startsWith('--config=')) {
        const res = readValue(i, '--config');
        configPath = res.value;
        i = res.nextIndex;
      } else if (arg === '--state' || arg.startsWith('--state=')) {
        const res = readValue(i, '--state');
        statePath = res.value;
        i = res.nextIndex;
      } else if (arg === '--agent' || arg.startsWith('--agent=')) {
        const res = readValue(i, '--agent');
        for (const item of res.value.split(',')) {
          const trimmed = item.trim();
          if (trimmed) agents.push(trimmed);
        }
        i = res.nextIndex;
      } else if (arg === '--allow-insecure-loopback') {
        allowInsecureLoopback = true;
      } else if (arg === '--no-start') {
        noStart = true;
      } else {
        throw new AiloraError('ERR_VALIDATION', `Unknown option "${arg}" for ailora-runner pair`);
      }
    }
    if (!serverUrl.trim()) {
      throw new AiloraError('ERR_VALIDATION', 'Missing required --server <https://...|wss://...>');
    }
    if (!pairingCode.trim()) {
      throw new AiloraError('ERR_VALIDATION', 'Missing required --code <pairing-code>');
    }
    if (workspaces.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'At least one --workspace <dir> is required');
    }
    return {
      command: 'pair',
      serverUrl: serverUrl.trim(),
      pairingCode: pairingCode.trim(),
      workspaces,
      displayName: displayName?.trim() || undefined,
      configPath,
      statePath,
      agents,
      allowInsecureLoopback,
      noStart,
    };
  }

  let configPath: string | null = env['AILORA_RUNNER_CONFIG']?.trim() || null;
  const startIdx = sub === 'start' ? 1 : 0;
  for (let i = startIdx; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config' && args[i + 1]) {
      configPath = args[++i] ?? null;
    } else if (arg?.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    }
  }
  return { command: 'start', configPath };
}

function writePrivateJsonFile(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Non-POSIX platforms may ignore chmod.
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

export interface RunPairCommandOptions {
  readonly serverUrl: string;
  readonly pairingCode: string;
  readonly workspaces: readonly string[];
  readonly displayName?: string | undefined;
  readonly configPath?: string | undefined;
  readonly statePath?: string | undefined;
  readonly agents?: readonly string[] | undefined;
  readonly allowInsecureLoopback?: boolean | undefined;
  readonly homeDir?: string | undefined;
  readonly detectOptions?: DetectExternalAgentsOptions | undefined;
  readonly detectedAgents?: readonly DetectedLocalAgentResult[] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface RunPairCommandResult {
  readonly configPath: string;
  readonly config: ResolvedRunnerConfig;
  readonly state: RunnerState;
  readonly detected: readonly DetectedLocalAgentResult[];
}

/**
 * Zero-JSON one-command pairing:
 * 1. Validates local workspaces against ADR-0071 workspace guards.
 * 2. Auto-detects ready local ACP CLIs on PATH (credential-free).
 * 3. Exchanges the one-time pairing code via `pairRunner` and saves only `state.json` (0600).
 * 4. Writes `config.json` (0600) WITHOUT persisting the consumed one-time `pairing_code`.
 */
export async function runPairCommand(
  options: RunPairCommandOptions,
): Promise<RunPairCommandResult> {
  const homeDir = options.homeDir ?? homedir();
  const normalizedServer = normalizeRunnerServerUrl(options.serverUrl);
  if (
    options.workspaces.length === 0 ||
    options.workspaces.some((ws) => typeof ws !== 'string' || !ws.trim())
  ) {
    throw new AiloraError('ERR_VALIDATION', 'Every --workspace path must be a non-empty directory');
  }
  const canonicalWorkspaces = validateAllowedWorkspaces(
    options.workspaces.map((ws) => resolve(ws.trim())),
    { homeDir },
  );
  const detected =
    options.detectedAgents ?? (await detectInstalledExternalAgents(options.detectOptions));
  const profiles = detectedAgentsToRunnerProfiles(detected, {
    defaultWorkspace: canonicalWorkspaces[0],
    ...(options.agents && options.agents.length > 0 ? { filterAgentIds: options.agents } : {}),
  });
  if (profiles.length === 0) {
    const hints = detected
      .map((item) =>
        item.agent.status === 'needs_bridge' && item.agent.bridge_install_command
          ? `${item.agent.display_name}: ${item.agent.bridge_install_command}`
          : `${item.agent.display_name}: ${item.agent.install_command}`,
      )
      .join('; ');
    throw new AiloraError(
      'ERR_AGENT_NOT_FOUND',
      `No ready ACP coding CLI was found on PATH. Install an ACP-ready CLI or bridge first (${hints}).`,
    );
  }

  const configPath = assertPrivateRunnerFilePath(
    options.configPath ?? defaultRunnerConfigPath(homeDir),
    canonicalWorkspaces,
    'config_path',
  );
  const displayName = options.displayName?.trim() || `${hostname() || 'Workstation'} Runner`;
  const configWithoutCode: RunnerConfigFile = {
    server_url: normalizedServer,
    display_name: displayName.slice(0, 200),
    allow_insecure_loopback: options.allowInsecureLoopback === true,
    allowed_workspaces: [...canonicalWorkspaces],
    agent_profiles: profiles,
    ...(options.statePath ? { state_path: resolve(options.statePath) } : {}),
    heartbeat_ms: 15_000,
    reconnect_min_ms: 500,
    reconnect_max_ms: 10_000,
    permission_timeout_ms: 10 * 60 * 1000,
    max_workspace_files: 500,
    max_artifact_bytes: 2 * 1024 * 1024,
  };
  // Validate state_path & full config strictly BEFORE redeeming the one-time server pairing code.
  const pairingConfig = resolveRunnerConfig(
    { ...configWithoutCode, pairing_code: options.pairingCode },
    { homeDir },
  );
  if (areSamePrivateFilePath(configPath, pairingConfig.statePath)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Runner config_path and state_path must be distinct files',
    );
  }
  const state = await pairRunner({
    config: pairingConfig,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  // Persist config strictly without the consumed one-time pairing code.
  writePrivateJsonFile(configPath, configWithoutCode);
  const persistedConfig = resolveRunnerConfig(configWithoutCode, { homeDir });
  return { configPath, config: persistedConfig, state, detected };
}

function logEvent(event: string, fields?: Readonly<Record<string, unknown>>): void {
  const safe: Record<string, unknown> = { level: 'info', event, ts: new Date().toISOString() };
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (/token|secret|pairing|authorization|password/i.test(key)) continue;
      safe[key] = value;
    }
  }
  process.stderr.write(`${JSON.stringify(safe)}\n`);
}

function printUsage(): void {
  process.stdout.write(
    [
      'Usage:',
      '  ailora-runner detect [--json]',
      '  ailora-runner pair --server <https://...|wss://...> --code <code> --workspace <dir> [--name <label>] [--agent <id>] [--config <path>] [--state <path>] [--allow-insecure-loopback] [--no-start]',
      '  ailora-runner start [--config <config.json>]',
      '  ailora-runner --config <config.json>',
      '',
    ].join('\n'),
  );
}

async function runDaemon(config: ResolvedRunnerConfig): Promise<void> {
  logEvent('runner.config_loaded', redactRunnerConfigForLog(config));
  const client = new RunnerConnectionClient({
    config,
    logger: logEvent,
  });
  await client.start();
  logEvent('runner.started', { device_id: client.getDeviceId() });
  const shutdown = (): void => {
    void client.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  const parsed = parseRunnerCliArgs(process.argv.slice(2));
  if (parsed.command === 'help') {
    printUsage();
    return;
  }
  if (parsed.command === 'detect') {
    const detected = await detectInstalledExternalAgents();
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify({ detected_at: new Date().toISOString(), items: detected.map((d) => d.agent) }, null, 2)}\n`,
      );
      return;
    }
    for (const { agent } of detected) {
      const statusTag =
        agent.status === 'ready'
          ? '[READY]'
          : agent.status === 'needs_bridge'
            ? '[NEEDS BRIDGE]'
            : '[NOT INSTALLED]';
      const detail =
        agent.status === 'ready'
          ? `${agent.acp_command}${agent.version ? ` (${agent.version})` : ''}`
          : agent.status === 'needs_bridge'
            ? `install bridge: ${agent.bridge_install_command ?? agent.install_command}`
            : `install: ${agent.install_command}`;
      process.stdout.write(`${statusTag} ${agent.display_name} (${agent.id}) — ${detail}\n`);
    }
    return;
  }
  if (parsed.command === 'pair') {
    const res = await runPairCommand({
      serverUrl: parsed.serverUrl,
      pairingCode: parsed.pairingCode,
      workspaces: parsed.workspaces,
      displayName: parsed.displayName,
      configPath: parsed.configPath,
      statePath: parsed.statePath,
      agents: parsed.agents,
      allowInsecureLoopback: parsed.allowInsecureLoopback,
    });
    logEvent('runner.paired', {
      device_id: res.state.device_id,
      config_path: res.configPath,
      profile_ids: res.config.profiles.map((p) => p.id),
    });
    if (parsed.noStart) return;
    await runDaemon(res.config);
    return;
  }

  const candidateConfig =
    parsed.configPath ?? (existsSync(defaultRunnerConfigPath()) ? defaultRunnerConfigPath() : null);
  if (!candidateConfig) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'No runner config found. Run `ailora-runner pair --server <url> --code <code> --workspace <dir>` or pass `--config <config.json>`.',
    );
  }
  const config = loadRunnerConfigFile(candidateConfig);
  await runDaemon(config);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isDirectRunnerCliInvocation(
  metaUrl: string,
  argv1: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!argv1) return false;
  const current = safeRealpath(fileURLToPath(metaUrl));
  const invoked = safeRealpath(argv1);
  return platform === 'win32'
    ? current.toLowerCase() === invoked.toLowerCase()
    : current === invoked;
}

if (isDirectRunnerCliInvocation(import.meta.url, process.argv[1])) {
  main().catch((err) => {
    const code = err instanceof AiloraError ? err.code : 'ERR_RUNNER_FATAL';
    const message = err instanceof Error ? err.message : String(err);
    logEvent('runner.fatal', { code, message });
    process.exit(1);
  });
}
