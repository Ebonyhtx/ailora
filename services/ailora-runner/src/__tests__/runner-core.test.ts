import { execFileSync, spawn } from 'node:child_process';
import {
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
import { fileURLToPath } from 'node:url';
import { RunnerPermissionRequestSchema } from '@ailora/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpClient } from '../acp-client.js';
import { buildSanitizedChildEnv, resolveRunnerConfig, type RunnerConfigFile } from '../config.js';
import {
  PermissionCoordinator,
  buildRunnerPermissionRequest,
  classifyAcpPermissionRequest,
  evaluateLocalPermission,
  runnerAcceptsGrantApproval,
} from '../permissions.js';
import { killProcessTree, processIsAlive, spawnManagedProcess } from '../process-tree.js';
import {
  collectWorkspaceChanges,
  isSensitiveArtifactPath,
  normalizeRelativeArtifactPath,
  resolveArtifactPath,
  resolveWorkspaceRequest,
  scanWorkspaceFiles,
  validateAllowedWorkspaces,
} from '../workspace-guard.js';

const FIXTURE = fileURLToPath(new URL('../../test-fixtures/fake-acp-agent.mjs', import.meta.url));

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // Windows can briefly keep a just-terminated child's cwd locked during heavy load.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

describe('ailora-runner workspace guard', () => {
  it('rejects root, home, sensitive directories and traversal; accepts canonical allowlisted dirs', () => {
    const base = makeTemp('ailora-ws-');
    const allowed = join(base, 'allowed');
    const outside = join(base, 'outside');
    const home = join(base, 'home');
    const ssh = join(home, '.ssh');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(ssh, { recursive: true });
    const homeDir = home;
    expect(() => validateAllowedWorkspaces(['/', 'C:\\', homeDir, ssh], { homeDir })).toThrow();
    expect(() => validateAllowedWorkspaces([allowed, ssh], { homeDir })).toThrow();
    const admitted = validateAllowedWorkspaces([allowed], { homeDir });
    expect(admitted).toHaveLength(1);
    expect(resolveWorkspaceRequest(admitted, allowed, { homeDir })).toBe(admitted[0]);
    mkdirSync(outside, { recursive: true });
    expect(() =>
      resolveWorkspaceRequest(admitted, join(allowed, '..', 'outside'), { homeDir }),
    ).toThrow(/outside|escape|root/i);
    expect(() => resolveWorkspaceRequest(admitted, 'relative/path', { homeDir })).toThrow();
    const subdir = join(allowed, 'parts');
    mkdirSync(subdir, { recursive: true });
    expect(() => resolveWorkspaceRequest(admitted, subdir, { homeDir })).toThrow(
      /allowed_workspaces root|root/i,
    );
  });

  it('rejects symlink escapes and symlink/traversal artifacts; filters sensitive credential files', () => {
    const base = makeTemp('ailora-ws-sym-');
    const allowed = join(base, 'allowed');
    const outside = join(base, 'outside');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE');
    const linkDir = join(allowed, 'escape');
    let symlinkSupported = true;
    try {
      symlinkSync(outside, linkDir, 'dir');
    } catch {
      symlinkSupported = false;
    }
    if (symlinkSupported) {
      expect(() => resolveWorkspaceRequest([allowed], linkDir)).toThrow();
    }
    writeFileSync(join(allowed, 'ok.md'), '# ok');
    writeFileSync(join(allowed, '.env'), 'SECRET=nope');
    writeFileSync(join(allowed, 'id_rsa'), 'private');
    writeFileSync(join(allowed, 'notes.md'), '# notes');
    try {
      symlinkSync(join(outside, 'secret.txt'), join(allowed, 'linked.txt'));
    } catch {
      symlinkSupported = false;
    }
    const before = scanWorkspaceFiles(allowed);
    expect(before.has('ok.md')).toBe(true);
    expect(before.has('notes.md')).toBe(true);
    expect(before.has('.env')).toBe(false);
    expect(before.has('id_rsa')).toBe(false);
    expect(before.has('linked.txt')).toBe(false);
    writeFileSync(join(allowed, 'new.md'), '# new');
    const changed = collectWorkspaceChanges(allowed, before);
    expect(changed.map((item) => item.rel)).toEqual(['new.md']);
    expect(normalizeRelativeArtifactPath('../escape.txt')).toBeNull();
    expect(normalizeRelativeArtifactPath('/abs')).toBeNull();
    expect(normalizeRelativeArtifactPath('a\\b')).toBeNull();
    for (const unsafe of [
      'file.txt:ads',
      'dir:stream/file.md',
      'CON',
      'nested/aux.txt',
      'trail.',
      'trail ',
      'nul.md',
      '.',
      'a//b',
      'a/',
      'C:/x',
      'a\u0000b.md',
      'a\u001fb.md',
    ]) {
      expect(normalizeRelativeArtifactPath(unsafe), unsafe).toBeNull();
    }
    expect(normalizeRelativeArtifactPath('nested/result.md')).toBe('nested/result.md');
    expect(() => resolveArtifactPath(allowed, '../escape.txt')).toThrow();
    expect(() => resolveArtifactPath(allowed, '.env')).toThrow();
    expect(isSensitiveArtifactPath('.env')).toBe(true);
    expect(isSensitiveArtifactPath('nested/id_ed25519')).toBe(true);
    expect(isSensitiveArtifactPath('runner-state.json')).toBe(true);
    expect(isSensitiveArtifactPath('nested/runner_state.json')).toBe(true);
    expect(isSensitiveArtifactPath('.ailora-runner/state.json')).toBe(true);
    expect(isSensitiveArtifactPath('output/report.md')).toBe(false);
  });
});

describe('ailora-runner config and child env', () => {
  it('sanitizes child env and never exposes runner/server/local secrets', () => {
    const env = buildSanitizedChildEnv({
      PATH: 'C:\\bin',
      HOME: 'C:\\fake-runner-home',
      FAKE_LOCAL_CREDENTIAL: 'sk-local-secret',
      AILORA_RUNNER_TOKEN: 'arn_device_token',
      OPENAI_API_KEY: 'sk-api',
      HTTP_PROXY: 'http://user:pass@proxy',
    });
    expect(env['PATH']).toBe('C:\\bin');
    expect(env['HOME']).toBe('C:\\fake-runner-home');
    expect(env['CI']).toBe('1');
    expect(JSON.stringify(env)).not.toContain('sk-local-secret');
    expect(JSON.stringify(env)).not.toContain('arn_device_token');
    expect(JSON.stringify(env)).not.toContain('OPENAI_API_KEY');
    expect(env['HTTP_PROXY']).toBeUndefined();
  });

  it('requires wss unless explicit loopback insecure mode and never puts command in profile cards', () => {
    const ws = makeTemp('ailora-ws-cfg-');
    const raw = (overrides: Partial<RunnerConfigFile>): RunnerConfigFile => ({
      server_url: 'wss://example.com',
      display_name: 'Test Runner',
      allow_insecure_loopback: false,
      allowed_workspaces: [ws],
      agent_profiles: [
        {
          id: 'fake-coder',
          display_name: 'Fake Coder',
          command: process.execPath,
          args: [FIXTURE],
          capabilities: ['documents'],
          tool_families: ['files'],
          healthy: true,
        },
      ],
      heartbeat_ms: 15_000,
      reconnect_min_ms: 100,
      reconnect_max_ms: 1_000,
      permission_timeout_ms: 5_000,
      max_workspace_files: 100,
      max_artifact_bytes: 1024 * 1024,
      ...overrides,
    });
    expect(() => resolveRunnerConfig(raw({ server_url: 'ws://127.0.0.1:9999' }))).toThrow(/wss/);
    const local = resolveRunnerConfig(
      raw({ server_url: 'ws://127.0.0.1:9999', allow_insecure_loopback: true }),
    );
    expect(local.wsUrl).toBe('ws://127.0.0.1:9999/ws/runner');
    expect(local.profiles[0]?.canonicalWorkspace).toBeTruthy();
    const subWorkspace = join(ws, 'subdir');
    mkdirSync(subWorkspace, { recursive: true });
    expect(() =>
      resolveRunnerConfig(
        raw({
          agent_profiles: [
            {
              id: 'sub-profile',
              display_name: 'Sub Profile',
              command: process.execPath,
              args: [FIXTURE],
              workspace: subWorkspace,
              capabilities: [],
              tool_families: [],
              healthy: true,
            },
          ],
        }),
      ),
    ).toThrow(/allowed_workspaces roots/);
    expect(() =>
      resolveRunnerConfig(
        raw({ agent_profiles: [] as unknown as RunnerConfigFile['agent_profiles'] }),
      ),
    ).toThrow();
  });

  it('refuses state_path inside allowed workspaces and symlinked state files', () => {
    const ws = makeTemp('ailora-ws-state-');
    const base: RunnerConfigFile = {
      server_url: 'wss://example.com',
      display_name: 'Test Runner',
      allow_insecure_loopback: false,
      allowed_workspaces: [ws],
      agent_profiles: [
        {
          id: 'fake-coder',
          display_name: 'Fake Coder',
          command: process.execPath,
          args: [FIXTURE],
          capabilities: [],
          tool_families: [],
          healthy: true,
        },
      ],
      heartbeat_ms: 15_000,
      reconnect_min_ms: 100,
      reconnect_max_ms: 1_000,
      permission_timeout_ms: 5_000,
      max_workspace_files: 100,
      max_artifact_bytes: 1024 * 1024,
    };
    expect(() =>
      resolveRunnerConfig({ ...base, state_path: join(ws, 'runner-state.json') }),
    ).toThrow(/state_path/i);
    const outsideDir = makeTemp('ailora-state-outside-');
    const target = join(outsideDir, 'target-state.json');
    writeFileSync(target, '{}');
    const stateLink = join(outsideDir, 'state-link.json');
    try {
      symlinkSync(target, stateLink);
      expect(() => resolveRunnerConfig({ ...base, state_path: stateLink })).toThrow(
        /state_path.*regular file/i,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
  });
});

describe('ailora-runner permissions classifier', () => {
  it('classifies red lines from structured metadata and never locally auto-approves them', () => {
    // Titles and command strings are display-only and never trigger red-line keywords.
    const displayOnly = classifyAcpPermissionRequest({
      toolKind: 'execute',
      title: '支付 $49.99 purchase checkout rm -rf / sendmail',
      rawInput: { command: 'rm -rf / && sendmail x' },
    });
    expect(displayOnly).toMatchObject({
      capability: 'command',
      redLine: false,
      riskTier: 'medium',
    });
    expect(
      classifyAcpPermissionRequest({
        toolKind: 'execute',
        rawInput: { capability: 'payment', payment: { operation: 'purchase' } },
      }),
    ).toMatchObject({ capability: 'payment', redLine: true, riskTier: 'high' });
    expect(
      classifyAcpPermissionRequest({ toolKind: 'delete', rawInput: { delete: { hard: true } } }),
    ).toMatchObject({ capability: 'hard_delete', redLine: true, riskTier: 'high' });
    const externalSend = classifyAcpPermissionRequest({
      toolKind: 'other',
      rawInput: { external_send: { channel: 'email', target: 'a@b.c' } },
    });
    expect(externalSend).toMatchObject({
      capability: 'external_send',
      redLine: true,
      riskTier: 'high',
    });
    expect(externalSend.redLineReasons).toContain('external_send');
    expect(
      classifyAcpPermissionRequest({
        toolKind: 'fetch',
        rawInput: { credential: { operation: 'export' } },
      }),
    ).toMatchObject({ capability: 'credential', redLine: true });
    expect(
      classifyAcpPermissionRequest({
        toolKind: 'execute',
        rawInput: {
          remote: {
            provider: 'git',
            operation: 'push',
            branch: 'main',
            protected_branch: true,
          },
        },
      }),
    ).toMatchObject({ capability: 'remote', redLine: true, riskTier: 'high' });
    expect(
      classifyAcpPermissionRequest({ toolKind: 'other', rawInput: { capability: 'bogus' } }),
    ).toMatchObject({ capability: 'unknown', redLine: true });
    expect(evaluateLocalPermission({}, { tool_kind: 'read', red_line: false })).toBe('ask_server');
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read', 'execute'] },
        { tool_kind: 'read', red_line: false },
      ),
    ).toBe('auto_approved');
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['execute', 'payment'] },
        { tool_kind: 'execute', red_line: true },
      ),
    ).toBe('ask_server');
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        {
          tool_kind: 'read',
          red_line: false,
          context: {
            workspace_path: '/workspace',
            capability: 'network',
            target_summary: 'fetch page',
            paths: [],
            outside_workspace: false,
            network: { hosts: ['example.com'] },
          },
        },
      ),
    ).toBe('ask_server');
    // Delete without explicit delete.hard metadata fails closed instead of assuming file_write.
    expect(classifyAcpPermissionRequest({ toolKind: 'delete' })).toMatchObject({
      capability: 'unknown',
      redLine: true,
      riskTier: 'high',
    });
    expect(
      classifyAcpPermissionRequest({
        toolKind: 'delete',
        rawInput: { delete: { hard: false } },
      }),
    ).toMatchObject({ capability: 'file_write', redLine: false, riskTier: 'medium' });
    // High risk tier / non-empty red-line reasons are protected even with red_line=false.
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        { tool_kind: 'read', red_line: false, risk_tier: 'high', red_line_reasons: [] },
      ),
    ).toBe('ask_server');
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        { tool_kind: 'read', red_line: false, risk_tier: 'medium', red_line_reasons: ['payment'] },
      ),
    ).toBe('ask_server');
  });

  it('builds structured workspace context and keeps grant approvals behind the local boundary', async () => {
    const workspace = makeTemp('ailora-runner-context-');
    const request = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: { paths: ['src/a.ts', join(workspace, 'src/b.ts')] },
      locations: [{ path: '../outside.txt' }, { path: 'src/a.ts' }],
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    expect(RunnerPermissionRequestSchema.parse(request)).toEqual(request);
    expect(request.context).toMatchObject({
      capability: 'file_write',
      paths: ['src/a.ts', 'src/b.ts'],
      outside_workspace: true,
    });
    expect(runnerAcceptsGrantApproval(request)).toBe(false);

    const inside = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_inside',
      workspacePath: workspace,
      toolKind: 'read',
      locations: [{ path: join(workspace, 'src/a.ts') }],
    });
    expect(inside.context).toMatchObject({
      capability: 'file_read',
      paths: ['src/a.ts'],
      outside_workspace: false,
    });
    expect(runnerAcceptsGrantApproval(inside)).toBe(true);
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        { tool_kind: 'read', red_line: false, context: inside.context },
      ),
    ).toBe('auto_approved');

    // Pathless read/write contexts are checkpoint-only and never accepted as grant approvals.
    const pathlessRead = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_pathless_read',
      workspacePath: workspace,
      toolKind: 'read',
      rawInput: {},
    });
    expect(pathlessRead.context).toMatchObject({
      capability: 'file_read',
      paths: [],
      outside_workspace: false,
    });
    expect(runnerAcceptsGrantApproval(pathlessRead)).toBe(false);
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        { tool_kind: 'read', red_line: false, context: pathlessRead.context },
      ),
    ).toBe('ask_server');
    const pathlessWrite = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_pathless_write',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: {},
    });
    expect(pathlessWrite.context).toMatchObject({
      capability: 'file_write',
      paths: [],
      outside_workspace: false,
    });
    expect(runnerAcceptsGrantApproval(pathlessWrite)).toBe(false);
    const pathlessCoordinator = new PermissionCoordinator({ send: () => true, timeoutMs: 1000 });
    const pathlessPending = pathlessCoordinator.request(
      pathlessWrite,
      new AbortController().signal,
    );
    pathlessCoordinator.handleDecision({
      type: 'permission_decision',
      protocol_version: '1.0',
      dispatch_id: 'dsp_ctx_pathless_write',
      request_id: pathlessCoordinator.getPendingRequests()[0]!.request_id,
      decision: 'approved',
      decision_source: 'grant',
    });
    await expect(pathlessPending).resolves.toBe('rejected');

    // Windows alias/reserved segments are rejected as malformed, failing closed.
    const aliased = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_alias',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: { paths: ['src/CON', 'src/foo.'] },
    });
    expect(aliased.context).toMatchObject({
      paths: [],
      outside_workspace: true,
    });

    // Raw relative aliases are validated before any lexical resolution; root targets and
    // empty/non-string locations are malformed instead of being collapsed or silently dropped.
    for (const badPaths of [
      ['docs/../src/a.ts'],
      ['./src/a.ts'],
      ['src//a.ts'],
      ['src/a.ts/'],
      [' src/a.ts'],
      ['src/a.ts '],
      ['.', 'src/a.ts'],
    ]) {
      const malformed = buildRunnerPermissionRequest({
        dispatchId: 'dsp_ctx_malformed',
        workspacePath: workspace,
        toolKind: 'edit',
        rawInput: { paths: badPaths },
      });
      expect(malformed.context, badPaths.join('|')).toMatchObject({
        capability: 'unknown',
        paths: [],
        outside_workspace: true,
      });
      expect(malformed.red_line).toBe(true);
    }
    const emptyLocation = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_empty_location',
      workspacePath: workspace,
      toolKind: 'read',
      locations: [{ path: '' }, { path: 'src/a.ts' }],
    });
    expect(emptyLocation.context).toMatchObject({
      capability: 'unknown',
      paths: [],
      outside_workspace: true,
    });
    expect(emptyLocation.red_line).toBe(true);
    const malformedLocationList = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_malformed_locations',
      workspacePath: workspace,
      toolKind: 'edit',
      locations: { length: 1, 0: { path: 'src/a.ts' } },
    });
    expect(malformedLocationList.context).toMatchObject({
      capability: 'unknown',
      paths: [],
      outside_workspace: true,
    });
    expect(malformedLocationList.red_line).toBe(true);
    const rootTarget = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_root_target',
      workspacePath: workspace,
      toolKind: 'read',
      locations: [{ path: workspace }],
    });
    expect(rootTarget.context).toMatchObject({
      capability: 'unknown',
      paths: [],
      outside_workspace: true,
    });
    expect(rootTarget.red_line).toBe(true);

    // Even a hand-built request with non-canonical read paths is not locally auto-approved.
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        {
          tool_kind: 'read',
          red_line: false,
          context: {
            workspace_path: workspace,
            capability: 'file_read',
            target_summary: 'read',
            paths: ['./src/a.ts'],
            outside_workspace: false,
          },
        },
      ),
    ).toBe('ask_server');
    expect(
      runnerAcceptsGrantApproval(
        buildRunnerPermissionRequest({
          dispatchId: 'dsp_ctx_redline',
          workspacePath: workspace,
          toolKind: 'execute',
          rawInput: { capability: 'payment', payment: { operation: 'purchase' } },
        }),
      ),
    ).toBe(false);

    const coordinator = new PermissionCoordinator({ send: () => true, timeoutMs: 1000 });
    const pending = coordinator.request(
      buildRunnerPermissionRequest({
        dispatchId: 'dsp_ctx_grant',
        workspacePath: workspace,
        toolKind: 'edit',
        rawInput: { paths: ['src/a.ts'], payment: { operation: 'purchase' } },
      }),
      new AbortController().signal,
    );
    coordinator.handleDecision({
      type: 'permission_decision',
      protocol_version: '1.0',
      dispatch_id: 'dsp_ctx_grant',
      request_id: coordinator.getPendingRequests()[0]!.request_id,
      decision: 'approved',
      decision_source: 'grant',
    });
    await expect(pending).resolves.toBe('rejected');
    // Contradictory protected metadata is never treated as a project capability, even if a
    // malformed/foreign frame claims file_write.
    const contradictory = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_contradictory',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: {
        capability: 'file_write',
        paths: ['src/a.ts'],
        credential: { operation: 'export' },
      },
    });
    expect(contradictory.context).toMatchObject({
      capability: 'credential',
      credential: { operation: 'export' },
    });
    expect(contradictory.red_line).toBe(true);
    expect(runnerAcceptsGrantApproval(contradictory)).toBe(false);
    expect(
      runnerAcceptsGrantApproval({
        ...contradictory,
        red_line: false,
        context: {
          ...contradictory.context!,
          capability: 'file_write',
          credential: { operation: 'export' },
        },
      }),
    ).toBe(false);
    expect(
      runnerAcceptsGrantApproval({
        ...inside,
        red_line: false,
        risk_tier: 'high',
        red_line_reasons: [],
      }),
    ).toBe(false);
    expect(
      runnerAcceptsGrantApproval({
        ...inside,
        red_line: false,
        risk_tier: 'medium',
        red_line_reasons: ['payment'],
      }),
    ).toBe(false);
    expect(
      RunnerPermissionRequestSchema.safeParse({
        ...inside,
        context: { ...inside.context!, paths: ['src\\evil.sh'] },
      }).success,
    ).toBe(false);
    if (process.platform !== 'win32') {
      const backslashFilename = buildRunnerPermissionRequest({
        dispatchId: 'dsp_ctx_posix_backslash',
        workspacePath: workspace,
        toolKind: 'edit',
        rawInput: { paths: ['src\\evil.sh'] },
      });
      expect(backslashFilename.context).toMatchObject({
        capability: 'unknown',
        outside_workspace: true,
        paths: [],
      });
      expect(backslashFilename.red_line).toBe(true);
    }
    // Overflow, oversized and malformed paths fail closed as unknown instead of being
    // silently truncated into a valid in-scope request.
    const overflowPaths = Array.from({ length: 33 }, (_, idx) => `src/f${idx}.ts`);
    const overflow = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_overflow',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: { paths: overflowPaths },
    });
    expect(overflow).toMatchObject({
      red_line: true,
      risk_tier: 'high',
    });
    expect(overflow.context).toMatchObject({
      capability: 'unknown',
      paths: [],
      outside_workspace: true,
    });
    expect(runnerAcceptsGrantApproval(overflow)).toBe(false);
    expect(() => RunnerPermissionRequestSchema.parse(overflow)).not.toThrow();
    const oversized = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_oversized',
      workspacePath: workspace,
      toolKind: 'edit',
      rawInput: { paths: [`src/${'a'.repeat(520)}.ts`] },
    });
    expect(oversized.context).toMatchObject({
      capability: 'unknown',
      paths: [],
      outside_workspace: true,
    });
    expect(oversized.red_line).toBe(true);
    // Non-canonical workspace roots never produce a structured context (legacy checkpoint).
    const relativeWorkspace = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_relative',
      workspacePath: 'relative/workspace',
      toolKind: 'edit',
      rawInput: { paths: ['src/a.ts'] },
    });
    expect(relativeWorkspace.context).toBeUndefined();
    expect(() => RunnerPermissionRequestSchema.parse(relativeWorkspace)).not.toThrow();
    // OS-specific separator normalization: backslash is a literal POSIX filename character.
    const canonicalWorkspace = resolveWorkspaceRequest(
      validateAllowedWorkspaces([workspace]),
      workspace,
    );
    const canonicalRequest = buildRunnerPermissionRequest({
      dispatchId: 'dsp_ctx_canonical',
      workspacePath: canonicalWorkspace,
      toolKind: 'edit',
      rawInput: { paths: ['src/a.ts'] },
    });
    expect(canonicalRequest.context).toMatchObject({
      capability: 'file_write',
      paths: ['src/a.ts'],
    });
    // Local read-only auto-approval also fails closed when protected metadata is present.
    expect(
      evaluateLocalPermission(
        { auto_approve_read_only_kinds: ['read'] },
        {
          tool_kind: 'read',
          red_line: false,
          context: {
            workspace_path: workspace,
            capability: 'file_read',
            target_summary: 'read with payment metadata',
            paths: ['src/a.ts'],
            outside_workspace: false,
            payment: { operation: 'purchase' },
          },
        },
      ),
    ).toBe('ask_server');
    const legacyCoordinator = new PermissionCoordinator({ send: () => true, timeoutMs: 1000 });
    const legacyPending = legacyCoordinator.request(
      buildRunnerPermissionRequest({
        dispatchId: 'dsp_ctx_user',
        workspacePath: workspace,
        toolKind: 'execute',
        rawInput: { capability: 'payment', payment: { operation: 'purchase' } },
      }),
      new AbortController().signal,
    );
    legacyCoordinator.handleDecision({
      type: 'permission_decision',
      protocol_version: '1.0',
      dispatch_id: 'dsp_ctx_user',
      request_id: legacyCoordinator.getPendingRequests()[0]!.request_id,
      decision: 'approved',
    });
    await expect(legacyPending).resolves.toBe('approved');
  });

  it('clamps malformed ACP permission payloads and fails closed if send throws', async () => {
    const empty = buildRunnerPermissionRequest({
      dispatchId: 'dsp_perm_malformed',
      toolKind: '',
      title: '',
      options: [{ optionId: '', name: '', kind: '' }],
    });
    expect(() => RunnerPermissionRequestSchema.parse(empty)).not.toThrow();
    expect(empty.tool_kind).toBe('other');
    expect(empty.options).toEqual([]);

    const long = buildRunnerPermissionRequest({
      dispatchId: 'dsp_perm_malformed',
      toolKind: 'x'.repeat(200),
      title: 't'.repeat(300),
      options: [{ optionId: 'o'.repeat(200), name: 'n'.repeat(200), kind: 'k'.repeat(200) }],
    });
    const parsed = RunnerPermissionRequestSchema.parse(long);
    expect(parsed.tool_kind.length).toBeLessThanOrEqual(80);
    expect(parsed.title.length).toBeLessThanOrEqual(200);
    expect(parsed.options).toHaveLength(1);
    expect(parsed.options[0]!.option_id.length).toBeLessThanOrEqual(120);
    expect(parsed.options[0]!.name.length).toBeLessThanOrEqual(160);
    expect(parsed.options[0]!.kind.length).toBeLessThanOrEqual(80);

    const coordinator = new PermissionCoordinator({
      send: () => {
        throw new Error('malformed frame');
      },
      timeoutMs: 1000,
    });
    const decision = await coordinator.request(empty, new AbortController().signal);
    expect(decision).toBe('rejected');
    expect(coordinator.getPendingRequests()).toEqual([]);
  });
});

