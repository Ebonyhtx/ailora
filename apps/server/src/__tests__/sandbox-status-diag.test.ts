import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SandboxRuntimeStatusSchema,
  type BrokerExecInput,
  type BrokerHealthResponse,
} from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { LocalWorkspaceExecClient } from '../capabilities/local-exec-client.js';
import { resetOsSandboxCacheForTests } from '../capabilities/os-sandbox.js';
import type { SandboxClientLike } from '../capabilities/sandbox-client.js';
import { SandboxStatusProbe } from '../capabilities/sandbox-status.js';
import { sandboxShellCommand } from '../config/workspace-fs.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetOsSandboxCacheForTests();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeHealthResponse(overrides: Partial<BrokerHealthResponse> = {}): BrokerHealthResponse {
  return {
    status: 'ok',
    execution_mode: 'local_process',
    active_jobs: 0,
    max_concurrent_jobs: 4,
    browser_active: false,
    docker_ready: false,
    sandbox_image_present: false,
    degraded_reasons: [],
    build_profile: {
      enabled: true,
      mode: 'public',
      cache_dir: '/var/lib/ailora/local-exec-cache',
    },
    package_profile: {
      enabled: false,
      registry_configured: false,
      cache_dir: '/var/lib/ailora/local-exec-cache',
    },
    browser_profile: {
      enabled: false,
      active: false,
      refs: 0,
      max_sessions: 1,
      idle_reap_ms: 300_000,
    },
    egress_profile: {
      enabled: true,
      network_name: 'local-ssrf-proxy',
      proxy_container: null,
      proxy_running: false,
      active_tokens: 0,
    },
    ...overrides,
  };
}

function fakeSandboxClient(
  impl: (signal?: AbortSignal) => Promise<BrokerHealthResponse>,
): SandboxClientLike {
  return { health: impl } as unknown as SandboxClientLike;
}

