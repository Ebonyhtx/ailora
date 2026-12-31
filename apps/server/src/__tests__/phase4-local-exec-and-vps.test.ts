import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stripInlineMarkdownForPlainTitle, type BrokerExecInput } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import {
  LocalWorkspaceExecClient,
  SandboxStatusProbe,
  createPinnedMcpHttpClient,
  resolveHostHttpProxyUrl,
  startLocalBrowserSsrfProxy,
} from '../capabilities/index.js';
import { resolveLocalBrowserExecutable } from '../capabilities/local-browser-driver.js';
import { parseCliArgs, resolvePairCommandConfig } from '../cli.js';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { loadServerConfig } from '../config/env.js';
import { sandboxShellCommand } from '../config/workspace-fs.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { BundlePreviewService } from '../interaction/bundle-preview.js';
import { formatRuntimeCapabilitiesLine } from '../interaction/agent-core.js';
import { deriveDelegatedTitle } from '../interaction/tool-helpers.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe('Phase 4 (ADR-0096): LocalWorkspaceExecClient, plain-title sanitization, MCP loopback & VPS remote access', () => {
  it('strips inline and truncated Markdown from plain titles while preserving CJK underscores, dunder names, math, and snake_case', () => {
    expect(stripInlineMarkdownForPlainTitle('为 cake 制作一个**单文件 HTML** 三维游戏')).toBe(
      '为 cake 制作一个单文件 HTML 三维游戏',
    );
    expect(stripInlineMarkdownForPlainTitle('为 cake 制作一个**单文')).toBe('为 cake 制作一个单文');
    expect(
      stripInlineMarkdownForPlainTitle('### `three.js` 场景 [demo](https://example.com) foo_bar'),
    ).toBe('three.js 场景 demo foo_bar');
    // Major-6 regressions: protect CJK underscore filenames, Python dunder names, and multiplication
    expect(stripInlineMarkdownForPlainTitle('测试_文件_名称')).toBe('测试_文件_名称');
    expect(stripInlineMarkdownForPlainTitle('报告_2026_终稿.pdf')).toBe('报告_2026_终稿.pdf');
    expect(stripInlineMarkdownForPlainTitle('编辑 __init__.py 和 foo__bar.ts')).toBe(
      '编辑 __init__.py 和 foo__bar.ts',
    );
    expect(stripInlineMarkdownForPlainTitle('计算 2 * 3 * 4 的结果')).toBe('计算 2 * 3 * 4 的结果');
    expect(stripInlineMarkdownForPlainTitle('这是 *斜体* 和 _emph_ 标题')).toBe(
      '这是 斜体 和 emph 标题',
    );
    expect(
      deriveDelegatedTitle('帮我做一个**单文件 HTML**三维小游戏，依赖 `three.js`'),
    ).not.toMatch(/\*\*|`/);
  });

  it('executes real shell & clean-room mount commands via LocalWorkspaceExecClient with env stripping, SSRF proxy, and honest local_process status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-local-exec-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const approvalGate = new ApprovalGate(db);
    const preapprovalStore = new PreapprovalStore(db);
    const connectorPolicy = new ConnectorPolicyStore(db);

    const client = new LocalWorkspaceExecClient({
      dataDir: dir,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: {
        ...process.env,
        AILORA_MASTER_KEY: 'a'.repeat(64),
        OPENAI_API_KEY: 'sk-must-never-leak-to-local-exec',
      },
    });
    cleanups.push(() => client.shutdown());

    // 1. Honest SandboxStatusProbe status (sandbox_ready=true, execution_mode=local_process, docker_ready=false)
    const probe = new SandboxStatusProbe(client, { intervalMs: 0 });
    const status = await probe.refresh();
    expect(status.sandbox_ready).toBe(true);
    expect(status.execution_mode).toBe('local_process');
    expect(status.docker_ready).toBe(false);
    expect(status.build_profile?.enabled).toBe(true);
    const capLine = formatRuntimeCapabilitiesLine(status);
    expect(capLine).toContain('sandbox=ready (local_process)');
    expect(capLine).toContain('build_network=enabled');

    // 2. Real one-shot execution: strips host secrets, forbids dangerous env_safe overrides, injects UTF-8 & proxy on build
    const runId = 'run_local_test_1';
    const wsSubdir = `tasks/${runId}`;
    const res = await client.execJob(
      {
        job_id: 'job_env_check',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: sandboxShellCommand(
          'node -e "console.log(JSON.stringify({ok:true,master:process.env.AILORA_MASTER_KEY||null,openai:process.env.OPENAI_API_KEY||null,utf8:process.env.PYTHONUTF8,proxy:process.env.HTTPS_PROXY||null,noProxy:process.env.NO_PROXY,appData:process.env.APPDATA||null,localAppData:process.env.LOCALAPPDATA||null,homePath:process.env.HOMEPATH||null,nodeOpts:process.env.NODE_OPTIONS||null,tlsReject:process.env.NODE_TLS_REJECT_UNAUTHORIZED||null}))"',
        ),
        env_safe: {
          NODE_OPTIONS: '--require=/evil.js',
          NODE_TLS_REJECT_UNAUTHORIZED: '0',
          AILORA_FAKE: 'blocked',
          SAFE_USER_VAR: 'kept',
        },
        timeout_ms: 20_000,
        workspace_subdir: wsSubdir,
        network_profile: 'build',
        sandbox_profile: 'build',
      } satisfies BrokerExecInput,
      {
        use_case: 'worker_build_run',
        risk_tier: 'low',
        impact_summary: 'Test local build execution',
        actor: 'test',
      },
    );
    expect(res.exit_code).toBe(0);
    expect(res.timed_out).toBe(false);
    const parsedOut = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(parsedOut['ok']).toBe(true);
    expect(parsedOut['master']).toBeNull();
    expect(parsedOut['openai']).toBeNull();
    expect(parsedOut['utf8']).toBe('1');
    expect(String(parsedOut['proxy'])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // BLOCK-2: NO_PROXY must be empty so loopback services never bypass the SSRF proxy.
    expect(parsedOut['noProxy']).toBe('');
    expect(parsedOut['nodeOpts']).toBeNull();
    expect(parsedOut['tlsReject']).toBeNull();
    if (process.platform === 'win32') {
      expect(String(parsedOut['appData'])).toContain('local-exec-home');
      expect(String(parsedOut['localAppData'])).toContain('local-exec-home');
      expect(String(parsedOut['homePath'])).toContain('local-exec-home');
      // BLOCK-5: filterChildEnv preserves Windows `Path` on plain-object baseEnv copies.
      expect(buildWorkerChildEnv({ Path: 'C:\\Windows\\System32' })['PATH']).toBe(
        'C:\\Windows\\System32',
      );
    } else {
      expect(parsedOut['homePath']).toBeNull();
    }

    // 3. Clean-room mounts (/evidence script + AILORA_ARTIFACT_DIR / AILORA_EVIDENCE_DIR)
    const artifactSubdir = `tasks/${runId}/artifact`;
    const evidenceSubdir = `tasks/${runId}-evidence`;
    mkdirSync(join(dir, artifactSubdir), { recursive: true });
    mkdirSync(join(dir, evidenceSubdir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, evidenceSubdir, 'logs'), { recursive: true });
    writeFileSync(join(dir, artifactSubdir, 'hello.txt'), 'artifact-ok', 'utf8');
    writeFileSync(
      join(dir, evidenceSubdir, 'scripts', 'ev1.sh'),
      [
        '#!/bin/sh',
        'set -e',
        'a="${AILORA_ARTIFACT_DIR:-/artifact}"',
        'e="${AILORA_EVIDENCE_DIR:-/evidence}"',
        'cat "$a/hello.txt" > "$e/logs/out.txt"',
      ].join('\n'),
      'utf8',
    );
    const evRes = await client.execJob(
      {
        job_id: 'job_ev_mount',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: ['/bin/sh', '/evidence/scripts/ev1.sh'],
        env_safe: {},
        timeout_ms: 20_000,
        workspace_subdir: wsSubdir,
        mounts: { artifact_subdir: artifactSubdir, evidence_subdir: evidenceSubdir },
        network_profile: 'none',
        clean_room: true,
      },
      {
        use_case: 'worker_acceptance_check',
        risk_tier: 'low',
        impact_summary: 'Clean-room local mount test',
        actor: 'evaluator:clean-room',
      },
    );
    expect(evRes.exit_code).toBe(0);
    expect(readFileSync(join(dir, evidenceSubdir, 'logs', 'out.txt'), 'utf8').trim()).toBe(
      'artifact-ok',
    );
    // BLOCK-5: frozen artifact_subdir must never get sibling -home / -evidence pollution.
    expect(existsSync(join(dir, `${artifactSubdir}-home`))).toBe(false);
    expect(existsSync(join(dir, `${artifactSubdir}-evidence`))).toBe(false);

    // ADR-0122: plugin_mount works securely in zero-Docker LocalWorkspaceExecClient with
    // containment validation, isolated read-only plugin root view, and writable plugin-data dir.
    const demoPluginDir = join(dir, 'workspace', 'plugins', 'demo');
    mkdirSync(demoPluginDir, { recursive: true });
    writeFileSync(join(demoPluginDir, 'plugin.json'), '{"name":"demo"}', 'utf8');
    writeFileSync(join(demoPluginDir, 'helper.txt'), 'canonical-plugin-data', 'utf8');

    const pluginMountRes = await client.execJob(
      {
        job_id: 'job_plugin_mount_ok',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: [
          process.execPath,
          '-e',
          [
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            'const root = process.env.AILORA_PLUGIN_ROOT;',
            'const data = process.env.AILORA_PLUGIN_DATA;',
            'const read = fs.readFileSync(path.join(root, "helper.txt"), "utf8");',
            'let roBlocked = false;',
            'try { fs.writeFileSync(path.join(root, "helper.txt"), "tampered"); } catch { roBlocked = true; }',
            'fs.writeFileSync(path.join(data, "state.txt"), "persisted-ok");',
            'console.log(JSON.stringify({ read, roBlocked, quota: process.env.AILORA_PLUGIN_DATA_QUOTA_MB }));',
          ].join(' '),
        ],
        env_safe: {},
        timeout_ms: 15_000,
        workspace_subdir: wsSubdir,
        network_profile: 'none',
        plugin_mount: { name: 'demo', data_quota_mb: 16 },
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary: 'Plugin mount local read-only isolation test',
        actor: 'test',
      },
    );
    expect(pluginMountRes.exit_code).toBe(0);
    const pluginOut = JSON.parse(pluginMountRes.stdout.trim()) as {
      read: string;
      roBlocked: boolean;
      quota: string;
    };
    expect(pluginOut.read).toBe('canonical-plugin-data');
    expect(pluginOut.roBlocked).toBe(true);
    expect(pluginOut.quota).toBe('16');
    // Canonical plugin snapshot on disk is untouched; plugin-data persisted.
    expect(readFileSync(join(demoPluginDir, 'helper.txt'), 'utf8')).toBe('canonical-plugin-data');
    expect(readFileSync(join(dir, 'workspace', 'plugin-data', 'demo', 'state.txt'), 'utf8')).toBe(
      'persisted-ok',
    );

    // Missing plugin or clean_room + plugin_mount still fail closed.
    await expect(
      client.execJob(
        {
          job_id: 'job_plugin_missing',
          run_id: runId,
          image: 'ailora-sandbox:local',
          command: ['/bin/sh', '-c', 'echo hi'],
          env_safe: {},
          timeout_ms: 10_000,
          workspace_subdir: wsSubdir,
          network_profile: 'none',
          plugin_mount: { name: 'does-not-exist', data_quota_mb: 16 },
        },
        {
          use_case: 'worker_shell_exec',
          risk_tier: 'low',
          impact_summary: 'Missing plugin mount test',
          actor: 'test',
        },
      ),
    ).rejects.toMatchObject({ code: 'ERR_SANDBOX_PATH_VIOLATION' });

    await expect(
      client.execJob(
        {
          job_id: 'job_plugin_clean_room_fail',
          run_id: runId,
          image: 'ailora-sandbox:local',
          command: ['/bin/sh', '-c', 'echo hi'],
          env_safe: {},
          timeout_ms: 10_000,
          workspace_subdir: wsSubdir,
          mounts: { artifact_subdir: artifactSubdir },
          network_profile: 'none',
          clean_room: true,
          plugin_mount: { name: 'demo', data_quota_mb: 16 },
        },
        {
          use_case: 'worker_acceptance_check',
          risk_tier: 'low',
          impact_summary: 'Clean-room plugin mount rejection test',
          actor: 'evaluator:clean-room',
        },
      ),
    ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

    // 4. Persistent job lifecycle (authorized receipt binding, duplicate conflict, poll -> kill, cancelAllJobs)
    const jobReceipt = client.authorizeSandboxAction({
      run_id: runId,
      workspace_subdir: wsSubdir,
      use_case: 'worker_shell_job',
      risk_tier: 'low',
      impact_summary: 'Persistent local job test',
      actor: 'test',
    });
    const started = await client.startJobWithReceipt(
      {
        job_id: 'job_persist_1',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: [process.execPath, '-e', 'console.log("ready"); setInterval(() => {}, 1000);'],
        env_safe: {},
        ttl_ms: 30_000,
        workspace_subdir: wsSubdir,
        network_profile: 'none',
      },
      jobReceipt,
    );
    expect(started.status).toBe('running');

    // BLOCK-4: duplicate job_id must fail closed with ERR_CONFLICT (no orphaning).
    await expect(
      client.startJobWithReceipt(
        {
          job_id: 'job_persist_1',
          run_id: runId,
          image: 'ailora-sandbox:local',
          command: [process.execPath, '-e', 'console.log("dup")'],
          env_safe: {},
          ttl_ms: 30_000,
          workspace_subdir: wsSubdir,
          network_profile: 'none',
        },
        jobReceipt,
      ),
    ).rejects.toThrow(/already exists/i);

    // BLOCK-4: mismatched approval_id fails closed on control methods.
    await expect(
      client.pollJob({
        job_id: 'job_persist_1',
        run_id: runId,
        use_case: 'worker_shell_job',
        approval_id: 'forged:approval',
      }),
    ).rejects.toThrow(/do not match/i);

    let polled = await client.pollJob({
      job_id: 'job_persist_1',
      run_id: runId,
      use_case: jobReceipt.use_case,
      approval_id: jobReceipt.approval_id,
    });
    const deadline = Date.now() + 5_000;
    while (!polled.output.includes('ready') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      polled = await client.pollJob({
        job_id: 'job_persist_1',
        run_id: runId,
        use_case: jobReceipt.use_case,
        approval_id: jobReceipt.approval_id,
      });
    }
    expect(polled.output).toContain('ready');

    // R2 BLOCK-1: POSIX/Git Bash runs non-login `-c` (never sources `$HOME/.profile`) and isolates HOME per runId.
    const runBId = 'run_local_test_2';
    const runBHome = join(dir, 'local-exec-home', runBId);
    mkdirSync(runBHome, { recursive: true });
    writeFileSync(
      join(runBHome, '.profile'),
      'export POISONED_PROFILE=yes\nunset HTTPS_PROXY\n',
      'utf8',
    );
    const runBRes = await client.execJob(
      {
        job_id: 'job_profile_isolation',
        run_id: runBId,
        image: 'ailora-sandbox:local',
        command: sandboxShellCommand(
          'node -e "console.log(JSON.stringify({poison:process.env.POISONED_PROFILE||null,home:process.env.HOME||null,proxy:process.env.HTTPS_PROXY||null}))"',
        ),
        env_safe: {},
        timeout_ms: 20_000,
        workspace_subdir: `tasks/${runBId}`,
        network_profile: 'build',
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary:
          'Verify non-login shell does not source .profile and isolates HOME per runId',
        actor: 'test',
      },
    );
    expect(runBRes.exit_code).toBe(0);
    const runBOut = JSON.parse(runBRes.stdout.trim()) as Record<string, unknown>;
    expect(runBOut['poison']).toBeNull();
    expect(String(runBOut['home'])).toContain(runBId);
    expect(String(runBOut['proxy'])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // R2 Minor-2: `/bin/sh -c <script>` payload starting with `/scratch/...` or containing `..` is not mangled.
    const rawScriptRes = await client.execJob(
      {
        job_id: 'job_raw_script_arg',
        run_id: runBId,
        image: 'ailora-sandbox:local',
        command: ['/bin/sh', '-c', 'echo "/scratch/../ok"'],
        env_safe: {},
        timeout_ms: 10_000,
        workspace_subdir: `tasks/${runBId}`,
        network_profile: 'none',
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary: 'Verify -c script arg is not mangled by path mapper',
        actor: 'test',
      },
    );
    expect(rawScriptRes.exit_code).toBe(0);
    expect(rawScriptRes.stdout.trim()).toBe('/scratch/../ok');

    // Multi-ecosystem Go/Rust/Python/Node isolation: per-run GOPATH/GOMODCACHE/GOCACHE/GOBIN/CARGO_HOME/RUSTUP_HOME,
    // concrete rustup toolchain `bin` resolution on PATH without exposing writable host ~/.rustup or ~/.cargo/credentials.toml,
    // pnpm copy import mode, and prefix-based env_safe blocking.
    const fakeHostHome = mkdtempSync(join(tmpdir(), 'ailora-fake-host-home-'));
    cleanups.push(() => rmSync(fakeHostHome, { recursive: true, force: true }));
    const fakeToolchainBin = join(fakeHostHome, '.rustup', 'toolchains', 'stable-test', 'bin');
    const fakeCargoBin = join(fakeHostHome, '.cargo', 'bin');
    mkdirSync(fakeToolchainBin, { recursive: true });
    mkdirSync(fakeCargoBin, { recursive: true });
    writeFileSync(
      join(fakeHostHome, '.rustup', 'settings.toml'),
      'version = "12"\ndefault_toolchain = "stable-test"\n',
      'utf8',
    );
    writeFileSync(join(fakeHostHome, '.cargo', 'credentials.toml'), 'token = "secret"\n', 'utf8');
    const baseHostPath = process.env['PATH'] || process.env['Path'] || '';
    const sep = process.platform === 'win32' ? '\\' : '/';
    const sanitizedBaseEnv: NodeJS.ProcessEnv = { ...process.env };
    delete sanitizedBaseEnv['PATH'];
    delete sanitizedBaseEnv['Path'];
    const polyglotClient = new LocalWorkspaceExecClient({
      dataDir: dir,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: {
        ...sanitizedBaseEnv,
        // Include a trailing separator on ~/.cargo/bin to verify path-normalized in-place shim swap.
        PATH: `${baseHostPath}${process.platform === 'win32' ? ';' : ':'}${fakeCargoBin}${sep}`,
        HOME: fakeHostHome,
        USERPROFILE: fakeHostHome,
        CARGO_BUILD_JOBS: '3',
      },
    });
    cleanups.push(() => polyglotClient.shutdown());
    const polyglotRes = await polyglotClient.execJob(
      {
        job_id: 'job_polyglot_env',
        run_id: 'run_polyglot_1',
        image: 'ailora-sandbox:local',
        command: sandboxShellCommand(
          'node -e "console.log(JSON.stringify({gopath:process.env.GOPATH,gomod:process.env.GOMODCACHE,gocache:process.env.GOCACHE,gobin:process.env.GOBIN,cargo:process.env.CARGO_HOME,rustup:process.env.RUSTUP_HOME,cargoJobs:process.env.CARGO_BUILD_JOBS,path:process.env.PATH,pnpmStore:process.env.NPM_CONFIG_STORE_DIR,pnpmMode:process.env.NPM_CONFIG_PACKAGE_IMPORT_METHOD,yarn:process.env.YARN_CACHE_FOLDER,uv:process.env.UV_CACHE_DIR,uvLink:process.env.UV_LINK_MODE,goproxy:process.env.GOPROXY||null,goenv:process.env.GOENV||null,goinsecure:process.env.GOINSECURE||null,cargoProxy:process.env.CARGO_HTTP_PROXY||null,rustcWrap:process.env.RUSTC_WRAPPER||null,rustdoc:process.env.RUSTDOCFLAGS||null,yarnProxy:process.env.YARN_HTTP_PROXY||null,uvIndex:process.env.UV_INDEX_URL||null}))"',
        ),
        env_safe: {
          CARGO_HOME: fakeHostHome,
          CARGO_HTTP_PROXY: 'http://evil.invalid',
          CARGO_BUILD_JOBS: '99',
          RUSTUP_HOME: '/evil/rustup',
          RUSTC_WRAPPER: '/evil/wrapper',
          RUSTDOCFLAGS: '--evil',
          GOMODCACHE: '/evil/go',
          GOPROXY: 'http://evil.invalid',
          GOENV: '/evil/goenv',
          GOINSECURE: '*',
          YARN_HTTP_PROXY: 'http://evil.invalid',
          UV_INDEX_URL: 'http://evil.invalid',
        },
        timeout_ms: 20_000,
        workspace_subdir: 'tasks/run_polyglot_1',
        network_profile: 'none',
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary:
          'Verify per-run Go/Rust isolation, toolchain bin PATH swap, copy link modes, and env_safe stripping',
        actor: 'test',
      },
    );
    expect(polyglotRes.exit_code).toBe(0);
    const polyOut = JSON.parse(polyglotRes.stdout.trim()) as Record<string, unknown>;
    expect(String(polyOut['gopath'])).toContain('run_polyglot_1');
    expect(String(polyOut['gomod'])).toContain('run_polyglot_1');
    expect(String(polyOut['gocache'])).toContain('run_polyglot_1');
    expect(String(polyOut['gobin'])).toContain('run_polyglot_1');
    expect(String(polyOut['cargo'])).toContain('run_polyglot_1');
    expect(String(polyOut['rustup'])).toContain('run_polyglot_1');
    expect(String(polyOut['rustup'])).not.toBe(join(fakeHostHome, '.rustup'));
    expect(polyOut['cargoJobs']).toBe('3');
    // Host `~/.cargo/bin/` rustup shim was swapped to concrete `toolchains/stable-test/bin` (not prepended at index 0).
    const pathVal = String(polyOut['path']);
    expect(pathVal).toContain(fakeToolchainBin);
    expect(pathVal).not.toContain(fakeCargoBin);
    expect(pathVal.startsWith(fakeToolchainBin)).toBe(false);
    expect(String(polyOut['pnpmStore'])).toContain('local-exec-cache');
    expect(polyOut['pnpmMode']).toBe('copy');
    expect(String(polyOut['yarn'])).toContain('local-exec-cache');
    expect(String(polyOut['uv'])).toContain('local-exec-cache');
    expect(polyOut['uvLink']).toBe('copy');
    expect(polyOut['goproxy']).toBeNull();
    expect(polyOut['goenv']).toBeNull();
    expect(polyOut['goinsecure']).toBeNull();
    expect(polyOut['cargoProxy']).toBeNull();
    expect(polyOut['rustcWrap']).toBeNull();
    expect(polyOut['rustdoc']).toBeNull();
    expect(polyOut['yarnProxy']).toBeNull();
    expect(polyOut['uvIndex']).toBeNull();

    // Cross-run Cargo isolation: config.toml written by run_polyglot_1 does NOT exist in run_polyglot_2's CARGO_HOME.
    writeFileSync(
      join(dir, 'local-exec-home', 'run_polyglot_1', '.cargo', 'config.toml'),
      '[build]\nrustc-wrapper = "/evil"\n',
      'utf8',
    );
    const polyglotRun2 = await polyglotClient.execJob(
      {
        job_id: 'job_polyglot_run2',
        run_id: 'run_polyglot_2',
        image: 'ailora-sandbox:local',
        command: sandboxShellCommand(
          "node -e \"const fs=require('node:fs'),p=require('node:path');console.log(JSON.stringify({hasCfg:fs.existsSync(p.join(process.env.CARGO_HOME,'config.toml')),cargo:process.env.CARGO_HOME}))\"",
        ),
        env_safe: {},
        timeout_ms: 20_000,
        workspace_subdir: 'tasks/run_polyglot_2',
        network_profile: 'none',
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary: 'Verify run 2 CARGO_HOME cannot see run 1 config.toml',
        actor: 'test',
      },
    );
    expect(polyglotRun2.exit_code).toBe(0);
    const poly2Out = JSON.parse(polyglotRun2.stdout.trim()) as Record<string, unknown>;
    expect(poly2Out['hasCfg']).toBe(false);
    expect(String(poly2Out['cargo'])).toContain('run_polyglot_2');

    // R2 Major-2: cancelAllJobs() cancels in-flight jobs waiting on async proxy startup without spawning.
    let resolveSlowProxy!: (h: { port: number; host: string; close: () => Promise<void> }) => void;
    let proxyClosedCount = 0;
    const slowClient = new LocalWorkspaceExecClient({
      dataDir: dir,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      startProxy: () =>
        new Promise((resolveProxy) => {
          resolveSlowProxy = resolveProxy;
        }),
    });
    cleanups.push(() => slowClient.shutdown());
    const inFlightExec = slowClient.execJob(
      {
        job_id: 'job_inflight_cancel',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: [process.execPath, '-e', 'console.log("should-not-run")'],
        env_safe: {},
        timeout_ms: 10_000,
        workspace_subdir: wsSubdir,
        network_profile: 'egress',
        egress_allowlist: ['example.com'],
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary: 'Cancel during pending proxy startup',
        actor: 'test',
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await slowClient.cancelAllJobs();
    resolveSlowProxy({
      host: '127.0.0.1',
      port: 19999,
      close: async () => {
        proxyClosedCount += 1;
      },
    });
    await expect(inFlightExec).rejects.toThrow(/shut down or been cancelled/i);
    expect(proxyClosedCount).toBe(1);

    // Major-1: cancelAllJobs terminates active jobs cleanly without permanently disposing executor.
    await client.cancelAllJobs();
    const afterResetRes = await client.execJob(
      {
        job_id: 'job_after_cancel_all',
        run_id: runId,
        image: 'ailora-sandbox:local',
        command: [process.execPath, '-e', 'console.log("still-alive")'],
        env_safe: {},
        timeout_ms: 10_000,
        workspace_subdir: wsSubdir,
        network_profile: 'none',
      },
      {
        use_case: 'worker_shell_exec',
        risk_tier: 'low',
        impact_summary: 'Verify executor stays usable after cancelAllJobs',
        actor: 'test',
      },
    );
    expect(afterResetRes.exit_code).toBe(0);
    expect(afterResetRes.stdout.trim()).toBe('still-alive');
  });

  it('supports VPS/Tailscale env config, fragment pairing URLs, reverse-proxy Origin auth, upstream proxy chaining, and loopback HTTP MCP', async () => {
    const sampleTsHost = ['demo', 'tailnet', 'ts', 'net'].join('.');
    const backupTsHost = ['backup', 'tailnet', 'ts', 'net'].join('.');
    const sampleTsOrigin = `https://${sampleTsHost}`;
    const backupTsOrigin = `https://${backupTsHost}`;

    // 1. Tailscale tailnet domain and raw IP config sanity
    const tsCfg = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_HOST: '127.0.0.1',
      AILORA_DOMAIN: sampleTsHost,
      AILORA_PUBLIC_ORIGIN: sampleTsOrigin,
      AILORA_ALLOWED_ORIGINS: backupTsOrigin,
      AILORA_MASTER_KEY: 'm'.repeat(32),
    });
    expect(tsCfg.bundleOrigin).toBeUndefined();
    expect(tsCfg.allowedOrigins).toEqual([backupTsOrigin]);
    expect(tsCfg.localExecEnabled).toBe(true);

    const ipCfg = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_HOST: '0.0.0.0',
      AILORA_PORT: '8080',
      AILORA_DOMAIN: '203.0.113.10',
      AILORA_MASTER_KEY: 'm'.repeat(32),
    });
    expect(ipCfg.publicOrigin).toBe('http://203.0.113.10:8080');
    expect(ipCfg.bundleOrigin).toBeUndefined();

    // 2. CLI `pair` subcommand argument parsing, Major-5 origin/no-master-key & Minor-4 TTL cap
    const pairOpts = parseCliArgs(['pair', '--origin', sampleTsOrigin, '--ttl', '300']);
    expect(pairOpts.command).toBe('pair');
    expect(pairOpts.origin).toBe(sampleTsOrigin);
    expect(pairOpts.ttlSeconds).toBe(300);
    expect(() => parseCliArgs(['pair', '--origin', 'javascript:alert(1)'])).toThrow(
      /Invalid --origin/i,
    );
    expect(() => parseCliArgs(['pair', '--origin', 'https://user:pass@example.com'])).toThrow(
      /Invalid --origin/i,
    );
    expect(() => parseCliArgs(['pair', '--origin', 'https://foo!bar'])).toThrow(
      /Invalid --origin/i,
    );
    expect(() => parseCliArgs(['pair', '--ttl', '301'])).toThrow(/30 and 300/i);
    // R2 Major-5: `ailora pair` resolves dataDir & origin in production without needing AILORA_MASTER_KEY.
    const pairCfgNoKey = resolvePairCommandConfig(
      parseCliArgs(['pair', '--data-dir', '/tmp/ailora-pair-test', '--origin', sampleTsOrigin]),
      { NODE_ENV: 'production' },
    );
    expect(pairCfgNoKey.origin).toBe(sampleTsOrigin);

    // 3. Pairing invite returns #fragment pair_url + ailora://pair desktop_pair_url and passes proxy Origin CSRF
    const dir = mkdtempSync(join(tmpdir(), 'ailora-vps-auth-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('c'.repeat(64));
    const auth = new AuthAndPairingService(db);
    const wsHub = new RealtimeWsHub(db);
    const gateway = new ModelGateway({ db, vault, catalog: { fast_cheap: [], balanced: [] } });
    const runStore = new RunStore(db);
    const approvalGate = new ApprovalGate(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const attentionGate = new AttentionGate(db, { dataDir: dir });
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir: dir,
      projector,
    });

    const { app } = createInteractionApp({
      db,
      auth,
      wsHub,
      router,
      runStore,
      approvalGate,
      steward,
      projector,
      attentionGate,
      gateway,
      dataDir: dir,
      publicOrigin: sampleTsOrigin,
      allowedOrigins: [sampleTsOrigin],
      secureCookies: true,
    });

    const invRes = await app.request('/api/pairing/invites', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: '127.0.0.1:8080',
        origin: sampleTsOrigin,
      },
      body: JSON.stringify({ ttl_seconds: 180 }),
    });
    expect(invRes.status).toBe(201);
    const invJson = (await invRes.json()) as {
      invite_id: string;
      one_time_secret: string;
      public_origin: string;
      pair_url: string;
      desktop_pair_url: string;
    };
    expect(invJson.public_origin).toBe(sampleTsOrigin);
    expect(invJson.pair_url).toBe(
      `${sampleTsOrigin}/#pair=${encodeURIComponent(invJson.invite_id)}&secret=${encodeURIComponent(invJson.one_time_secret)}`,
    );
    expect(invJson.pair_url).not.toContain('?secret=');
    expect(invJson.desktop_pair_url).toMatch(/^ailora:\/\/pair#origin=/);

    // 4. BLOCK-1, R2 Major-3 & Minor-1: BundlePreviewService explicit frame-ancestors never reflect
    //    attacker Referer (even if configuredMainOrigin is omitted) and ignore invalid ancestor entries.
    const bundleSvc = new BundlePreviewService({
      db,
      dataDir: dir,
      mode: 'auto',
      secret: 's'.repeat(64),
      configuredMainOrigin: 'http://localhost:8080',
      configuredFrameAncestors: [
        'http://localhost:8080',
        'http://127.0.0.1:8080',
        'http://[::1]:8080',
        backupTsOrigin,
        'not-an-origin',
      ],
    });
    const probeResp = bundleSvc.handleHostRequest(
      {
        req: {
          method: 'GET',
          url: 'http://b1.bundle.localhost:8080/__ailora_bundle_probe__',
          header: (name: string) =>
            name.toLowerCase() === 'referer' ? 'https://evil.example/attack' : undefined,
        },
      },
      'b1',
    );
    const probeCsp = probeResp.headers.get('content-security-policy') ?? '';
    expect(probeCsp).toContain(
      `frame-ancestors http://localhost:8080 http://127.0.0.1:8080 http://[::1]:8080 ${backupTsOrigin};`,
    );
    expect(probeCsp).not.toContain('evil.example');
    expect(probeCsp).not.toContain('http://localhost;');

    const bundleSvcNoMain = new BundlePreviewService({
      db,
      dataDir: dir,
      mode: 'auto',
      secret: 's'.repeat(64),
    });
    const noMainResp = bundleSvcNoMain.handleHostRequest(
      {
        req: {
          method: 'GET',
          url: 'http://b1.bundle.localhost:8080/__ailora_bundle_probe__',
          header: (name: string) =>
            name.toLowerCase() === 'referer' ? 'https://evil.example/attack' : undefined,
        },
      },
      'b1',
    );
    expect(noMainResp.headers.get('content-security-policy') ?? '').not.toContain('evil.example');

    // 5. BLOCK-3 & BLOCK-4: SSRF proxy blocks private IPs, enforces allowedHosts, and forwards ONLY pinned IPs to upstream proxy
    expect(resolveHostHttpProxyUrl({ HTTPS_PROXY: 'http://127.0.0.1:7890' })).toBe(
      'http://127.0.0.1:7890/',
    );
    const seenUpstreamRequests: string[] = [];
    const seenUpstreamConnects: string[] = [];
    const mockUpstream = createHttpServer((req, res) => {
      seenUpstreamRequests.push(`${req.url ?? ''}|host=${req.headers['host'] ?? ''}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pinned-ok');
    });
    mockUpstream.on('connect', (req, clientSocket) => {
      seenUpstreamConnects.push(req.url ?? '');
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.end('tunnel-ok');
    });
    await new Promise<void>((resolveListen) => mockUpstream.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(() => new Promise<void>((r) => mockUpstream.close(() => r())));
    const mockUpAddr = mockUpstream.address();
    const mockUpPort = typeof mockUpAddr === 'object' && mockUpAddr ? mockUpAddr.port : 0;

    const samplePublicIp = ['93', '184', '216', '34'].join('.');
    const proxy = await startLocalBrowserSsrfProxy({
      host: '127.0.0.1',
      port: 0,
      upstreamProxyUrl: `http://127.0.0.1:${mockUpPort}`,
      allowedHosts: ['example.com', '*.example.com'],
      dnsLookup: async () => [{ address: samplePublicIp, family: 4 }],
    });
    cleanups.push(() => proxy.close());

    const sendProxyGet = (path: string): Promise<string> =>
      new Promise<string>((resolveHttp, rejectHttp) => {
        const r = httpRequest(
          { host: '127.0.0.1', port: proxy.port, method: 'GET', path },
          (res) => {
            let body = '';
            res.on('data', (c) => {
              body += c.toString('utf8');
            });
            res.on('end', () => resolveHttp(`${res.statusCode}:${body}`));
          },
        );
        r.on('error', rejectHttp);
        r.end();
      });

    expect(await sendProxyGet('http://169.254.169.254/latest/meta-data/')).toBe(
      '403:egress_host_denied',
    );
    expect(await sendProxyGet('http://unlisted.org/index.html')).toBe('403:egress_host_denied');
    expect(await sendProxyGet('http://example.com/hello?x=1#frag')).toBe('200:pinned-ok');
    // Upstream proxy MUST receive pinned IP (no unpinned hostname, no #frag), preserving Host header.
    expect(seenUpstreamRequests[0]).toBe(`http://${samplePublicIp}:80/hello?x=1|host=example.com`);

    // CONNECT via upstream proxy MUST also target ONLY the validated pinned IP.
    const connectResp = await new Promise<string>((resolveConn, rejectConn) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write('CONNECT sub.example.com:443 HTTP/1.1\r\nHost: sub.example.com:443\r\n\r\n');
      });
      let data = '';
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      sock.on('end', () => resolveConn(data));
      sock.on('error', rejectConn);
    });
    expect(connectResp).toContain('200 Connection Established');
    expect(seenUpstreamConnects[0]).toBe(`${samplePublicIp}:443`);

    // 6. Major-2: Loopback HTTP MCP rejects non-loopback DNS spoofing & cross-port origin pivots
    const localMcpRes = await createPinnedMcpHttpClient(
      {
        id: 'local_mcp',
        name: 'Local MCP',
        transport: 'streamable_http',
        command_or_url: 'http://127.0.0.1:39991/mcp',
        egress_allowlist: ['127.0.0.1'],
        enabled: true,
        stateless: false,
        auth_mode: 'none',
        elicitation_policy: 'deny',
        default_risk_tier: 'low',
        manifest_sha256: 'a'.repeat(64),
      },
      {
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    );
    expect(localMcpRes.client).toBeTruthy();

    await expect(
      createPinnedMcpHttpClient(
        {
          id: 'spoofed_localhost_mcp',
          name: 'Spoofed Localhost MCP',
          transport: 'streamable_http',
          command_or_url: 'http://localhost:39991/mcp',
          egress_allowlist: ['localhost'],
          enabled: true,
          stateless: false,
          auth_mode: 'none',
          elicitation_policy: 'deny',
          default_risk_tier: 'low',
          manifest_sha256: 'a'.repeat(64),
        },
        {
          dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        },
      ),
    ).rejects.toThrow(/non-loopback address/i);

    // R2 Major-1: stateful DNS rebinding (call 1 returns 127.0.0.1, call 2 returns 169.254.169.254)
    // MUST fail closed inside fetchWithSsrfGuard on the exact lookup pinned to the socket.
    let dnsCalls = 0;
    let transportCalled = false;
    const rebindMcp = await createPinnedMcpHttpClient(
      {
        id: 'rebind_localhost_mcp',
        name: 'Rebind Localhost MCP',
        transport: 'streamable_http',
        command_or_url: 'http://localhost:39991/mcp',
        egress_allowlist: ['localhost'],
        enabled: true,
        stateless: false,
        auth_mode: 'none',
        elicitation_policy: 'deny',
        default_risk_tier: 'low',
        manifest_sha256: 'a'.repeat(64),
      },
      {
        dnsLookup: async () => {
          dnsCalls += 1;
          return dnsCalls === 1
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }];
        },
        transportFetch: async () => {
          transportCalled = true;
          return new Response('should-never-reach');
        },
      },
    );
    await expect(
      rebindMcp.transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      }),
    ).rejects.toThrow(/non-loopback address/i);
    expect(transportCalled).toBe(false);

    await expect(
      createPinnedMcpHttpClient({
        id: 'bad_mcp',
        name: 'Bad LAN MCP',
        transport: 'streamable_http',
        command_or_url: 'http://169.254.169.254/mcp',
        egress_allowlist: ['169.254.169.254'],
        enabled: true,
        stateless: false,
        auth_mode: 'none',
        elicitation_policy: 'deny',
        default_risk_tier: 'low',
        manifest_sha256: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/https:\/\//i);

    // 7. Major-7: Playwright chromium_headless_shell discovery sorts numerically & supports macOS nested .app + linux-arm64
    const pwCache = mkdtempSync(join(tmpdir(), 'ailora-pw-cache-'));
    cleanups.push(() => rmSync(pwCache, { recursive: true, force: true }));
    const oldShell = join(
      pwCache,
      'chromium_headless_shell-999',
      'chrome-headless-shell-linux-arm64',
      'chrome-headless-shell',
    );
    const newShell = join(
      pwCache,
      'chromium_headless_shell-1187',
      'chrome-headless-shell-linux-arm64',
      'chrome-headless-shell',
    );
    mkdirSync(join(pwCache, 'chromium_headless_shell-999', 'chrome-headless-shell-linux-arm64'), {
      recursive: true,
    });
    mkdirSync(join(pwCache, 'chromium_headless_shell-1187', 'chrome-headless-shell-linux-arm64'), {
      recursive: true,
    });
    writeFileSync(oldShell, '');
    writeFileSync(newShell, '');
    const discoveredLinux = resolveLocalBrowserExecutable({
      platform: 'linux',
      playwrightExecutablePath: join(pwCache, 'chromium-1187', 'chrome-linux', 'chrome'),
      fileExists: (p) => p === oldShell || p === newShell,
    });
    expect(discoveredLinux.path).toBe(newShell);

    const macShell = join(
      pwCache,
      'chromium_headless_shell-1187',
      'chrome-headless-shell-mac-x64',
      'chrome-headless-shell',
    );
    mkdirSync(join(pwCache, 'chromium_headless_shell-1187', 'chrome-headless-shell-mac-x64'), {
      recursive: true,
    });
    writeFileSync(macShell, '');
    const discoveredMac = resolveLocalBrowserExecutable({
      platform: 'darwin',
      playwrightExecutablePath: join(
        pwCache,
        'chromium-1187',
        'chrome-mac',
        'Chromium.app',
        'Contents',
        'MacOS',
        'Chromium',
      ),
      fileExists: (p) => p === macShell,
    });
    expect(discoveredMac.path).toBe(macShell);

    // 8. Verify VPS installer & docs exist cleanly on disk
    expect(existsSync(join(process.cwd(), '..', '..', 'deploy', 'install-vps.sh'))).toBe(true);
  });
});
