import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpStdioPool } from '../capabilities/mcp-stdio-pool.js';
import type { McpServerEntry } from '../capabilities/mcp-client.js';
import {
  DEFAULT_VOICE_MODEL_BUNDLES,
  VOICE_MIRROR_METADATA,
} from '../capabilities/voice/model-manager.js';
import {
  isWindowsStoreAppAliasPath,
  probePythonAndSherpaAsync,
  resolveWindowsPythonCandidates,
} from '../capabilities/voice/sidecar-manager.js';
import { resolveBundledRunnerCliPath } from '../orchestrator/same-host-runner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ailora-batch5-5d-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

async function waitUntilDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isProcessAlive(pid);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows file lock cleanup errors.
    }
  }
});

describe('Batch-5 5D Target 1: voice mirror metadata backward compatibility', () => {
  it('keeps the modelscope wire key pointing at hf-mirror.com with truthful display metadata', () => {
    expect(VOICE_MIRROR_METADATA.modelscope.host).toBe('hf-mirror.com');
    expect(VOICE_MIRROR_METADATA.modelscope.labelZh).toBe('国内镜像 (hf-mirror)');
    expect(VOICE_MIRROR_METADATA.modelscope.labelEn).toBe('China Mirror (hf-mirror)');
    for (const bundle of DEFAULT_VOICE_MODEL_BUNDLES) {
      for (const file of bundle.files) {
        expect(file.urls.modelscope).toMatch(/^https:\/\/hf-mirror\.com\//);
        expect(file.urls.huggingface).toMatch(/^https:\/\/huggingface\.co\//);
      }
    }
  });
});

describe('Batch-5 5D Target 2: Windows Store App Execution Alias filtering in voice Python probe', () => {
  it('detects WindowsApps stub paths case-insensitively across backslash and forward-slash forms', () => {
    const stubWin = [
      'C:',
      'Users',
      'tester',
      'AppData',
      'Local',
      'Microsoft',
      'WindowsApps',
      'python.exe',
    ].join('\\');
    const stubPosix = [
      'c:',
      'users',
      'tester',
      'appdata',
      'local',
      'microsoft',
      'windowsapps',
      'python3.exe',
    ].join('/');
    const realWin = ['C:', 'Python312', 'python.exe'].join('\\');
    const venvWin = ['D:', 'Work', 'voice', 'venv', 'Scripts', 'python.exe'].join('\\');

    expect(isWindowsStoreAppAliasPath(stubWin)).toBe(true);
    expect(isWindowsStoreAppAliasPath(stubPosix)).toBe(true);
    expect(isWindowsStoreAppAliasPath(realWin)).toBe(false);
    expect(isWindowsStoreAppAliasPath(venvWin)).toBe(false);
    expect(isWindowsStoreAppAliasPath('/usr/bin/python3')).toBe(false);
  });

  it('skips Windows Store stubs before spawning and falls through to real Python on PATH/where', async () => {
    const winAppsDir = [
      'C:',
      'Users',
      'tester',
      'AppData',
      'Local',
      'Microsoft',
      'WindowsApps',
    ].join('\\');
    const winAppsPython = [winAppsDir, 'python.exe'].join('\\');
    const realPyDir = ['C:', 'Python312'].join('\\');
    const realPython = [realPyDir, 'python.exe'].join('\\');

    const existing = new Set<string>([winAppsPython.toLowerCase(), realPython.toLowerCase()]);
    const pathExists = (p: string) => existing.has(p.replaceAll('/', '\\').toLowerCase());

    // 1. Both stub (first in PATH) and real Python exist -> stub skipped, real Python selected!
    const resolvedBoth = await resolveWindowsPythonCandidates(
      'python',
      { PATH: `${winAppsDir};${realPyDir}` },
      {
        pathExists,
        runWhere: async () => ({ ok: true, stdout: `${winAppsPython}\r\n${realPython}\r\n` }),
      },
    );
    expect(resolvedBoth).toEqual([realPython]);

    const spawnedBins: string[] = [];
    const probeOk = await probePythonAndSherpaAsync(
      undefined,
      async (bin, args) => {
        spawnedBins.push(bin);
        if (args.includes('--version')) return { ok: true, stdout: 'Python 3.12.4' };
        return { ok: true, stdout: 'ok\n' };
      },
      undefined,
      {
        platform: 'win32',
        env: { PATH: `${winAppsDir};${realPyDir}` },
        pathExists,
        runWhere: async (cmd) =>
          cmd === 'python'
            ? { ok: true, stdout: `${winAppsPython}\r\n${realPython}\r\n` }
            : { ok: false, stdout: '' },
      },
    );
    expect(probeOk.pythonAvailable).toBe(true);
    expect(probeOk.sherpaAvailable).toBe(true);
    expect(probeOk.pythonBin).toBe(realPython);
    expect(spawnedBins.every((b) => !isWindowsStoreAppAliasPath(b))).toBe(true);

    // 2. ONLY Windows Store stub exists -> NEVER spawns stub or bare `python`, honestly reports missing!
    const stubOnlySpawned: string[] = [];
    const stubOnlySet = new Set<string>([winAppsPython.toLowerCase()]);
    const probeStubOnly = await probePythonAndSherpaAsync(
      undefined,
      async (bin) => {
        stubOnlySpawned.push(bin);
        return { ok: true, stdout: 'ok\n' };
      },
      undefined,
      {
        platform: 'win32',
        env: { PATH: winAppsDir },
        pathExists: (p) => stubOnlySet.has(p.replaceAll('/', '\\').toLowerCase()),
        runWhere: async (cmd) =>
          cmd === 'python'
            ? { ok: true, stdout: `${winAppsPython}\r\n` }
            : { ok: false, stdout: '' },
      },
    );
    expect(probeStubOnly.pythonAvailable).toBe(false);
    expect(probeStubOnly.sherpaAvailable).toBe(false);
    expect(probeStubOnly.pythonBin).toBeNull();
    expect(stubOnlySpawned).toEqual([]);

    // 3. Explicit WindowsApps stub path passed directly -> skipped without spawning!
    const explicitSpawned: string[] = [];
    const probeExplicitStub = await probePythonAndSherpaAsync(
      winAppsPython,
      async (bin) => {
        explicitSpawned.push(bin);
        return { ok: true, stdout: 'ok\n' };
      },
      undefined,
      { platform: 'win32' },
    );
    expect(probeExplicitStub.pythonAvailable).toBe(false);
    expect(explicitSpawned).toEqual([]);

    // 4. Linux/macOS probing stays completely unaffected!
    const linuxBins: string[] = [];
    const probeLinux = await probePythonAndSherpaAsync(
      undefined,
      async (bin, args) => {
        linuxBins.push(bin);
        if (args.includes('--version')) return { ok: true, stdout: 'Python 3.11.9' };
        return { ok: true, stdout: 'ok\n' };
      },
      undefined,
      { platform: 'linux' },
    );
    expect(probeLinux.pythonAvailable).toBe(true);
    expect(probeLinux.sherpaAvailable).toBe(true);
    expect(probeLinux.pythonBin).toBe('python3');
    expect(linuxBins).toEqual(['python3', 'python3']);
  });
});

describe('Batch-5 5D Target 3: McpStdioPool terminates full child process tree on close/evict', () => {
  function writeDummyMcpServer(dir: string, grandchildPidFile?: string): string {
    const scriptPath = join(dir, 'dummy-mcp-server.mjs');
    const code = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const pidFile = process.env.GRANDCHILD_PID_FILE;
if (pidFile) {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (grandchild.pid) {
    writeFileSync(pidFile, String(grandchild.pid), 'utf8');
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'dummy-mcp', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] },
    }) + '\\n');
  }
});
`;
    writeFileSync(scriptPath, code, 'utf8');
    if (grandchildPidFile) {
      // ensure parent dir exists
      mkdirSync(dir, { recursive: true });
    }
    return scriptPath;
  }

  function makeEntry(
    id: string,
    scriptPath: string,
    extraEnv?: Record<string, string>,
  ): McpServerEntry {
    return {
      id,
      name: id,
      transport: 'stdio',
      command_or_url: process.execPath,
      args: [scriptPath],
      ...(extraEnv ? { env: extraEnv } : {}),
      stateless: false,
      egress_allowlist: [],
      auth_mode: 'none',
      elicitation_policy: 'deny',
      manifest_sha256: '0'.repeat(64),
      default_risk_tier: 'medium',
      enabled: true,
    };
  }

  it('captures child PID before transport.close() and invokes terminateProcessTree on close/evict', async () => {
    const dir = makeTempDir();
    const scriptPath = writeDummyMcpServer(dir);
    const killedPids: number[] = [];
    const terminateSpy = vi.fn(async (child) => {
      if (child?.pid) {
        killedPids.push(child.pid);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    });

    const pool = new McpStdioPool({ terminateProcessTree: terminateSpy });
    const entry = makeEntry('mcp_spy_tree', scriptPath);
    try {
      const tools = await pool.listTools(entry);
      expect(tools.map((t) => t.name)).toEqual(['ping']);

      await pool.close(entry.id);
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(killedPids).toHaveLength(1);
      expect(killedPids[0]).toBeGreaterThan(0);

      // Reconnect and verify config-change eviction also invokes terminateProcessTree
      await pool.listTools(entry);
      const updatedEntry = makeEntry('mcp_spy_tree', scriptPath, { RECONFIGURED: '1' });
      await pool.listTools(updatedEntry);
      expect(terminateSpy).toHaveBeenCalledTimes(2);
    } finally {
      await pool.closeAll();
    }
  });

  it('terminates spawned grandchild node.exe processes cleanly on closeAll() without leaving zombies', async () => {
    const dir = makeTempDir();
    const grandchildPidFile = join(dir, 'grandchild.pid');
    const scriptPath = writeDummyMcpServer(dir, grandchildPidFile);

    const pool = new McpStdioPool();
    const entry = makeEntry('mcp_grandchild', scriptPath, {
      GRANDCHILD_PID_FILE: grandchildPidFile,
    });
    let grandchildPid = 0;
    try {
      const tools = await pool.listTools(entry);
      expect(tools.map((t) => t.name)).toEqual(['ping']);

      // Wait briefly for grandchild PID file to flush
      for (let i = 0; i < 20; i += 1) {
        try {
          const raw = readFileSync(grandchildPidFile, 'utf8').trim();
          if (raw) {
            grandchildPid = Number(raw);
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isProcessAlive(grandchildPid)).toBe(true);

      await pool.closeAll();
      const dead = await waitUntilDead(grandchildPid, 5_000);
      expect(dead).toBe(true);
    } finally {
      await pool.closeAll().catch(() => undefined);
      if (grandchildPid > 0 && isProcessAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });
});

describe('Batch-5 5D Target 4: same-host-runner CLI path resolution', () => {
  it('prioritizes AILORA_RUNNER_CLI_PATH, then standalone packaged sibling layouts, then monorepo dev fallback', () => {
    const root = makeTempDir();
    const fakeModuleDir = join(root, 'app', 'apps', 'server', 'dist', 'orchestrator');
    const fakeExecDir = join(root, 'bin');
    const fakeCwd = join(root, 'work');
    mkdirSync(fakeModuleDir, { recursive: true });
    mkdirSync(fakeExecDir, { recursive: true });
    mkdirSync(fakeCwd, { recursive: true });

    const monorepoCli = resolve(root, 'app', 'services', 'ailora-runner', 'dist', 'cli.js');
    mkdirSync(join(root, 'app', 'services', 'ailora-runner', 'dist'), { recursive: true });
    writeFileSync(monorepoCli, '// monorepo runner\n', 'utf8');

    const packagedExecCli = resolve(fakeExecDir, 'resources', 'ailora-runner', 'dist', 'cli.js');
    mkdirSync(join(fakeExecDir, 'resources', 'ailora-runner', 'dist'), { recursive: true });
    writeFileSync(packagedExecCli, '// packaged exec runner\n', 'utf8');

    const siblingDistCli = resolve(fakeModuleDir, '..', '..', 'ailora-runner', 'dist', 'cli.js');
    mkdirSync(resolve(fakeModuleDir, '..', '..', 'ailora-runner', 'dist'), { recursive: true });
    writeFileSync(siblingDistCli, '// sibling dist runner\n', 'utf8');

    const explicitCli = join(root, 'custom-runner', 'cli.js');
    mkdirSync(join(root, 'custom-runner'), { recursive: true });
    writeFileSync(explicitCli, '// explicit env runner\n', 'utf8');

    // 1. Explicit AILORA_RUNNER_CLI_PATH wins over all packaged/dev paths
    expect(
      resolveBundledRunnerCliPath({
        env: { AILORA_RUNNER_CLI_PATH: explicitCli },
        moduleDir: fakeModuleDir,
        execPath: join(fakeExecDir, 'ailora.exe'),
        cwd: fakeCwd,
      }),
    ).toBe(explicitCli);

    // 2. Non-existent or directory AILORA_RUNNER_CLI_PATH falls through to sibling packaged layout
    expect(
      resolveBundledRunnerCliPath({
        env: { AILORA_RUNNER_CLI_PATH: join(root, 'missing-cli.js') },
        moduleDir: fakeModuleDir,
        execPath: join(fakeExecDir, 'ailora.exe'),
        cwd: fakeCwd,
      }),
    ).toBe(siblingDistCli);

    // 3. Packaged execPath/resources fallback works when running completely outside source repo
    const isolatedModuleDir = join(root, 'isolated', 'a', 'b', 'c', 'd');
    mkdirSync(isolatedModuleDir, { recursive: true });
    expect(
      resolveBundledRunnerCliPath({
        env: {},
        moduleDir: isolatedModuleDir,
        execPath: join(fakeExecDir, 'ailora.exe'),
        cwd: fakeCwd,
      }),
    ).toBe(packagedExecCli);

    // 4. Dev/VPS monorepo fallback works when sibling packaged dirs are absent
    rmSync(resolve(fakeModuleDir, '..', '..', 'ailora-runner'), { recursive: true, force: true });
    expect(
      resolveBundledRunnerCliPath({
        env: {},
        moduleDir: fakeModuleDir,
        execPath: join(root, 'empty-exec', 'node'),
        cwd: fakeCwd,
      }),
    ).toBe(monorepoCli);
  });
});