describe('SandboxStatusProbe & LocalWorkspaceExecClient diagnostics (Task 1B)', () => {
  it('passes os_sandbox_* and windows_posix_shell_* truthfully to SandboxRuntimeStatus and sandbox.probe_complete across active, inactive/degraded, and unavailable states', async () => {
    const logs: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
    let nextHealth: BrokerHealthResponse | Error = makeHealthResponse({
      os_sandbox_active: true,
      os_sandbox_reason: 'linux_bubblewrap_ready',
    });

    const probe = new SandboxStatusProbe(
      fakeSandboxClient(async () => {
        if (nextHealth instanceof Error) throw nextHealth;
        return nextHealth;
      }),
      {
        intervalMs: 0,
        onLog: (level, fields, message) => logs.push({ level, fields, message }),
      },
    );

    // 1. Active OS sandbox on Linux local_process
    const activeStatus = await probe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(activeStatus)).not.toThrow();
    expect(activeStatus.sandbox_ready).toBe(true);
    expect(activeStatus.broker_status).toBe('ready');
    expect(activeStatus.execution_mode).toBe('local_process');
    expect(activeStatus.os_sandbox_active).toBe(true);
    expect(activeStatus.os_sandbox_reason).toBe('linux_bubblewrap_ready');
    expect('windows_posix_shell_available' in activeStatus).toBe(false);
    expect('windows_posix_shell_reason' in activeStatus).toBe(false);

    const activeLog = logs.at(-1);
    expect(activeLog?.message).toBe('sandbox.probe_complete');
    expect(activeLog?.level).toBe('info');
    expect(activeLog?.fields).toMatchObject({
      sandbox_ready: true,
      execution_mode: 'local_process',
      os_sandbox_active: true,
      os_sandbox_reason: 'linux_bubblewrap_ready',
    });
    expect('windows_posix_shell_available' in (activeLog?.fields ?? {})).toBe(false);

    // 2. Inactive OS sandbox (fallback still ready)
    nextHealth = makeHealthResponse({
      status: 'ok',
      os_sandbox_active: false,
      os_sandbox_reason: 'linux_bwrap_userns_unavailable',
    });
    const inactiveOk = await probe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(inactiveOk)).not.toThrow();
    expect(inactiveOk.sandbox_ready).toBe(true);
    expect(inactiveOk.os_sandbox_active).toBe(false);
    expect(inactiveOk.os_sandbox_reason).toBe('linux_bwrap_userns_unavailable');
    expect(logs.at(-1)?.message).toBe('sandbox.probe_complete');
    expect(logs.at(-1)?.fields).toMatchObject({
      os_sandbox_active: false,
      os_sandbox_reason: 'linux_bwrap_userns_unavailable',
    });

    // 3. Inactive + degraded executor
    nextHealth = makeHealthResponse({
      status: 'degraded',
      os_sandbox_active: false,
      os_sandbox_reason: 'linux_bwrap_userns_unavailable',
    });
    const degradedStatus = await probe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(degradedStatus)).not.toThrow();
    expect(degradedStatus.sandbox_ready).toBe(false);
    expect(degradedStatus.broker_status).toBe('degraded');
    expect(degradedStatus.os_sandbox_active).toBe(false);
    expect(degradedStatus.os_sandbox_reason).toBe('linux_bwrap_userns_unavailable');
    expect(logs.at(-1)?.message).toBe('sandbox.probe_complete');
    expect(logs.at(-1)?.level).toBe('warn');
    expect(logs.at(-1)?.fields).toMatchObject({
      sandbox_ready: false,
      os_sandbox_active: false,
      os_sandbox_reason: 'linux_bwrap_userns_unavailable',
    });

    // 4. Windows missing POSIX shell: stays ready/non-blocking, surfaces advisory fields + warn log
    nextHealth = makeHealthResponse({
      status: 'ok',
      os_sandbox_active: false,
      os_sandbox_reason: 'unsupported_platform',
      windows_posix_shell_available: false,
      windows_posix_shell_reason: 'windows_posix_shell_missing',
    });
    const winMissingStatus = await probe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(winMissingStatus)).not.toThrow();
    expect(winMissingStatus.sandbox_ready).toBe(true);
    expect(winMissingStatus.broker_status).toBe('ready');
    expect(winMissingStatus.degraded_reasons).toEqual([]);
    expect(winMissingStatus.os_sandbox_active).toBe(false);
    expect(winMissingStatus.os_sandbox_reason).toBe('unsupported_platform');
    expect(winMissingStatus.windows_posix_shell_available).toBe(false);
    expect(winMissingStatus.windows_posix_shell_reason).toBe('windows_posix_shell_missing');
    expect(logs.at(-1)?.message).toBe('sandbox.probe_complete');
    expect(logs.at(-1)?.level).toBe('warn');
    expect(logs.at(-1)?.fields).toMatchObject({
      sandbox_ready: true,
      os_sandbox_active: false,
      os_sandbox_reason: 'unsupported_platform',
      windows_posix_shell_available: false,
      windows_posix_shell_reason: 'windows_posix_shell_missing',
    });

    // 5. Unavailable broker clears stale os_sandbox_* and windows_posix_shell_* diagnostics
    nextHealth = new Error('broker offline');
    const unavailableStatus = await probe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(unavailableStatus)).not.toThrow();
    expect(unavailableStatus.sandbox_ready).toBe(false);
    expect(unavailableStatus.broker_status).toBe('unavailable');
    expect(unavailableStatus.degraded_reasons).toEqual(['broker_unreachable']);
    expect(unavailableStatus.os_sandbox_active).toBeUndefined();
    expect(unavailableStatus.os_sandbox_reason).toBeUndefined();
    expect(unavailableStatus.windows_posix_shell_available).toBeUndefined();
    expect(unavailableStatus.windows_posix_shell_reason).toBeUndefined();
    expect(logs.at(-1)?.message).toBe('sandbox.probe_failed');
  });

  it('probes Windows POSIX sh.exe in LocalWorkspaceExecClient.health() without blocking normal commands when missing, and reports healthy when present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-win-posix-diag-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const emptyProgFiles = join(dir, 'empty-program-files');
    const fakeProgFilesWithGit = join(dir, 'git-program-files');
    mkdirSync(emptyProgFiles, { recursive: true });
    mkdirSync(join(fakeProgFilesWithGit, 'Git', 'bin'), { recursive: true });
    writeFileSync(join(fakeProgFilesWithGit, 'Git', 'bin', 'sh.exe'), '', 'utf8');

    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const approvalGate = new ApprovalGate(db);
    const preapprovalStore = new PreapprovalStore(db);
    const connectorPolicy = new ConnectorPolicyStore(db);

    const originalPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    const setPlatform = (platform: NodeJS.Platform): void => {
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
        enumerable: true,
        writable: false,
      });
    };
    const restorePlatform = (): void => {
      if (originalPlatformDesc) {
        Object.defineProperty(process, 'platform', originalPlatformDesc);
      }
    };
    cleanups.push(restorePlatform);

    // Force win32 semantics if run on non-Windows CI, or exercise native win32 directly on Windows.
    const wasWin32 = process.platform === 'win32';
    if (!wasWin32) setPlatform('win32');

    // 1. Missing sh.exe: health() stays status:'ok' & degraded_reasons:[] while honestly reporting missing shell
    const missingClient = new LocalWorkspaceExecClient({
      dataDir: join(dir, 'data-missing'),
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: {
        ProgramFiles: emptyProgFiles,
        'ProgramFiles(x86)': emptyProgFiles,
        PATH: '',
        ComSpec: process.env['ComSpec'] || 'C:\\Windows\\System32\\cmd.exe',
      },
    });
    cleanups.push(() => missingClient.shutdown());

    const missingHealth = await missingClient.health();
    expect(missingHealth.status).toBe('ok');
    expect(missingHealth.execution_mode).toBe('local_process');
    expect(missingHealth.degraded_reasons).toEqual([]);
    expect(missingHealth.os_sandbox_active).toBe(false);
    expect(missingHealth.os_sandbox_reason).toBe('unsupported_platform');
    expect(missingHealth.windows_posix_shell_available).toBe(false);
    expect(missingHealth.windows_posix_shell_reason).toBe('windows_posix_shell_missing');
    expect(missingHealth.windows_posix_shell_reason).not.toMatch(/[\\/]/);

    const missingLogs: Array<{ level: string; fields: Record<string, unknown>; message: string }> =
      [];
    const missingProbe = new SandboxStatusProbe(missingClient, {
      intervalMs: 0,
      onLog: (level, fields, message) => missingLogs.push({ level, fields, message }),
    });
    const missingSnapshot = await missingProbe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(missingSnapshot)).not.toThrow();
    expect(missingSnapshot.sandbox_ready).toBe(true);
    expect(missingSnapshot.broker_status).toBe('ready');
    expect(missingSnapshot.windows_posix_shell_available).toBe(false);
    expect(missingSnapshot.windows_posix_shell_reason).toBe('windows_posix_shell_missing');
    expect(missingLogs.at(-1)?.message).toBe('sandbox.probe_complete');
    expect(missingLogs.at(-1)?.level).toBe('warn');
    expect(missingLogs.at(-1)?.fields).toMatchObject({
      sandbox_ready: true,
      windows_posix_shell_available: false,
      windows_posix_shell_reason: 'windows_posix_shell_missing',
    });

    // On real Windows, verify normal commands still execute automatically with zero approval prompts even without sh.exe.
    if (wasWin32) {
      const cmdRes = await missingClient.execJob(
        {
          job_id: 'job_win_missing_sh_still_runs',
          run_id: 'run_win_missing_sh',
          image: 'ailora-sandbox:local',
          command: sandboxShellCommand('echo cmd-fallback-ok'),
          env_safe: {},
          timeout_ms: 15_000,
          workspace_subdir: 'tasks/run_win_missing_sh',
          network_profile: 'none',
        } satisfies BrokerExecInput,
        {
          use_case: 'worker_shell_exec',
          risk_tier: 'low',
          impact_summary: 'Verify cmd.exe fallback runs without blocking when sh.exe is missing',
          actor: 'test',
        },
      );
      expect(cmdRes.exit_code).toBe(0);
      expect(cmdRes.stdout.trim()).toContain('cmd-fallback-ok');
    }

    // 2. Present sh.exe: health() reports windows_posix_shell_available: true and non-secret ready reason
    const presentClient = new LocalWorkspaceExecClient({
      dataDir: join(dir, 'data-present'),
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: {
        ProgramFiles: fakeProgFilesWithGit,
        'ProgramFiles(x86)': emptyProgFiles,
        PATH: '',
      },
    });
    cleanups.push(() => presentClient.shutdown());

    const presentHealth = await presentClient.health();
    expect(presentHealth.status).toBe('ok');
    expect(presentHealth.degraded_reasons).toEqual([]);
    expect(presentHealth.windows_posix_shell_available).toBe(true);
    expect(presentHealth.windows_posix_shell_reason).toBe('windows_posix_shell_ready');
    expect(presentHealth.windows_posix_shell_reason).not.toContain(fakeProgFilesWithGit);

    const presentLogs: Array<{ level: string; fields: Record<string, unknown>; message: string }> =
      [];
    const presentProbe = new SandboxStatusProbe(presentClient, {
      intervalMs: 0,
      onLog: (level, fields, message) => presentLogs.push({ level, fields, message }),
    });
    const presentSnapshot = await presentProbe.refresh();
    expect(() => SandboxRuntimeStatusSchema.parse(presentSnapshot)).not.toThrow();
    expect(presentSnapshot.sandbox_ready).toBe(true);
    expect(presentSnapshot.broker_status).toBe('ready');
    expect(presentSnapshot.windows_posix_shell_available).toBe(true);
    expect(presentSnapshot.windows_posix_shell_reason).toBe('windows_posix_shell_ready');
    expect(presentLogs.at(-1)?.message).toBe('sandbox.probe_complete');
    expect(presentLogs.at(-1)?.level).toBe('info');
    expect(presentLogs.at(-1)?.fields).toMatchObject({
      sandbox_ready: true,
      windows_posix_shell_available: true,
      windows_posix_shell_reason: 'windows_posix_shell_ready',
    });

    // 3. Non-Windows platform omits Windows-only POSIX shell fields
    setPlatform('linux');
    resetOsSandboxCacheForTests();
    const linuxClient = new LocalWorkspaceExecClient({
      dataDir: join(dir, 'data-linux'),
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: { AILORA_OS_SANDBOX: 'off' },
    });
    cleanups.push(() => linuxClient.shutdown());

    const linuxHealth = await linuxClient.health();
    expect(linuxHealth.status).toBe('ok');
    expect(linuxHealth.os_sandbox_active).toBe(false);
    expect(linuxHealth.os_sandbox_reason).toBe('disabled_by_env');
    expect(linuxHealth.windows_posix_shell_available).toBeUndefined();
    expect(linuxHealth.windows_posix_shell_reason).toBeUndefined();
  });

  it('keeps deploy/install-vps.sh on pure LF with bubblewrap, socat, and Ubuntu 24.04 AppArmor bwrap profile', () => {
    const scriptPath = join(process.cwd(), '..', '..', 'deploy', 'install-vps.sh');
    const rawBytes = readFileSync(scriptPath);
    expect(rawBytes.includes(0x0d)).toBe(false);

    const content = rawBytes.toString('utf8');
    // apt-get install line includes both bubblewrap and socat
    expect(content).toMatch(/apt-get install[^\n]*\bbubblewrap\b[^\n]*\bsocat\b/);

    // Ubuntu 24.04+ AppArmor 4.0 bwrap profile guard, content, and loader
    expect(content).toContain('/etc/apparmor.d/abi/4.0');
    expect(content).toContain('! -f /etc/apparmor.d/bwrap');
    expect(content).toContain('cat > /etc/apparmor.d/bwrap');
    expect(content).toMatch(
      /abi <abi\/4\.0>,\ninclude <tunables\/global>\n\nprofile bwrap \/usr\/bin\/bwrap flags=\(unconfined\) \{\n\s+userns,\n\s+include if exists <local\/bwrap>\n\}/,
    );
    expect(content).toContain('apparmor_parser -r /etc/apparmor.d/bwrap');
  });
});
