import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serve } from '@hono/node-server';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  HostAgentInstaller,
  HostAgentLoginManager,
  RunnerRegistry,
  RunStore,
  SameHostRunnerManager,
  assertAllowedAgyUrl,
  createCachedHostAgentDetector,
  detectHostExternalAgents,
  hasAnyHostAgentVaultCredential,
  hostAgentVaultHandle,
  openProxiedTlsSocket,
  parseAgyReleaseManifest,
  resolveHostAgentToolsRoot,
  resolveHostExecutableOnPath,
  type HostAgentVaultCredentialsPort,
} from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createFakeChildProcess(): {
  readonly child: ChildProcess;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdinChunks: string[];
  emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
} {
  const ee = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const stdin = new PassThrough();
  stdin.on('data', (chunk: Buffer | string) => {
    stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  });
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const child = Object.assign(ee, {
    pid: undefined,
    stdin,
    stdout,
    stderr,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill: vi.fn((sig?: NodeJS.Signals) => {
      if (exitCode === null && signalCode === null) {
        signalCode = sig ?? 'SIGTERM';
        ee.emit('exit', null, signalCode);
      }
      return true;
    }),
  }) as unknown as ChildProcess;

  const emitExit = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (exitCode !== null || signalCode !== null) return;
    exitCode = code;
    signalCode = signal;
    ee.emit('exit', code, signal);
  };
  return { child, stdout, stderr, stdinChunks, emitExit };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('ADR-0102: same-host ACP runner, 1-click official CLI installer & in-app headless login', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  });

  it('detects CLIs installed in <dataDir>/host-agent-tools prefix and resolves read-only auth_status', async () => {
    const dataDir = makeTempDir('ailora-adr0102-detect-');
    tempDirs.push(dataDir);
    const binDir = join(resolveHostAgentToolsRoot(dataDir), 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    if (process.platform === 'win32') {
      const jsFile = join(binDir, 'codex-acp.js');
      writeFileSync(jsFile, 'console.log("0.9.1");\n', 'utf8');
      writeFileSync(join(binDir, 'codex-acp.cmd'), '@node "%dp0%\\codex-acp.js" %*\r\n', 'utf8');
      writeFileSync(join(binDir, 'codex.js'), 'console.log("0.9.1");\n', 'utf8');
      writeFileSync(join(binDir, 'codex.cmd'), '@node "%dp0%\\codex.js" %*\r\n', 'utf8');
    } else {
      writeFileSync(join(binDir, 'codex-acp'), '#!/bin/sh\necho 0.9.1\n', 'utf8');
      chmodSync(join(binDir, 'codex-acp'), 0o755);
      writeFileSync(join(binDir, 'codex'), '#!/bin/sh\necho 0.9.1\n', 'utf8');
      chmodSync(join(binDir, 'codex'), 0o755);
    }

    const probedCalls: string[] = [];
    const res = await detectHostExternalAgents({
      dataDir,
      env: { PATH: '' },
      hasVaultCredential: (id) => id === 'gemini',
      probeCommand: async (_cmd, args) => {
        probedCalls.push(args.join(' '));
        if (args.includes('--version')) return { ok: true, stdout: 'codex 0.9.1\n', stderr: '' };
        if (args.includes('status')) return { ok: true, stdout: 'Logged in\n', stderr: '' };
        return { ok: false, stdout: '', stderr: '' };
      },
    });
    const codex = res.items.find((i) => i.id === 'codex')!;
    expect(codex.status).toBe('ready');
    expect(codex.managed_install).toBe(true);
    expect(codex.auth_status).toBe('signed_in');
    expect(codex.auto_installable).toBe(true);
    expect(codex.login_modes).toEqual(['device_code', 'api_key']);
    expect(probedCalls.some((c) => c.includes('login status'))).toBe(true);

    const agy = res.items.find((i) => i.id === 'agy')!;
    expect(agy.auto_installable).toBe(true);
    expect(agy.install_command).toContain(
      process.platform === 'win32'
        ? 'https://antigravity.google/cli/install.ps1'
        : 'https://antigravity.google/cli/install.sh',
    );
    expect(agy.login_modes).toEqual(['oauth_code_paste']);

    // Windows official npm.cmd (`NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js`) and local
    // `node_modules/.bin/<cli>.cmd` sibling traversal unwrap safely without cmd.exe.
    const winRoot = makeTempDir('ailora-adr0102-winshim-');
    tempDirs.push(winRoot);
    const npmBin = join(winRoot, 'node_modules', 'npm', 'bin');
    mkdirSync(npmBin, { recursive: true });
    const npmCliJs = join(npmBin, 'npm-cli.js');
    writeFileSync(npmCliJs, 'console.log("10.0.0");\n', 'utf8');
    writeFileSync(
      join(winRoot, 'npm.cmd'),
      '@ECHO off\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n',
      'utf8',
    );
    const resolvedNpm = resolveHostExecutableOnPath(
      'npm',
      { PATH: winRoot, PATHEXT: '.EXE;.CMD' },
      'win32',
    );
    expect(resolvedNpm?.execCommand).toBe(process.execPath);
    expect(resolvedNpm?.execPrefixArgs).toEqual([npmCliJs]);

    const dotBin = join(winRoot, 'node_modules', '.bin');
    const pkgBin = join(winRoot, 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(dotBin, { recursive: true });
    mkdirSync(pkgBin, { recursive: true });
    const codexEntry = join(pkgBin, 'codex.js');
    writeFileSync(codexEntry, 'console.log("0.9.1");\n', 'utf8');
    writeFileSync(
      join(dotBin, 'codex.cmd'),
      '@ECHO off\r\n"%_prog%" "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
    const resolvedDotBin = resolveHostExecutableOnPath(
      'codex',
      { PATH: dotBin, PATHEXT: '.EXE;.CMD' },
      'win32',
    );
    expect(resolvedDotBin?.execCommand).toBe(process.execPath);
    expect(resolvedDotBin?.execPrefixArgs).toEqual([codexEntry]);

    // pnpm/yarn `%~dp0\...` wrapper (without trailing %) MUST also unwrap cleanly.
    writeFileSync(
      join(dotBin, 'codex-tilde.cmd'),
      '@ECHO off\r\n"%_prog%" "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
    const resolvedTilde = resolveHostExecutableOnPath(
      'codex-tilde',
      { PATH: dotBin, PATHEXT: '.EXE;.CMD' },
      'win32',
    );
    expect(resolvedTilde?.execCommand).toBe(process.execPath);
    expect(resolvedTilde?.execPrefixArgs).toEqual([codexEntry]);

    // Escaping outside enclosing node_modules from `.bin` is still rejected.
    writeFileSync(join(winRoot, 'outside.js'), 'console.log("escape");\n', 'utf8');
    writeFileSync(
      join(dotBin, 'evil.cmd'),
      '@ECHO off\r\n"%_prog%" "%dp0%\\..\\..\\outside.js" %*\r\n',
      'utf8',
    );
    expect(
      resolveHostExecutableOnPath('evil', { PATH: dotBin, PATHEXT: '.EXE;.CMD' }, 'win32'),
    ).toBeNull();
  });

  it('HostAgentInstaller enforces closed catalog, confirmation, single-flight, and log redaction', async () => {
    const dataDir = makeTempDir('ailora-adr0102-install-');
    tempDirs.push(dataDir);
    const fake = createFakeChildProcess();
    let capturedArgs: readonly string[] = [];
    let completedAgent = '';

    let shouldThrowSpawn = true;
    const installer = new HostAgentInstaller({
      dataDir,
      onCompleted: (id) => {
        completedAgent = id;
      },
      spawnInstall: (input) => {
        if (shouldThrowSpawn) {
          shouldThrowSpawn = false;
          throw new Error('simulated EACCES sync spawn failure');
        }
        capturedArgs = input.args;
        return fake.child;
      },
    });

    expect(() => installer.startInstall('nonexistent', { confirmed: true })).toThrow(
      /Unknown external agent/,
    );

    // Synchronous spawn failure MUST NOT leave a ghost running job that deadlocks future installs
    expect(() =>
      installer.startInstall('claude-code', { confirmed: true, bridgeOnly: true }),
    ).toThrow(/simulated EACCES/);
    expect(installer.getStatus('claude-code')).toBeNull();

    const job = installer.startInstall('claude-code', { confirmed: true, bridgeOnly: true });
    expect(job.status).toBe('running');
    expect(job.packages).toEqual(['@agentclientprotocol/claude-agent-acp']);
    expect(capturedArgs).toContain('--prefix');
    expect(capturedArgs).toContain(resolveHostAgentToolsRoot(dataDir));
    expect(capturedArgs).toContain('@agentclientprotocol/claude-agent-acp');
    expect(existsSync(join(resolveHostAgentToolsRoot(dataDir), 'package.json'))).toBe(true);

    // Single-flight conflict while running (both same-agent and cross-agent against shared prefix)
    expect(() => installer.startInstall('claude-code', { confirmed: true })).toThrow(
      /already installing/,
    );
    expect(() => installer.startInstall('gemini', { confirmed: true })).toThrow(
      /already in progress/,
    );

    // Split secret tokens BOTH after and before the minimum regex length to verify zero trailing-char leaks
    fake.stdout.write(
      'line 1\nFetching https://user:topsecret@registry.example.org/pkg sk-ant-api03-1234',
    );
    fake.stdout.write('567890abcdef npm_123456');
    fake.stdout.write('7890abcdefghij\nline 3\n');
    fake.emitExit(0);
    await new Promise((r) => setTimeout(r, 20));
    // Late stdout chunk emitted AFTER exit MUST NOT repopulate rawLogTail or leak split secret suffix
    const logAfterExit = installer.getStatus('claude-code')!.log_tail;
    fake.stdout.write('TRAILING_SECRET_SUFFIX_999999\n');
    await new Promise((r) => setTimeout(r, 10));

    const done = installer.getStatus('claude-code')!;
    expect(done.status).toBe('completed');
    expect(done.log_tail).toBe(logAfterExit);
    expect(done.log_tail).not.toContain('TRAILING_SECRET_SUFFIX_999999');
    expect(done.log_tail).toContain('\n');
    expect(done.log_tail).not.toContain('topsecret');
    expect(done.log_tail).not.toContain('sk-ant-api03-1234567890abcdef');
    expect(done.log_tail).not.toContain('567890abcdef');
    expect(done.log_tail).not.toContain('npm_123456');
    expect(done.log_tail).not.toContain('7890abcdefghij');
    expect(done.log_tail).toContain('[redacted]');
    expect(completedAgent).toBe('claude-code');

    // shutdown() cleanly terminates an active running install job and detaches log listeners
    const shutdownFake = createFakeChildProcess();
    const shutdownInstaller = new HostAgentInstaller({
      dataDir,
      spawnInstall: () => shutdownFake.child,
    });
    const runningJob = shutdownInstaller.startInstall('gemini', { confirmed: true });
    expect(runningJob.status).toBe('running');
    shutdownFake.stdout.write('sk-ant-api03-partial-prefix');
    await shutdownInstaller.shutdown();
    const logAfterShutdown = shutdownInstaller.getStatus('gemini')!.log_tail;
    shutdownFake.stdout.write('-post-shutdown-secret-tail\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(shutdownFake.child.kill).toHaveBeenCalled();
    expect(shutdownInstaller.getStatus('gemini')?.status).toBe('failed');
    expect(shutdownInstaller.getStatus('gemini')?.error_code).toBe('ERR_SHUTDOWN');
    expect(shutdownInstaller.getStatus('gemini')?.log_tail).toBe(logAfterShutdown);
    expect(shutdownInstaller.getStatus('gemini')?.log_tail).not.toContain(
      'post-shutdown-secret-tail',
    );
  });

  it('HostAgentInstaller installs official AGY CLI via pinned HTTPS manifest + SHA-512 verification', async () => {
    // 1. Windows direct .exe install + discovery
    const winDataDir = makeTempDir('ailora-adr0102-agy-win-');
    tempDirs.push(winDataDir);
    const fakeExeBytes = Buffer.from('MZ-fake-agy-binary-v1.6.4');
    const validSha512 = createHash('sha512').update(fakeExeBytes).digest('hex');
    let completedId = '';
    const winInstaller = new HostAgentInstaller({
      dataDir: winDataDir,
      platform: 'win32',
      arch: 'x64',
      onCompleted: (id) => {
        completedId = id;
      },
      downloadReleaseAsset: async (input) => {
        if (!input.destPath) {
          expect(input.url).toBe(
            'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json',
          );
          return {
            text: JSON.stringify({
              version: '1.6.4',
              url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/windows-x64/cli_windows_x64.exe',
              sha512: validSha512,
            }),
          };
        }
        writeFileSync(input.destPath, fakeExeBytes);
        return { sha512: validSha512 };
      },
    });

    const winJob = winInstaller.startInstall('agy', { confirmed: true });
    expect(winJob.status).toBe('running');
    expect(winJob.packages).toEqual(['agy-cli']);
    await vi.waitFor(() => {
      expect(winInstaller.getStatus('agy')?.status).toBe('completed');
    });
    expect(completedId).toBe('agy');
    const installedExe = join(resolveHostAgentToolsRoot(winDataDir), 'bin', 'agy.exe');
    expect(existsSync(installedExe)).toBe(true);
    expect(readFileSync(installedExe).equals(fakeExeBytes)).toBe(true);

    // Detection sees managed AGY binary on PATH immediately with Windows install command.
    const detected = await detectHostExternalAgents({
      dataDir: winDataDir,
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.EXE;.CMD' },
      probeCommand: async (_cmd, args) =>
        args.includes('--version')
          ? { ok: true, stdout: 'agy 1.6.4\n', stderr: '' }
          : { ok: false, stdout: '', stderr: '' },
    });
    const agyDetected = detected.items.find((i) => i.id === 'agy')!;
    expect(agyDetected.status).toBe('ready');
    expect(agyDetected.managed_install).toBe(true);
    expect(agyDetected.auto_installable).toBe(true);
    expect(agyDetected.install_command).toBe(
      'irm https://antigravity.google/cli/install.ps1 | iex',
    );

    // 2. Linux .tar.gz extraction via tar (shell: false) installs executable <toolsRoot>/bin/agy
    const linuxDataDir = makeTempDir('ailora-adr0102-agy-linux-');
    tempDirs.push(linuxDataDir);
    const fakeTarBytes = Buffer.from('fake-tar-gz-payload');
    const tarSha512 = createHash('sha512').update(fakeTarBytes).digest('hex');
    const tarFake = createFakeChildProcess();
    let capturedTarArgs: readonly string[] = [];
    const linuxInstaller = new HostAgentInstaller({
      dataDir: linuxDataDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => false,
      downloadReleaseAsset: async (input) => {
        if (!input.destPath) {
          expect(input.url).toContain('/manifests/linux_amd64.json');
          return {
            text: JSON.stringify({
              version: '1.6.4',
              url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/linux-x64/cli_linux_x64.tar.gz',
              sha512: tarSha512,
            }),
          };
        }
        writeFileSync(input.destPath, fakeTarBytes);
        return { sha512: tarSha512 };
      },
      spawnInstall: (input) => {
        capturedTarArgs = input.args;
        // Simulate tar extracting the expected archive binary into cwd (`extractDir`)
        writeFileSync(join(input.cwd, 'antigravity'), '#!/bin/sh\necho agy 1.6.4\n', 'utf8');
        setTimeout(() => tarFake.emitExit(0), 5);
        return tarFake.child;
      },
    });
    linuxInstaller.startInstall('agy', { confirmed: true });
    await vi.waitFor(() => {
      expect(linuxInstaller.getStatus('agy')?.status).toBe('completed');
    });
    expect(capturedTarArgs).toContain('-xzf');
    expect(capturedTarArgs).toContain('antigravity');
    expect(existsSync(join(resolveHostAgentToolsRoot(linuxDataDir), 'bin', 'agy'))).toBe(true);

    // 3. SHA-512 mismatch fails closed without placing any binary
    const badShaDir = makeTempDir('ailora-adr0102-agy-badsha-');
    tempDirs.push(badShaDir);
    const badShaInstaller = new HostAgentInstaller({
      dataDir: badShaDir,
      platform: 'win32',
      arch: 'x64',
      downloadReleaseAsset: async (input) => {
        if (!input.destPath) {
          return {
            text: JSON.stringify({
              version: '1.6.4',
              url: 'https://storage.googleapis.com/antigravity-public/cli_windows_x64.exe',
              sha512: 'a'.repeat(128),
            }),
          };
        }
        writeFileSync(input.destPath, fakeExeBytes);
        return { sha512: 'b'.repeat(128) };
      },
    });
    badShaInstaller.startInstall('agy', { confirmed: true });
    await vi.waitFor(() => {
      expect(badShaInstaller.getStatus('agy')?.status).toBe('failed');
    });
    expect(badShaInstaller.getStatus('agy')?.error_code).toBe('ERR_CHECKSUM_MISMATCH');
    expect(existsSync(join(resolveHostAgentToolsRoot(badShaDir), 'bin', 'agy.exe'))).toBe(false);

    // 4. Disallowed download host fails closed
    const badHostDir = makeTempDir('ailora-adr0102-agy-badhost-');
    tempDirs.push(badHostDir);
    const badHostInstaller = new HostAgentInstaller({
      dataDir: badHostDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => false,
      downloadReleaseAsset: async () => ({
        text: JSON.stringify({
          version: '1.6.4',
          url: 'https://evil.example.com/agy.tar.gz',
          sha512: 'a'.repeat(128),
        }),
      }),
    });
    badHostInstaller.startInstall('agy', { confirmed: true });
    await vi.waitFor(() => {
      expect(badHostInstaller.getStatus('agy')?.status).toBe('failed');
    });
    expect(badHostInstaller.getStatus('agy')?.error_message).toContain('not in the pinned');

    // 5. Musl Linux and unsupported architectures fail synchronously with clear error
    const muslInstaller = new HostAgentInstaller({
      dataDir: badHostDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => true,
    });
    expect(() => muslInstaller.startInstall('agy', { confirmed: true })).toThrow(/glibc/);

    const arm32Installer = new HostAgentInstaller({
      dataDir: badHostDir,
      platform: 'linux',
      arch: 'arm',
      isMuslLinux: () => false,
    });
    expect(() => arm32Installer.startInstall('agy', { confirmed: true })).toThrow(
      /does not provide an official binary/,
    );

    // 6. shutdown() cleanly aborts an in-flight AGY download
    const abortDir = makeTempDir('ailora-adr0102-agy-abort-');
    tempDirs.push(abortDir);
    let signalAborted = false;
    const abortInstaller = new HostAgentInstaller({
      dataDir: abortDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => false,
      downloadReleaseAsset: (input) =>
        new Promise((_resolve, reject) => {
          input.signal.addEventListener('abort', () => {
            signalAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    abortInstaller.startInstall('agy', { confirmed: true });
    await abortInstaller.shutdown();
    expect(signalAborted).toBe(true);
    expect(abortInstaller.getStatus('agy')?.status).toBe('failed');
    expect(abortInstaller.getStatus('agy')?.error_code).toBe('ERR_SHUTDOWN');

    // 7. Strict URL host/protocol/port/credential allowlist & manifest validation
    expect(() => assertAllowedAgyUrl('http://storage.googleapis.com/x.exe')).toThrow(/HTTPS/);
    expect(() => assertAllowedAgyUrl('https://user:pass@storage.googleapis.com/x.exe')).toThrow(
      /credentials/,
    );
    expect(() => assertAllowedAgyUrl('https://storage.googleapis.com:8443/x.exe')).toThrow(
      /default HTTPS port/,
    );
    expect(() => assertAllowedAgyUrl('https://127.0.0.1/x.exe')).toThrow(/pinned/);
    expect(() => assertAllowedAgyUrl('https://storage.googleapis.com.evil.example/x.exe')).toThrow(
      /pinned/,
    );
    expect(() =>
      parseAgyReleaseManifest(
        JSON.stringify({
          version: '../evil',
          url: 'https://storage.googleapis.com/x.exe',
          sha512: 'a'.repeat(128),
        }),
      ),
    ).toThrow(/version/);
    expect(() =>
      parseAgyReleaseManifest(
        JSON.stringify({
          version: '1.6.4',
          url: 'https://storage.googleapis.com/x.exe',
          sha512: 'not-hex',
        }),
      ),
    ).toThrow(/SHA-512/);

    // 8. Symlink entry extracted from tar is rejected without installing any binary
    const symDir = makeTempDir('ailora-adr0102-agy-symlink-');
    tempDirs.push(symDir);
    const symTarFake = createFakeChildProcess();
    const realOutside = join(symDir, 'outside-target');
    writeFileSync(realOutside, 'outside', 'utf8');
    const symInstaller = new HostAgentInstaller({
      dataDir: symDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => false,
      downloadReleaseAsset: async (input) => {
        if (!input.destPath) {
          return {
            text: JSON.stringify({
              version: '1.6.4',
              url: 'https://storage.googleapis.com/antigravity-public/cli_linux_x64.tar.gz',
              sha512: tarSha512,
            }),
          };
        }
        writeFileSync(input.destPath, fakeTarBytes);
        return { sha512: tarSha512 };
      },
      spawnInstall: (input) => {
        symlinkSync(realOutside, join(input.cwd, 'antigravity'));
        setTimeout(() => symTarFake.emitExit(0), 5);
        return symTarFake.child;
      },
    });
    symInstaller.startInstall('agy', { confirmed: true });
    await vi.waitFor(() => {
      expect(symInstaller.getStatus('agy')?.status).toBe('failed');
    });
    expect(symInstaller.getStatus('agy')?.error_message).toContain('not a regular file');
    expect(existsSync(join(resolveHostAgentToolsRoot(symDir), 'bin', 'agy'))).toBe(false);

    // 9. shutdown() during tar extraction kills the child process cleanly
    const extractAbortDir = makeTempDir('ailora-adr0102-agy-tarabort-');
    tempDirs.push(extractAbortDir);
    const hangingTar = createFakeChildProcess();
    let tarSpawned = false;
    const extractAbortInstaller = new HostAgentInstaller({
      dataDir: extractAbortDir,
      platform: 'linux',
      arch: 'x64',
      isMuslLinux: () => false,
      downloadReleaseAsset: async (input) => {
        if (!input.destPath) {
          return {
            text: JSON.stringify({
              version: '1.6.4',
              url: 'https://storage.googleapis.com/antigravity-public/cli_linux_x64.tar.gz',
              sha512: tarSha512,
            }),
          };
        }
        writeFileSync(input.destPath, fakeTarBytes);
        return { sha512: tarSha512 };
      },
      spawnInstall: () => {
        tarSpawned = true;
        return hangingTar.child;
      },
    });
    extractAbortInstaller.startInstall('agy', { confirmed: true });
    await vi.waitFor(() => expect(tarSpawned).toBe(true));
    await extractAbortInstaller.shutdown();
    expect(hangingTar.child.kill).toHaveBeenCalled();
    expect(extractAbortInstaller.getStatus('agy')?.error_code).toBe('ERR_SHUTDOWN');

    // 10. Real loopback HTTP CONNECT proxy: ClientRequest 'close' after HTTP 200 CONNECT
    // MUST NOT prematurely fail the TLS handshake before ClientHello reaches the target socket.
    let receivedTlsClientHello = false;
    const tcpTarget = createNetServer((sock) => {
      sock.once('data', (chunk) => {
        // TLS record type 0x16 = Handshake (ClientHello)
        if (chunk.length > 0 && chunk[0] === 0x16) {
          receivedTlsClientHello = true;
        }
        // Send non-TLS bytes so TLS handshake fails cleanly with a TLS protocol error (proving
        // we proceeded past CONNECT 'close' into real TLS negotiation rather than failing on CONNECT).
        sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) => tcpTarget.listen(0, '127.0.0.1', () => resolve()));
    const targetAddr = tcpTarget.address();
    const targetPort = typeof targetAddr === 'object' && targetAddr ? targetAddr.port : 0;

    const proxyServer = createHttpServer();
    proxyServer.on('connect', (_req, clientSocket, head) => {
      const upstream = netConnect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const proxyAddr = proxyServer.address();
    const proxyPort = typeof proxyAddr === 'object' && proxyAddr ? proxyAddr.port : 0;

    try {
      const ac = new AbortController();
      let caughtErr: Error | null = null;
      try {
        await openProxiedTlsSocket(
          `http://127.0.0.1:${proxyPort}`,
          new URL('https://storage.googleapis.com/test'),
          ac.signal,
        );
      } catch (err) {
        caughtErr = err instanceof Error ? err : new Error(String(err));
      }
      expect(receivedTlsClientHello).toBe(true);
      expect(caughtErr).not.toBeNull();
      expect(caughtErr!.message).not.toContain('Proxy CONNECT closed unexpectedly');
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => tcpTarget.close(() => resolve()));
    }

    // 11. Aborting openProxiedTlsSocket mid-CONNECT against a hanging proxy MUST reject cleanly
    // with ERR_ABORTED and MUST NOT emit an unhandled ClientRequest 'error' event.
    const hangingSockets: import('node:net').Socket[] = [];
    const hangingProxy = createNetServer((sock) => {
      hangingSockets.push(sock);
      // Intentionally never respond to CONNECT so abort fires mid-CONNECT.
    });
    await new Promise<void>((resolve) => hangingProxy.listen(0, '127.0.0.1', () => resolve()));
    const hangingAddr = hangingProxy.address();
    const hangingPort = typeof hangingAddr === 'object' && hangingAddr ? hangingAddr.port : 0;
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      await expect(
        openProxiedTlsSocket(
          `http://127.0.0.1:${hangingPort}`,
          new URL('https://storage.googleapis.com/test'),
          ac.signal,
        ),
      ).rejects.toThrow(/aborted/i);
      // Give Node socket close listeners a tick to verify zero unhandled 'error' events fire.
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      for (const sock of hangingSockets) sock.destroy();
      await new Promise<void>((resolve) => hangingProxy.close(() => resolve()));
    }
  });

  it('HostAgentLoginManager handles device_code, oauth_code_paste, SSRF-locked callback replay, and Vault/stdin api_key', async () => {
    const dataDir = makeTempDir('ailora-adr0102-login-');
    tempDirs.push(dataDir);
    const vaultStore = new Map<string, string>();
    let vaultUnlocked = true;
    const vaultPort: HostAgentVaultCredentialsPort = {
      isUnlocked: () => vaultUnlocked,
      hasSecret: (h) => vaultStore.has(h),
      getSecret: (h) => vaultStore.get(h) ?? null,
      setSecret: (h, v) => {
        vaultStore.set(h, v);
      },
      deleteSecret: (h) => vaultStore.delete(h),
    };

    const children = new Map<string, ReturnType<typeof createFakeChildProcess>>();
    const replayedUrls: string[] = [];
    const manager = new HostAgentLoginManager({
      dataDir,
      initialWaitMs: 300,
      vaultCredentials: vaultPort,
      spawnLogin: (input) => {
        const fake = createFakeChildProcess();
        children.set(`${input.agentId}:${input.mode}`, fake);
        if (input.agentId === 'codex' && input.mode === 'device_code') {
          setTimeout(() => {
            // Include lowercase "Enter one-time code:" before the split uppercase code to ensure
            // lowercase English hyphenated words never mis-capture as the device user code.
            fake.stdout.write(
              'Open https://auth.openai.com/codex/device\nEnter one-time code: ABCD-12',
            );
            setTimeout(() => {
              fake.stdout.write('345\n');
            }, 15);
          }, 15);
        } else if (input.agentId === 'claude-code' && input.mode === 'oauth_code_paste') {
          setTimeout(() => {
            fake.stdout.write('Visit https://claude.ai/oauth/authorize?client=cc\n');
          }, 15);
        } else if (input.agentId === 'agy' && input.mode === 'oauth_code_paste') {
          setTimeout(() => {
            // Split mid-query across two chunks before newline terminator.
            fake.stdout.write('Visit https://accounts.google.com/o/oauth2/auth?client=agy');
            setTimeout(() => {
              fake.stdout.write('&scope=openid\n');
            }, 15);
          }, 15);
        } else if (input.agentId === 'gemini' && input.mode === 'oauth_callback_replay') {
          setTimeout(() => {
            // Emit an unrelated docs URL first AND split the OAuth URL right AFTER redirect_uri=...
            // BEFORE &state=... arrives to verify we wait for the terminating delimiter and never
            // silently drop state verification.
            fake.stdout.write(
              'Docs: https://docs.example.org/gemini-cli/help\nAuth URL: https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Foauth2callback',
            );
            setTimeout(() => {
              fake.stdout.write('&response_type=code&state=expected_state_99\n');
            }, 15);
          }, 15);
        } else if (input.agentId === 'codex' && input.mode === 'api_key') {
          fake.stdinChunks.length = 0;
          setTimeout(() => fake.emitExit(0), 25);
        }
        return fake.child;
      },
      fetchImpl: (async (url: string | URL) => {
        replayedUrls.push(String(url));
        const gFake = children.get('gemini:oauth_callback_replay');
        setTimeout(() => gFake?.emitExit(0), 10);
        return new Response('OK', { status: 200 });
      }) as typeof fetch,
    });

    // 1. Codex device_code (chunk-split user code + stale session_id cancel safety)
    const codexStart = await manager.startLogin('codex', { mode: 'device_code' });
    expect(codexStart.status).toBe('awaiting_browser');
    expect(codexStart.auth_url).toBe('https://auth.openai.com/codex/device');
    expect(codexStart.user_code).toBe('ABCD-12345');
    // Stale cancel targeting an older session_id MUST NOT cancel the active session
    const staleCancel = await manager.cancelLogin('codex', 'lgn_old_stale_session');
    expect(staleCancel?.session_id).toBe(codexStart.session_id);
    expect(staleCancel?.status).toBe('awaiting_browser');
    children.get('codex:device_code')!.emitExit(0);
    expect(manager.getStatus('codex')?.status).toBe('completed');

    // 2. AGY oauth_code_paste (mid-query chunk split preserves full URL)
    const agyStart = await manager.startLogin('agy', { mode: 'oauth_code_paste' });
    expect(agyStart.status).toBe('awaiting_code');
    expect(agyStart.auth_url).toBe(
      'https://accounts.google.com/o/oauth2/auth?client=agy&scope=openid',
    );
    const agyFake = children.get('agy:oauth_code_paste')!;
    // Reject CR/LF injection
    await expect(
      manager.submitLogin('agy', { session_id: agyStart.session_id, code: 'bad\ninjected' }),
    ).rejects.toThrow(/line breaks/);
    setTimeout(() => agyFake.emitExit(0), 20);
    const agyDone = await manager.submitLogin('agy', {
      session_id: agyStart.session_id,
      code: '4/0A-valid-code',
    });
    expect(agyDone.status).toBe('completed');
    expect(agyFake.stdinChunks.join('')).toBe('4/0A-valid-code\n');

    // 3. Gemini oauth_callback_replay with strict anti-SSRF validation
    const gemStart = await manager.startLogin('gemini', { mode: 'oauth_callback_replay' });
    expect(gemStart.status).toBe('awaiting_callback');
    // Reject non-loopback host
    await expect(
      manager.submitLogin('gemini', {
        session_id: gemStart.session_id,
        callback_url:
          'http://169.254.169.254:45678/oauth2callback?state=expected_state_99&code=abc',
      }),
    ).rejects.toThrow(/localhost or 127\.0\.0\.1/);
    // Reject wrong port
    await expect(
      manager.submitLogin('gemini', {
        session_id: gemStart.session_id,
        callback_url: 'http://localhost:8080/oauth2callback?state=expected_state_99&code=abc',
      }),
    ).rejects.toThrow(/port does not match/);
    // Reject wrong state
    await expect(
      manager.submitLogin('gemini', {
        session_id: gemStart.session_id,
        callback_url: 'http://localhost:45678/oauth2callback?state=wrong_state&code=abc',
      }),
    ).rejects.toThrow(/state does not match/);
    // Accept exact captured port/path/state and replay strictly to 127.0.0.1
    const gemDone = await manager.submitLogin('gemini', {
      session_id: gemStart.session_id,
      callback_url: 'http://localhost:45678/oauth2callback?state=expected_state_99&code=auth_ok',
    });
    expect(gemDone.status).toBe('completed');
    expect(replayedUrls).toEqual([
      'http://127.0.0.1:45678/oauth2callback?state=expected_state_99&code=auth_ok',
    ]);

    // 4. Locked-vault api_key submission MUST NOT cancel an active OAuth session
    const activeClaudeOauth = await manager.startLogin('claude-code', { mode: 'oauth_code_paste' });
    expect(activeClaudeOauth.status).toBe('awaiting_code');
    const claudeOauthChild = children.get('claude-code:oauth_code_paste')!;
    vaultUnlocked = false;
    await expect(
      manager.submitLogin('claude-code', {
        mode: 'api_key',
        env_var: 'CLAUDE_CODE_OAUTH_TOKEN',
        api_key: 'sk-ant-oat01-test-token',
      }),
    ).rejects.toThrow(/Unlock Vault/);
    expect(claudeOauthChild.child.kill).not.toHaveBeenCalled();
    expect(manager.getStatus('claude-code')?.status).toBe('awaiting_code');
    vaultUnlocked = true;

    // Vault-backed API key for Claude Code + disallowed env var rejection
    await expect(
      manager.submitLogin('claude-code', {
        mode: 'api_key',
        env_var: 'GEMINI_API_KEY',
        api_key: 'sk-ant-oat01-test-token',
      }),
    ).rejects.toThrow(/not allowed/);
    const claudeDone = await manager.submitLogin('claude-code', {
      mode: 'api_key',
      env_var: 'CLAUDE_CODE_OAUTH_TOKEN',
      api_key: 'sk-ant-oat01-test-token',
    });
    expect(claudeDone.status).toBe('completed');
    expect(vaultStore.get(hostAgentVaultHandle('claude-code', 'CLAUDE_CODE_OAUTH_TOKEN'))).toBe(
      'sk-ant-oat01-test-token',
    );
    expect(hasAnyHostAgentVaultCredential('claude-code', vaultPort)).toBe(true);

    // 5. Codex API key cancels any active OAuth session first and pipes to stdin without plaintext on disk
    const danglingCodex = await manager.startLogin('codex', { mode: 'device_code' });
    expect(danglingCodex.status).toBe('awaiting_browser');
    const danglingChild = children.get('codex:device_code')!;
    const codexKeyDone = await manager.submitLogin('codex', {
      mode: 'api_key',
      env_var: 'OPENAI_API_KEY',
      api_key: 'sk-proj-codex-test-key',
    });
    expect(codexKeyDone.status).toBe('completed');
    expect(danglingChild.child.kill).toHaveBeenCalled();
    expect(children.get('codex:api_key')!.stdinChunks.join('')).toBe('sk-proj-codex-test-key\n');

    // 6. Missing CLI on startLogin MUST NOT leak a permanent ghost `starting` session
    const missingCliDir = makeTempDir('ailora-adr0102-missing-cli-');
    tempDirs.push(missingCliDir);
    const missingCliManager = new HostAgentLoginManager({
      dataDir: missingCliDir,
      env: { PATH: '' },
      initialWaitMs: 200,
    });
    await expect(missingCliManager.startLogin('codex', { mode: 'device_code' })).rejects.toThrow(
      /is not installed/,
    );
    expect(missingCliManager.getStatus('codex')).toBeNull();
    await missingCliManager.shutdown();

    await manager.shutdown();
  });

  it('SameHostRunnerManager pairs, connects over loopback WS with zero secrets in config.json, and disables cleanly', async () => {
    const dataDir = makeTempDir('ailora-adr0102-samehost-');
    tempDirs.push(dataDir);

    // Place a fake ready `codex-acp` executable inside managed `<dataDir>/host-agent-tools/node_modules/.bin`
    const binDir = join(resolveHostAgentToolsRoot(dataDir), 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, 'codex-acp.js'), 'console.log("0.9.0");\n', 'utf8');
      writeFileSync(join(binDir, 'codex-acp.cmd'), '@node "%dp0%\\codex-acp.js" %*\r\n', 'utf8');
    } else {
      writeFileSync(join(binDir, 'codex-acp'), '#!/bin/sh\necho 0.9.0\n', 'utf8');
      chmodSync(join(binDir, 'codex-acp'), 0o755);
    }

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const redactor = new SecretRedactor();
    const vault = new SealedVault(join(dataDir, 'vault.enc'), redactor);
    vault.create('adr0102-test-master-key-123456');
    vault.setSecret(hostAgentVaultHandle('codex', 'OPENAI_API_KEY'), 'sk-vault-only-secret-xyz', {
      namespace: 'connector',
    });
    // Cross-namespace guard: model namespace MUST NOT read connector-scoped ext_agent_* credentials
    expect(() =>
      vault.getSecretForNamespace(hostAgentVaultHandle('codex', 'OPENAI_API_KEY'), 'model'),
    ).toThrow();

    const vaultPort: HostAgentVaultCredentialsPort = {
      isUnlocked: () => vault.isUnlocked,
      hasSecret: (h) => {
        if (!vault.isUnlocked || !vault.listHandles().includes(h)) return false;
        try {
          return vault.getSecretForNamespace(h, 'connector').length > 0;
        } catch {
          return false;
        }
      },
      getSecret: (h) => {
        if (!vault.isUnlocked || !vault.listHandles().includes(h)) return null;
        try {
          return vault.getSecretForNamespace(h, 'connector');
        } catch {
          return null;
        }
      },
      setSecret: (h, v) => vault.setSecret(h, v, { namespace: 'connector' }),
      deleteSecret: (h) => vault.deleteSecretForNamespace(h, 'connector'),
    };

    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite({ ttlSeconds: 180 });
    const paired = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'ADR-0102 Test',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const authHeaders = {
      authorization: `Bearer ${paired.deviceToken}`,
      'content-type': 'application/json',
    };

    const runnerRegistry = new RunnerRegistry({ db, dataDir });
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: { balanced: [], deep: [] },
    });
    const approvalGate = new ApprovalGate(db);
    const attentionGate = new AttentionGate(db);
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const wsHub = new RealtimeWsHub(db);
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);

    let boundPort = 0;
    const sameHostRunner = new SameHostRunnerManager({
      db,
      dataDir,
      runnerRegistry,
      getServerPort: () => boundPort,
      vaultCredentials: vaultPort,
      env: { ...process.env, PATH: '' },
    });
    const installer = new HostAgentInstaller({ dataDir });
    const loginManager = new HostAgentLoginManager({ dataDir, vaultCredentials: vaultPort });
    const detectHostAgents = createCachedHostAgentDetector(() =>
      detectHostExternalAgents({
        dataDir,
        env: { PATH: '' },
        hasVaultCredential: (id) => hasAnyHostAgentVaultCredential(id, vaultPort),
      }),
    );

    const { app, injectWebSocket } = createInteractionApp({
      db,
      auth,
      gateway,
      router,
      approvalGate,
      attentionGate,
      steward,
      projector,
      runStore,
      wsHub,
      dataDir,
      connectorPolicy: new ConnectorPolicyStore(db),
      preapprovalStore: new PreapprovalStore(db),
      runnerEnabled: true,
      runnerRegistry,
      allowInsecureLoopback: true,
      detectHostAgents,
      hostAgentInstaller: installer,
      hostAgentLogin: loginManager,
      sameHostRunner,
      clearHostAgentCredentials: () => {
        vault.deleteSecretForNamespace(
          hostAgentVaultHandle('codex', 'OPENAI_API_KEY'),
          'connector',
        );
      },
    });

    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    injectWebSocket(server);
    await new Promise<void>((resolveReady) => {
      if (server.listening) resolveReady();
      else server.once('listening', () => resolveReady());
    });
    const addr = server.address();
    boundPort = typeof addr === 'object' && addr ? addr.port : 0;
    expect(boundPort).toBeGreaterThan(0);

    try {
      // Unauthenticated requests to new routes MUST fail closed (401)
      const unauth = await app.request('/api/runner/local-host/status');
      expect(unauth.status).toBe(401);

      // Enable same-host runner via authenticated HTTP route
      const enableRes = await app.request('/api/runner/local-host/enable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      const enableText = await enableRes.text();
      expect(enableRes.status, enableText).toBe(200);
      expect(enableRes.headers.get('cache-control')).toContain('no-store');
      const enableBody = JSON.parse(enableText) as {
        ok: boolean;
        status: {
          enabled: boolean;
          running: boolean;
          online: boolean;
          device_id: string | null;
          profile_ids: string[];
          workspaces: string[];
        };
      };
      expect(enableBody.ok).toBe(true);
      expect(enableBody.status.enabled).toBe(true);
      expect(enableBody.status.running).toBe(true);
      expect(enableBody.status.online).toBe(true);
      expect(enableBody.status.device_id).toBeTruthy();
      expect(enableBody.status.profile_ids).toContain('codex');

      // Private config.json MUST exist with passthrough_env_vars names ONLY (ZERO raw secret values!)
      const configRaw = readFileSync(join(dataDir, 'local-runner', 'config.json'), 'utf8');
      expect(configRaw).toContain('OPENAI_API_KEY');
      expect(configRaw).not.toContain('sk-vault-only-secret-xyz');

      // GET /api/runner/devices reflects live online local_host and codex ACP profile
      const devicesRes = await app.request('/api/runner/devices', { headers: authHeaders });
      expect(devicesRes.status).toBe(200);
      const devicesBody = (await devicesRes.json()) as {
        local_host: { enabled: boolean; online: boolean; device_id: string | null } | null;
        external_profiles: Array<{ id: string; online: boolean }>;
      };
      expect(devicesBody.local_host?.enabled).toBe(true);
      expect(devicesBody.local_host?.online).toBe(true);
      expect(devicesBody.external_profiles.some((p) => p.id === 'codex' && p.online)).toBe(true);

      // Workspace guard rejects private local-runner directory, dataDir root, and symlinks
      const badWsRes = await app.request('/api/runner/local-host/enable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workspaces: [join(dataDir, 'local-runner')] }),
      });
      expect(badWsRes.status).toBe(403);

      const dataRootWsRes = await app.request('/api/runner/local-host/enable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workspaces: [dataDir] }),
      });
      expect(dataRootWsRes.status).toBe(403);

      // Internal <dataDir> directories (`data`, `host-agent-tools`, `memory`, `plugins`,
      // `external-workspaces` root, plus case-variant `External-Workspaces`) MUST ALL fail closed with 403.
      for (const rel of [
        'data',
        'host-agent-tools',
        'memory',
        'plugins',
        'external-workspaces',
        ...(process.platform === 'win32' ? ['External-Workspaces'] : []),
      ]) {
        const internalDir = join(dataDir, rel);
        mkdirSync(internalDir, { recursive: true });
        const res = await app.request('/api/runner/local-host/enable', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ workspaces: [internalDir] }),
        });
        expect(res.status, `expected 403 for internal dir ${rel}`).toBe(403);
      }

      // HTTP POST /api/runner/host-agents/:id/login/cancel accepts optional { session_id } with no-store
      const cancelHttpRes = await app.request('/api/runner/host-agents/codex/login/cancel', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ session_id: 'lgn_nonexistent' }),
      });
      expect(cancelHttpRes.status).toBe(200);
      expect(cancelHttpRes.headers.get('cache-control')).toContain('no-store');

      const symWs = join(dataDir, 'external-workspaces', 'sym-ws');
      const targetWs = makeTempDir('ailora-adr0102-symtarget-');
      tempDirs.push(targetWs);
      const dataSub = join(dataDir, 'data', 'nested');
      mkdirSync(dataSub, { recursive: true });
      const parentSymLink = join(dataDir, 'external-workspaces', 'sym-to-data');
      let symCreated = false;
      try {
        symlinkSync(targetWs, symWs, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkSync(
          join(dataDir, 'data'),
          parentSymLink,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        symCreated = true;
      } catch {
        // Unprivileged Windows environments without symlink support skip this check.
      }
      if (symCreated) {
        const symWsRes = await app.request('/api/runner/local-host/enable', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ workspaces: [symWs] }),
        });
        expect(symWsRes.status).toBe(403);
        // Symlinked parent component inside external-workspaces pointing to <dataDir>/data/nested
        const parentSymRes = await app.request('/api/runner/local-host/enable', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ workspaces: [join(parentSymLink, 'nested')] }),
        });
        expect(parentSymRes.status).toBe(403);
      }

      // Unknown agent IDs are rejected with 400
      const unknownAgentRes = await app.request('/api/runner/local-host/enable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ agents: ['not-a-real-agent'] }),
      });
      expect(unknownAgentRes.status).toBe(400);

      // Backup restore cleanly disables active SameHostRunnerManager (no zombie manifest/error)
      const exportRes = await app.request('/api/backup/export', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ format: 'zip' }),
      });
      expect(exportRes.status).toBe(200);
      const zipBytes = Buffer.from(await exportRes.arrayBuffer());
      const restoreRes = await app.request('/api/backup/restore', {
        method: 'POST',
        headers: {
          authorization: authHeaders.authorization,
          'content-type': 'application/zip',
        },
        body: zipBytes,
      });
      expect(restoreRes.status).toBe(200);
      const postRestoreStatus = sameHostRunner.getStatus();
      expect(postRestoreStatus.enabled).toBe(false);
      expect(postRestoreStatus.running).toBe(false);
      expect(postRestoreStatus.online).toBe(false);
      expect(postRestoreStatus.last_error).toBeNull();

      // Re-enable cleanly so we can also test explicit disable route
      const reEnableRes = await app.request('/api/runner/local-host/enable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(reEnableRes.status).toBe(200);

      // Clean disable stops child & revokes runner device
      const disableRes = await app.request('/api/runner/local-host/disable', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(disableRes.status).toBe(200);
      const disableBody = (await disableRes.json()) as {
        ok: boolean;
        status: { enabled: boolean; running: boolean; online: boolean; device_id: string | null };
      };
      expect(disableBody.status.enabled).toBe(false);
      expect(disableBody.status.running).toBe(false);
      expect(disableBody.status.online).toBe(false);

      // Failed re-pair persists enabled: false in manifest.json and records last_error
      const failPairDir = makeTempDir('ailora-adr0102-failpair-');
      tempDirs.push(failPairDir);
      const fakeFailCli = join(failPairDir, 'fail-runner-cli.mjs');
      writeFileSync(
        fakeFailCli,
        'process.stderr.write("simulated pair failure\\n"); process.exit(1);\n',
        'utf8',
      );
      const failLocalDir = join(failPairDir, 'local-runner');
      mkdirSync(failLocalDir, { recursive: true });
      writeFileSync(
        join(failLocalDir, 'manifest.json'),
        JSON.stringify({
          enabled: true,
          device_id: 'rdev_stale',
          display_name: 'Old Runner',
          workspaces: [],
          profile_ids: ['codex'],
        }),
        'utf8',
      );
      const failingRunner = new SameHostRunnerManager({
        db,
        dataDir: failPairDir,
        runnerRegistry,
        getServerPort: () => boundPort,
        runnerCliPath: fakeFailCli,
        env: { ...process.env, PATH: '' },
      });
      await expect(failingRunner.enable({})).rejects.toThrow(/simulated pair failure/);
      expect(failingRunner.getStatus().enabled).toBe(false);
      expect(failingRunner.getStatus().device_id).toBeNull();
      expect(failingRunner.getStatus().last_error).toContain('simulated pair failure');
      const persistedFailManifest = JSON.parse(
        readFileSync(join(failLocalDir, 'manifest.json'), 'utf8'),
      ) as { enabled: boolean; device_id: string | null };
      expect(persistedFailManifest.enabled).toBe(false);
      expect(persistedFailManifest.device_id).toBeNull();
      await failingRunner.shutdown();

      // Symlinked <dataDir> ancestor MUST still allow default workspace, while symlinked
      // `<dataDir>/external-workspaces` root pointing to `<dataDir>/data` MUST be rejected (403).
      const aliasParent = makeTempDir('ailora-adr0102-alias-');
      tempDirs.push(aliasParent);
      const realNestedData = join(aliasParent, 'real-data');
      mkdirSync(join(realNestedData, 'data', 'sub'), { recursive: true });
      const aliasDataLink = join(aliasParent, 'alias-data');
      const symExtDataDir = makeTempDir('ailora-adr0102-symext-');
      tempDirs.push(symExtDataDir);
      mkdirSync(join(symExtDataDir, 'data', 'sub'), { recursive: true });
      let aliasLinkCreated = false;
      try {
        symlinkSync(
          realNestedData,
          aliasDataLink,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        symlinkSync(
          join(symExtDataDir, 'data'),
          join(symExtDataDir, 'external-workspaces'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        aliasLinkCreated = true;
      } catch {
        // Unprivileged Windows environments without symlink/junction support skip this check.
      }
      if (aliasLinkCreated) {
        const aliasFailCli = join(aliasParent, 'noop-fail.mjs');
        writeFileSync(
          aliasFailCli,
          'process.stderr.write("reached-pair-step\\n"); process.exit(1);\n',
          'utf8',
        );
        const aliasRunner = new SameHostRunnerManager({
          db,
          dataDir: aliasDataLink,
          runnerRegistry,
          getServerPort: () => boundPort,
          runnerCliPath: aliasFailCli,
          env: { ...process.env, PATH: '' },
        });
        // Reaching the pair step proves defaultWorkspace validation SUCCEEDED under symlinked dataDir
        await expect(aliasRunner.enable({})).rejects.toThrow(/reached-pair-step/);
        await aliasRunner.shutdown();

        const symExtRunner = new SameHostRunnerManager({
          db,
          dataDir: symExtDataDir,
          runnerRegistry,
          getServerPort: () => boundPort,
          runnerCliPath: aliasFailCli,
          env: { ...process.env, PATH: '' },
        });
        await expect(
          symExtRunner.enable({ workspaces: [join(symExtDataDir, 'external-workspaces', 'sub')] }),
        ).rejects.toThrow(/symlink/);
        // Default enable MUST also reject AND must NOT create <target>/default through the symlink
        await expect(symExtRunner.enable({})).rejects.toThrow(/symlink/);
        expect(existsSync(join(symExtDataDir, 'data', 'default'))).toBe(false);
        await symExtRunner.shutdown();
      }

      // Day-0 reset with keep_vault=true removes external-workspaces while keeping ext_agent_* vault keys
      const extWorkspacesDir = join(dataDir, 'external-workspaces');
      mkdirSync(join(extWorkspacesDir, 'default'), { recursive: true });
      writeFileSync(join(extWorkspacesDir, 'default', 'scratch.txt'), 'temp', 'utf8');
      const resetRes = await app.request('/api/system/reset', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ confirm: 'RESET', keep_vault: true }),
      });
      expect(resetRes.status).toBe(200);
      expect(existsSync(extWorkspacesDir)).toBe(false);
      expect(vault.listHandles()).toContain(hostAgentVaultHandle('codex', 'OPENAI_API_KEY'));

      // Day-0 reset with keep_vault=false clears ext_agent_* credentials via clearHostAgentCredentials
      const invite2 = auth.createPairingInvite({ ttlSeconds: 180 });
      const paired2 = auth.redeemPairingInvite({
        inviteId: invite2.invite_id,
        oneTimeSecret: invite2.one_time_secret,
        deviceName: 'ADR-0102 Reset Test 2',
        platform: 'web',
        clientIp: '127.0.0.1',
      });
      const resetRes2 = await app.request('/api/system/reset', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${paired2.deviceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm: 'RESET', keep_vault: false }),
      });
      expect(resetRes2.status).toBe(200);
      expect(vault.listHandles()).not.toContain(hostAgentVaultHandle('codex', 'OPENAI_API_KEY'));
    } finally {
      await loginManager.shutdown();
      await installer.shutdown();
      await sameHostRunner.shutdown();
      await runnerRegistry.shutdown();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      db.close();
    }
  });

  it('ADR-0102 R5: api_key login sessions expire via TTL timer', async () => {
    vi.useFakeTimers();
    try {
      const dataDir = makeTempDir('ailora-adr0102-ttl-');
      tempDirs.push(dataDir);
      const manager = new HostAgentLoginManager({ dataDir, sessionTtlMs: 10_000 });
      const started = await manager.startLogin('claude-code', { mode: 'api_key' });
      expect(started.status).toBe('awaiting_code');
      await vi.advanceTimersByTimeAsync(10_500);
      expect(manager.getStatus('claude-code')?.status).toBe('failed');
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});
