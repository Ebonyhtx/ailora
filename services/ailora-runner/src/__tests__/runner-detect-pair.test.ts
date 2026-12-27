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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiloraError, RUNNER_PROTOCOL_VERSION, buildRunnerPairCommand } from '@ailora/protocol';
import {
  detectInstalledExternalAgents,
  detectedAgentsToRunnerProfiles,
  extractSafeNodeScriptFromCmdShim,
  normalizeRunnerServerUrl,
  parseVersionLine,
  resolveExecutableOnPath,
} from '../detect.js';
import { isDirectRunnerCliInvocation, parseRunnerCliArgs, runPairCommand } from '../cli.js';
import { pathToFileURL } from 'node:url';
import {
  buildProfileChildEnv,
  buildSanitizedChildEnv,
  loadRunnerConfigFile,
  loadRunnerState,
  managedAgentEnvVarKey,
} from '../config.js';

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ADR-0099 ailora-runner CLI detection and zero-JSON pairing', () => {
  it('parses ANSI-free version lines and formats one-command pairing strings cleanly', () => {
    const esc = String.fromCharCode(27);
    expect(parseVersionLine(`${esc}[32mclaude-code 1.2.3${esc}[0m\nmore`, '')).toBe(
      'claude-code 1.2.3',
    );
    expect(parseVersionLine('', '  ')).toBeNull();
    expect(
      buildRunnerPairCommand({
        publicOrigin: 'https://ailora.example/',
        pairingCode: 'a'.repeat(40),
      }),
    ).toBe(
      `ailora-runner pair --server "wss://ailora.example" --code "${'a'.repeat(40)}" --workspace "<workspace-root>"`,
    );
    expect(
      buildRunnerPairCommand({
        publicOrigin: 'http://[::1]:8080',
        pairingCode: 'b'.repeat(40),
        allowInsecureLoopback: true,
        workspacePlaceholder: 'C:\\work\\proj\\',
      }),
    ).toBe(
      `ailora-runner pair --server "ws://[::1]:8080" --code "${'b'.repeat(40)}" --workspace "C:\\\\work\\\\proj" --allow-insecure-loopback`,
    );
    expect(
      buildRunnerPairCommand({
        publicOrigin: 'not a valid url\nrm -rf /',
        pairingCode: 'code\n$(whoami)',
        workspacePlaceholder: '/work/"$HOME"\n',
      }),
    ).toBe(
      'ailora-runner pair --server "wss://ailora.example" --code "code\\$(whoami)" --workspace "/work/\\"\\$HOME\\""',
    );
  });

  it('safely resolves Windows npm .cmd shims to local JS entrypoints and refuses path escapes', () => {
    const binDir = makeTemp('ailora-shim-');
    const jsDir = join(binDir, 'node_modules', '@example', 'cli');
    mkdirSync(jsDir, { recursive: true });
    const jsEntry = join(jsDir, 'index.js');
    writeFileSync(jsEntry, 'console.log("1.0.0");\n', 'utf8');
    const goodCmd = join(binDir, 'gemini.cmd');
    writeFileSync(
      goodCmd,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@example\\cli\\index.js" %*\r\n',
      'utf8',
    );
    expect(extractSafeNodeScriptFromCmdShim(goodCmd)).toBe(jsEntry);

    const escapeCmd = join(binDir, 'evil.cmd');
    writeFileSync(escapeCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\..\\outside.js" %*\r\n', 'utf8');
    // Sibling .ps1 and .js files in Windows PATHEXT must never be treated as shell:false PE binaries.
    writeFileSync(join(binDir, 'evil.ps1'), 'Write-Host "ps1"\n', 'utf8');
    writeFileSync(join(binDir, 'evil.js'), 'console.log("js")\n', 'utf8');
    expect(extractSafeNodeScriptFromCmdShim(escapeCmd, 'win32')).toBeNull();
    // Unlaunchable/rejected .cmd shims must never be returned as launchable executables.
    expect(
      resolveExecutableOnPath('evil', {
        env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1' },
        platform: 'win32',
      }),
    ).toBeNull();

    // Symlink inside shimDir pointing to an outside JS file must also be rejected.
    const outsideDir = makeTemp('ailora-shim-outside-');
    const outsideJs = join(outsideDir, 'outside.js');
    writeFileSync(outsideJs, 'console.log("pwned");\n', 'utf8');
    const linkTarget = join(jsDir, 'linked.js');
    try {
      symlinkSync(outsideJs, linkTarget);
      const symCmd = join(binDir, 'sym.cmd');
      writeFileSync(
        symCmd,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@example\\cli\\linked.js" %*\r\n',
        'utf8',
      );
      expect(extractSafeNodeScriptFromCmdShim(symCmd, 'win32')).toBeNull();
    } catch {
      // Unprivileged Windows environments without symlink permission skip symlink creation.
    }

    const resolved = resolveExecutableOnPath('gemini', {
      env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
      platform: 'win32',
    });
    expect(resolved?.execCommand).toBe(process.execPath);
    expect(resolved?.execPrefixArgs).toEqual([jsEntry]);

    // Official Windows npm.cmd (SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js")
    const npmBinDir = join(binDir, 'node_modules', 'npm', 'bin');
    mkdirSync(npmBinDir, { recursive: true });
    const npmCliJs = join(npmBinDir, 'npm-cli.js');
    writeFileSync(npmCliJs, 'console.log("10.0.0");\n', 'utf8');
    const npmCmd = join(binDir, 'npm.cmd');
    writeFileSync(
      npmCmd,
      '@ECHO off\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n',
      'utf8',
    );
    expect(extractSafeNodeScriptFromCmdShim(npmCmd, 'win32')).toBe(npmCliJs);

    // Local prefix `node_modules/.bin/<cli>.cmd` referencing sibling `..\@openai\codex\bin\codex.js`
    const prefixRoot = makeTemp('ailora-prefix-shim-');
    const dotBin = join(prefixRoot, 'node_modules', '.bin');
    const codexJsDir = join(prefixRoot, 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(dotBin, { recursive: true });
    mkdirSync(codexJsDir, { recursive: true });
    const codexJs = join(codexJsDir, 'codex.js');
    writeFileSync(codexJs, 'console.log("0.9.1");\n', 'utf8');
    const codexCmd = join(dotBin, 'codex.cmd');
    writeFileSync(
      codexCmd,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
    expect(extractSafeNodeScriptFromCmdShim(codexCmd, 'win32')).toBe(codexJs);

    // pnpm/yarn `%~dp0\...` (no trailing %) wrapper MUST also unwrap cleanly.
    const tildeCmd = join(dotBin, 'codex-tilde.cmd');
    writeFileSync(
      tildeCmd,
      '@ECHO off\r\n"%_prog%"  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
    expect(extractSafeNodeScriptFromCmdShim(tildeCmd, 'win32')).toBe(codexJs);

    // Escaping outside the enclosing `node_modules` tree from `.bin` MUST still be rejected.
    writeFileSync(join(prefixRoot, 'escape.js'), 'console.log("escape");\n', 'utf8');
    const escapeBinCmd = join(dotBin, 'escape.cmd');
    writeFileSync(escapeBinCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\..\\..\\escape.js" %*\r\n', 'utf8');
    expect(extractSafeNodeScriptFromCmdShim(escapeBinCmd, 'win32')).toBeNull();
  });

  it('detects ready, needs_bridge, and not_installed CLIs credential-free without leaking env secrets', async () => {
    const binDir = makeTemp('ailora-detect-bin-');
    const makeBin = (name: string): string => {
      const target = join(binDir, process.platform === 'win32' ? `${name}.exe` : name);
      writeFileSync(target, '#!/bin/sh\necho ok\n', 'utf8');
      if (process.platform !== 'win32') chmodSync(target, 0o755);
      return target;
    };
    makeBin('claude');
    makeBin('gemini');
    makeBin('opencode');

    const observedEnvKeys = new Set<string>();
    const results = await detectInstalledExternalAgents({
      env: {
        PATH: binDir,
        PATHEXT: '.EXE;.CMD',
        SECRET_API_KEY: 'must-not-leak',
        AILORA_MASTER_KEY: 'must-not-leak',
      },
      platform: process.platform,
      probeCommand: async (command, args, opts) => {
        for (const k of Object.keys(opts.env)) observedEnvKeys.add(k);
        if (args.includes('--help') && command.toLowerCase().includes('gemini')) {
          return {
            ok: true,
            stdout: 'Usage: gemini [options]\n  --acp  Run in ACP mode\n',
            stderr: '',
          };
        }
        return { ok: true, stdout: '2.4.0\n', stderr: '' };
      },
    });

    expect(observedEnvKeys.has('SECRET_API_KEY')).toBe(false);
    expect(observedEnvKeys.has('AILORA_MASTER_KEY')).toBe(false);

    const byId = new Map(results.map((r) => [r.agent.id, r]));
    expect(byId.get('claude-code')?.agent.status).toBe('needs_bridge');
    expect(byId.get('claude-code')?.agent.base_installed).toBe(true);
    expect(byId.get('claude-code')?.agent.bridge_install_command).toContain(
      '@agentclientprotocol/claude-agent-acp',
    );
    expect(byId.get('gemini')?.agent.status).toBe('ready');
    expect(byId.get('gemini')?.agent.acp_args).toEqual(['--acp']);
    expect(byId.get('gemini')?.agent.version).toBe('2.4.0');
    expect(byId.get('opencode')?.agent.status).toBe('ready');
    expect(byId.get('opencode')?.agent.acp_args).toEqual(['acp']);
    expect(byId.get('codex')?.agent.status).toBe('not_installed');

    const profiles = detectedAgentsToRunnerProfiles(results, { defaultWorkspace: '/tmp/ws' });
    expect(profiles.map((p) => p.id)).toEqual(['gemini', 'opencode']);
    const filtered = detectedAgentsToRunnerProfiles(results, { filterAgentIds: ['opencode'] });
    expect(filtered.map((p) => p.id)).toEqual(['opencode']);
  });

  it('parses CLI arguments for detect, pair, start, and legacy --config', () => {
    expect(parseRunnerCliArgs(['detect', '--json'])).toEqual({ command: 'detect', json: true });
    expect(
      parseRunnerCliArgs([
        'pair',
        '--server',
        'https://ailora.example',
        '--code',
        'c'.repeat(40),
        '--workspace',
        '/work/a',
        '--workspace=/work/b',
        '--name',
        'Dev Box',
        '--agent',
        'gemini,opencode',
        '--no-start',
      ]),
    ).toMatchObject({
      command: 'pair',
      serverUrl: 'https://ailora.example',
      pairingCode: 'c'.repeat(40),
      workspaces: ['/work/a', '/work/b'],
      displayName: 'Dev Box',
      agents: ['gemini', 'opencode'],
      noStart: true,
    });
    expect(parseRunnerCliArgs(['--config', './runner.json'])).toEqual({
      command: 'start',
      configPath: './runner.json',
    });
    expect(() => parseRunnerCliArgs(['pair', '--server', 'https://ailora.example'])).toThrowError(
      AiloraError,
    );
    expect(() =>
      parseRunnerCliArgs([
        'pair',
        '--server',
        'https://ailora.example',
        '--code',
        'c'.repeat(40),
        '--workspace=',
      ]),
    ).toThrowError(AiloraError);
    expect(normalizeRunnerServerUrl('https://ailora.example/')).toBe('wss://ailora.example');
  });

  it('pairs via runPairCommand without writing the consumed pairing_code into config.json', async () => {
    const root = makeTemp('ailora-pair-');
    const homeDir = join(root, 'home');
    const workspaceDir = join(root, 'workspace');
    const binDir = join(root, 'bin');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const binPath = join(binDir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    writeFileSync(binPath, '#!/bin/sh\necho 1.0.0\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(binPath, 0o755);

    const pairingCode = 'p'.repeat(48);
    const issuedToken = `arn_${'t'.repeat(48)}`;
    const configPath = join(root, 'runner.config.json');
    const statePath = join(root, 'runner.state.json');

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://ailora.example/api/runner/pairing/redeem');
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        pairing_code: string;
        profiles: Array<{ id: string }>;
      };
      expect(body.pairing_code).toBe(pairingCode);
      expect(body.profiles.map((p) => p.id)).toEqual(['opencode']);
      return new Response(
        JSON.stringify({
          device_id: 'rnr_dev_1',
          device_token: issuedToken,
          paired_at: '2026-12-27T04:00:00.000Z',
          server_protocol_version: RUNNER_PROTOCOL_VERSION,
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await runPairCommand({
      serverUrl: 'https://ailora.example',
      pairingCode,
      workspaces: [workspaceDir],
      displayName: 'Laptop',
      configPath,
      statePath,
      homeDir,
      detectOptions: {
        env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
        platform: process.platform,
        probeCommand: async () => ({ ok: true, stdout: 'opencode 1.4.2', stderr: '' }),
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.state.device_id).toBe('rnr_dev_1');
    expect(existsSync(configPath)).toBe(true);
    const persistedRaw = readFileSync(configPath, 'utf8');
    expect(persistedRaw).not.toContain(pairingCode);
    expect(persistedRaw).not.toContain(issuedToken);

    const reloaded = loadRunnerConfigFile(configPath, { homeDir });
    expect(reloaded.serverUrl).toBe('wss://ailora.example');
    expect(reloaded.profiles.map((p) => p.id)).toEqual(['opencode']);
    const savedState = loadRunnerState(statePath);
    expect(savedState?.device_token).toBe(issuedToken);

    // Refuses config_path inside an allowed workspace BEFORE calling fetch / burning pairing code.
    const fetchBeforeRefusal = fetchMock.mock.calls.length;
    await expect(
      runPairCommand({
        serverUrl: 'https://ailora.example',
        pairingCode,
        workspaces: [workspaceDir],
        configPath: join(workspaceDir, 'runner.config.json'),
        statePath,
        homeDir,
        detectOptions: {
          env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
          platform: process.platform,
          probeCommand: async () => ({ ok: true, stdout: 'opencode 1.4.2', stderr: '' }),
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/config_path must not be inside an allowed workspace/);
    expect(fetchMock.mock.calls.length).toBe(fetchBeforeRefusal);

    // Refuses empty workspace strings and config_path === state_path BEFORE calling fetch.
    await expect(
      runPairCommand({
        serverUrl: 'https://ailora.example',
        pairingCode,
        workspaces: ['   '],
        configPath,
        statePath,
        homeDir,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/non-empty directory/);
    await expect(
      runPairCommand({
        serverUrl: 'https://ailora.example',
        pairingCode,
        workspaces: [workspaceDir],
        configPath: statePath,
        statePath,
        homeDir,
        detectOptions: {
          env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
          platform: process.platform,
          probeCommand: async () => ({ ok: true, stdout: 'opencode 1.4.2', stderr: '' }),
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/config_path and state_path must be distinct/);
    expect(fetchMock.mock.calls.length).toBe(fetchBeforeRefusal);

    // Refuses symlinked-parent alias collisions (e.g. /var vs /private/var) BEFORE calling fetch.
    const realStateDir = join(root, 'real-state-dir');
    const aliasStateDir = join(root, 'alias-state-dir');
    mkdirSync(realStateDir, { recursive: true });
    let aliasCreated = false;
    try {
      symlinkSync(realStateDir, aliasStateDir, process.platform === 'win32' ? 'junction' : 'dir');
      aliasCreated = true;
    } catch {
      // Unprivileged environments without symlink/junction support skip the OS-alias assertion.
    }
    if (aliasCreated) {
      await expect(
        runPairCommand({
          serverUrl: 'https://ailora.example',
          pairingCode,
          workspaces: [workspaceDir],
          configPath: join(aliasStateDir, 'shared.json'),
          statePath: join(realStateDir, 'shared.json'),
          homeDir,
          detectOptions: {
            env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
            platform: process.platform,
            probeCommand: async () => ({ ok: true, stdout: 'opencode 1.4.2', stderr: '' }),
          },
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
      ).rejects.toThrowError(/config_path and state_path must be distinct/);
      expect(fetchMock.mock.calls.length).toBe(fetchBeforeRefusal);
    }

    // Fails closed with ERR_AGENT_NOT_FOUND when no ready ACP CLI exists.
    await expect(
      runPairCommand({
        serverUrl: 'https://ailora.example',
        pairingCode,
        workspaces: [workspaceDir],
        homeDir,
        detectOptions: { env: { PATH: join(root, 'empty-bin') }, platform: process.platform },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrowError(/No ready ACP coding CLI/);
  });

  it('detects direct CLI invocation across symlinked bin shims and Windows drive casing', () => {
    const root = makeTemp('ailora-cli-entry-');
    const distDir = join(root, 'dist');
    const binDir = join(root, 'bin');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const realCli = join(distDir, 'cli.js');
    writeFileSync(realCli, '#!/usr/bin/env node\n', 'utf8');
    const metaUrl = pathToFileURL(realCli).href;

    expect(isDirectRunnerCliInvocation(metaUrl, realCli)).toBe(true);
    expect(isDirectRunnerCliInvocation(metaUrl, undefined)).toBe(false);
    expect(isDirectRunnerCliInvocation(metaUrl, join(distDir, 'other.js'))).toBe(false);

    if (process.platform === 'win32' && /^[A-Za-z]:/.test(realCli)) {
      const flipped =
        (realCli[0] === realCli[0]!.toUpperCase()
          ? realCli[0]!.toLowerCase()
          : realCli[0]!.toUpperCase()) + realCli.slice(1);
      expect(isDirectRunnerCliInvocation(metaUrl, flipped, 'win32')).toBe(true);
    }

    const binLink = join(binDir, 'ailora-runner');
    let linked = false;
    try {
      symlinkSync(realCli, binLink);
      linked = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; test directory junction.
      const aliasDist = join(root, 'alias-dist');
      try {
        symlinkSync(distDir, aliasDist, 'junction');
        expect(isDirectRunnerCliInvocation(metaUrl, join(aliasDist, 'cli.js'))).toBe(true);
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (linked && existsSync(binLink)) {
      expect(isDirectRunnerCliInvocation(metaUrl, binLink)).toBe(true);
    }
  });

  it('ADR-0102: buildProfileChildEnv forwards only allowlisted per-profile provider keys without leaking sibling or server secrets', () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: tmpdir(),
      ANTHROPIC_API_KEY: 'sk-ant-test-only',
      OPENAI_API_KEY: 'sk-openai-test-only',
      AILORA_MASTER_KEY: 'super-secret-master-key',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
    };
    const base = buildSanitizedChildEnv(parentEnv);
    expect(base['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(base['AILORA_MASTER_KEY']).toBeUndefined();

    const claudeEnv = buildProfileChildEnv(base, parentEnv, ['ANTHROPIC_API_KEY']);
    expect(claudeEnv['ANTHROPIC_API_KEY']).toBe('sk-ant-test-only');
    expect(claudeEnv['OPENAI_API_KEY']).toBeUndefined();
    expect(claudeEnv['AILORA_MASTER_KEY']).toBeUndefined();
    expect(claudeEnv['AWS_SECRET_ACCESS_KEY']).toBeUndefined();

    const emptyEnv = buildProfileChildEnv(base, parentEnv, []);
    expect(emptyEnv['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(emptyEnv['OPENAI_API_KEY']).toBeUndefined();

    // Managed same-host mode isolates secrets strictly by profileId and ignores flat parent env keys.
    const managedParentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: tmpdir(),
      AILORA_MANAGED_RUNNER: '1',
      ANTHROPIC_API_KEY: 'flat-host-key-must-be-ignored',
      OPENAI_API_KEY: 'flat-openai-key-must-be-ignored',
      [managedAgentEnvVarKey('claude-code', 'ANTHROPIC_API_KEY')]: 'vault-claude-only',
      [managedAgentEnvVarKey('codex', 'OPENAI_API_KEY')]: 'vault-codex-only',
    };
    const managedBase = buildSanitizedChildEnv(managedParentEnv);
    const managedClaude = buildProfileChildEnv(
      managedBase,
      managedParentEnv,
      ['ANTHROPIC_API_KEY'],
      'claude-code',
    );
    expect(managedClaude['ANTHROPIC_API_KEY']).toBe('vault-claude-only');
    expect(managedClaude['OPENAI_API_KEY']).toBeUndefined();

    // Sibling profile (opencode) asking for ANTHROPIC_API_KEY must NOT receive claude-code's or flat key.
    const managedOpencode = buildProfileChildEnv(
      managedBase,
      managedParentEnv,
      ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      'opencode',
    );
    expect(managedOpencode['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(managedOpencode['OPENAI_API_KEY']).toBeUndefined();
  });
});
