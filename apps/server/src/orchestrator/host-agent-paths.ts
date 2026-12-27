import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  KNOWN_EXTERNAL_AGENT_CLIS,
  type HostAgentCredentialEnvVar,
  type KnownExternalAgentCliSpec,
} from '@ailora/protocol';

/**
 * Injected Vault credential bridge so `server-orchestrator` stays decoupled from `server-vault`
 * per `scripts/boundary-matrix.mjs` while keeping raw secrets exclusively inside `vault/vault.enc`.
 */
export interface HostAgentVaultCredentialsPort {
  isUnlocked(): boolean;
  hasSecret(handle: string): boolean;
  getSecret(handle: string): string | null;
  setSecret(handle: string, value: string): void;
  deleteSecret(handle: string): boolean;
}

export function resolveHostAgentToolsRoot(dataDir: string): string {
  return join(resolve(dataDir), 'host-agent-tools');
}

export function resolveHostAgentToolsBinDirs(dataDir: string): readonly string[] {
  const root = resolveHostAgentToolsRoot(dataDir);
  return [join(root, 'node_modules', '.bin'), join(root, 'bin')];
}

export function resolveLocalRunnerDir(dataDir: string): string {
  return join(resolve(dataDir), 'local-runner');
}

export function resolveDefaultExternalWorkspace(dataDir: string): string {
  return join(resolve(dataDir), 'external-workspaces', 'default');
}

export function hostAgentVaultHandle(agentId: string, envVar: HostAgentCredentialEnvVar): string {
  const safeAgent = agentId.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
  return `cred://ext_agent_${safeAgent}_${envVar.toLowerCase()}`;
}

export function managedAgentEnvVarKey(agentId: string, envVar: HostAgentCredentialEnvVar): string {
  const safeAgent = agentId.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
  return `AILORA_AGENT_ENV__${safeAgent}__${envVar}`;
}

export function findKnownExternalAgentSpec(agentId: string): KnownExternalAgentCliSpec | undefined {
  const key = agentId.trim().toLowerCase();
  return KNOWN_EXTERNAL_AGENT_CLIS.find((spec) => spec.id.toLowerCase() === key);
}

export function hasAnyHostAgentVaultCredential(
  agentId: string,
  vaultPort: HostAgentVaultCredentialsPort | undefined,
): boolean {
  if (!vaultPort || !vaultPort.isUnlocked()) return false;
  const spec = findKnownExternalAgentSpec(agentId);
  if (!spec || spec.credential_env_options.length === 0) return false;
  return spec.credential_env_options.some((opt) =>
    vaultPort.hasSecret(hostAgentVaultHandle(spec.id, opt.env_var)),
  );
}

/**
 * Prepends existing managed tool bin directories (`<dataDir>/host-agent-tools/node_modules/.bin`,
 * `<dataDir>/host-agent-tools/bin`) to `PATH` without mutating the caller's env object.
 */
export function buildHostAgentPathEnv(
  baseEnv: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!dataDir) return { ...baseEnv };
  const binDirs = resolveHostAgentToolsBinDirs(dataDir).filter((dir) => existsSync(dir));
  if (binDirs.length === 0) return { ...baseEnv };
  const pathSep = platform === 'win32' ? ';' : ':';
  const currentPath = baseEnv['PATH'] ?? baseEnv['Path'] ?? '';
  const existingParts = currentPath
    .split(pathSep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const existingNorm = new Set(
    existingParts.map((entry) => (platform === 'win32' ? entry.toLowerCase() : entry)),
  );
  const toPrepend = binDirs.filter(
    (dir) => !existingNorm.has(platform === 'win32' ? dir.toLowerCase() : dir),
  );
  if (toPrepend.length === 0) return { ...baseEnv };
  const nextPath = [...toPrepend, ...existingParts].join(pathSep);
  const out: NodeJS.ProcessEnv = { ...baseEnv, PATH: nextPath };
  if (platform === 'win32' && 'Path' in out) {
    out['Path'] = nextPath;
  }
  return out;
}

export function isPathInsideDir(
  candidate: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate =
    platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate);
  const normParent = platform === 'win32' ? resolve(parentDir).toLowerCase() : resolve(parentDir);
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}${sep}`);
}

/**
 * Terminates a managed child process and its descendants cleanly across Windows and POSIX.
 */
export function terminateChildProcessTree(
  child: ChildProcess | null | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const pid = child.pid;
  return new Promise<void>((resolveDone) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      resolveDone();
    };
    child.once('exit', finish);
    const fallbackTimer = setTimeout(() => {
      try {
        if (pid && platform !== 'win32') {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // already exited
      }
      finish();
    }, 2500);
    fallbackTimer.unref?.();

    if (pid && platform === 'win32') {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { shell: false, windowsHide: true, timeout: 2000 },
        () => {
          try {
            if (child.exitCode === null) child.kill();
          } catch {
            // ignore
          }
        },
      );
      return;
    }
    try {
      if (pid) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      finish();
    }
  });
}