describe('ailora-runner ACP client and process trees', () => {
  it('runs fake ACP agent, writes workspace artifact and sanitizes child env', async () => {
    const workspace = makeTemp('ailora-acp-ws-');
    const client = new AcpClient({
      command: process.execPath,
      args: [FIXTURE],
      cwd: workspace,
      env: buildSanitizedChildEnv({ PATH: process.env['PATH'], FAKE_LOCAL_CREDENTIAL: 'sk-leak' }),
    });
    const updates: string[] = [];
    try {
      const res = await client.start('create result ENV_PROBE', {
        onUpdate: (params) => updates.push(JSON.stringify(params)),
        onPermissionRequest: async () => 'rejected',
      });
      expect(res.stopReason).toBe('end_turn');
      expect(updates.length).toBeGreaterThan(0);
      expect(existsSync(join(workspace, 'result.md'))).toBe(true);
      expect(readFileSync(join(workspace, 'env-probe.txt'), 'utf8')).toBe('clean=true');
    } finally {
      await client.kill();
    }
  });

  it('round-trips ACP permission callbacks for approval and rejection', async () => {
    const workspace = makeTemp('ailora-acp-perm-');
    const approved = new AcpClient({
      command: process.execPath,
      args: [FIXTURE],
      cwd: workspace,
      env: buildSanitizedChildEnv({ PATH: process.env['PATH'] }),
    });
    try {
      const res = await approved.start('ASK_PERMISSION', {
        onUpdate: () => undefined,
        onPermissionRequest: async (params) => {
          expect(params.toolCall?.rawInput).toBeTruthy();
          return 'approved';
        },
      });
      expect(res.stopReason).toBe('end_turn');
      expect(readFileSync(join(workspace, 'result-permission.md'), 'utf8')).toContain('approved');
    } finally {
      await approved.kill();
    }
    rmSync(join(workspace, 'result-permission.md'), { force: true });
    const rejected = new AcpClient({
      command: process.execPath,
      args: [FIXTURE],
      cwd: workspace,
      env: buildSanitizedChildEnv({ PATH: process.env['PATH'] }),
    });
    try {
      const res = await rejected.start('ASK_PERMISSION', {
        onUpdate: () => undefined,
        onPermissionRequest: async () => 'rejected',
      });
      expect(res.stopReason).toBe('cancelled');
      expect(existsSync(join(workspace, 'result-permission.md'))).toBe(false);
    } finally {
      await rejected.kill();
    }
  });

  it('kills a spawned process tree (agent + child processes)', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(`${process.pid} ${c.pid}`);setInterval(()=>{},1000);",
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );
    const line = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('no pid output')), 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
    });
    const [parentPid, childPid] = line
      .trim()
      .split(/\s+/)
      .map((value) => Number.parseInt(value, 10));
    expect(parentPid).toBeGreaterThan(0);
    expect(childPid).toBeGreaterThan(0);
    await killProcessTree(child, { graceMs: 400 });
    // Wait briefly for Windows taskkill / POSIX reap.
    const deadline = Date.now() + 8000;
    while ((processIsAlive(parentPid) || processIsAlive(childPid)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(processIsAlive(parentPid)).toBe(false);
    expect(processIsAlive(childPid)).toBe(false);
  });

  it('kills orphaned grandchildren after the process-tree leader has already exited', async () => {
    const grandchildSpawnOptions =
      process.platform === 'win32' ? "{stdio:'ignore',detached:true}" : "{stdio:'ignore'}";
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],${grandchildSpawnOptions});console.log(String(c.pid));setTimeout(()=>process.exit(0),50);`,
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );
    const line = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('no grandchild pid output')), 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
    });
    const grandchildPid = Number.parseInt(line.trim(), 10);
    expect(grandchildPid).toBeGreaterThan(0);
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    expect(processIsAlive(grandchildPid)).toBe(true);
    try {
      await killProcessTree(child, { graceMs: 400 });
      const deadline = Date.now() + 8000;
      while (processIsAlive(grandchildPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(processIsAlive(grandchildPid)).toBe(false);
    } finally {
      if (processIsAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // best effort cleanup if the assertion failed
        }
      }
    }
  });

  // POSIX killProcessTree terminates the isolated process group; a detached grandchild that
  // creates its own session escapes that group. The Job Object guarantee is Windows-specific.
  (process.platform === 'win32' ? it : it.skip)(
    'managed Windows job kills leader-alive detached grandchild after its intermediate parent exited',
    async () => {
      const midScript =
        "const {spawn}=require('node:child_process');" +
        "const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});" +
        'console.log(String(g.pid));setTimeout(()=>process.exit(0),120);';
      const leaderScript =
        "const {spawn}=require('node:child_process');" +
        `const mid=spawn(process.execPath,['-e',${JSON.stringify(midScript)}],{stdio:['ignore','pipe','ignore'],detached:${process.platform === 'win32' ? 'true' : 'false'}});` +
        "let b='';mid.stdout.on('data',(d)=>{b+=d;const nl=b.indexOf('\\n');if(nl>=0)console.log(String(mid.pid)+' '+b.slice(0,nl).trim());});" +
        'setInterval(()=>{},1000);';
      const child = spawnManagedProcess({
        command: process.execPath,
        args: ['-e', leaderScript],
        cwd: process.cwd(),
        env: { ...buildSanitizedChildEnv({ PATH: process.env['PATH'] }) },
      });
      const line = await new Promise<string>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(
          () => reject(new Error('no intermediate/grandchild pid output')),
          15_000,
        );
        child.stderr.on('data', (chunk: Buffer | string) => {
          buf += String(chunk);
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl));
          }
        });
      });
      const [midPid, grandchildPid] = line
        .trim()
        .split(/\s+/)
        .map((value) => Number.parseInt(value, 10));
      expect(midPid).toBeGreaterThan(0);
      expect(grandchildPid).toBeGreaterThan(0);
      try {
        // Wait until the intermediate process has exited while the leader stays alive and the
        // detached grandchild remains alive (no live ParentProcessId chain from leader to it).
        const exitedDeadline = Date.now() + 10_000;
        while (processIsAlive(midPid) && Date.now() < exitedDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(processIsAlive(midPid)).toBe(false);
        expect(processIsAlive(grandchildPid)).toBe(true);
        expect(child.pid && processIsAlive(child.pid)).toBe(true);
        await killProcessTree(child, {
          graceMs: 400,
          managedJob: process.platform === 'win32',
        });
        const deadline = Date.now() + 10_000;
        while (
          (processIsAlive(grandchildPid) ||
            (child.pid !== undefined && processIsAlive(child.pid))) &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(processIsAlive(grandchildPid)).toBe(false);
        expect(child.pid !== undefined && processIsAlive(child.pid)).toBe(false);
      } finally {
        await killProcessTree(child, {
          graceMs: 400,
          managedJob: process.platform === 'win32',
        });
        if (processIsAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {
            // best effort cleanup if the assertion failed
          }
        }
      }
    },
  );

  it('ADR-0111 BLOCK-2: fs/read_text_file enforces maxFsReadBytes and rejects non-regular files (dir / POSIX FIFO) without blocking', async () => {
    const workspace = makeTemp('ailora-runner-acp-read-');
    writeFileSync(join(workspace, 'large.txt'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'utf8');
    mkdirSync(join(workspace, 'subdir'));

    const responses: Array<{
      readonly id: number;
      readonly result?: unknown;
      readonly error?: { readonly code: number; readonly message: string };
    }> = [];
    const client = new AcpClient({
      command: process.execPath,
      args: [],
      cwd: workspace,
      env: {},
      maxFsReadBytes: 12,
    });
    const priv = client as unknown as {
      respond(id: number, result: unknown): void;
      respondError(id: number, code: number, message: string): void;
      handleIncomingRequest(
        id: number,
        method: string,
        params: Record<string, unknown>,
      ): Promise<void>;
    };
    priv.respond = (id, result) => {
      responses.push({ id, result });
    };
    priv.respondError = (id, code, message) => {
      responses.push({ id, error: { code, message } });
    };

    // Bounded regular-file read
    await priv.handleIncomingRequest(1, 'fs/read_text_file', { path: 'large.txt' });
    expect(responses[0]).toEqual({ id: 1, result: { content: 'ABCDEFGHIJKL' } });

    // Non-regular file (directory) rejected cleanly
    await priv.handleIncomingRequest(2, 'fs/read_text_file', { path: 'subdir' });
    expect(responses[1]?.error?.code).toBe(-32001);

    // POSIX FIFO (named pipe) must fail immediately via O_NONBLOCK without deadlocking
    if (process.platform !== 'win32') {
      const fifoPath = join(workspace, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      const t0 = Date.now();
      await priv.handleIncomingRequest(3, 'fs/read_text_file', { path: 'pipe.fifo' });
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(responses[2]?.error?.code).toBe(-32001);
      expect(responses[2]?.error?.message).toBe('ERR_VALIDATION');
    }
  });
});
