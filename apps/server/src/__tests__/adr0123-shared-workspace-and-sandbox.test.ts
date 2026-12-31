import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileConflictDetailsSchema,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  SHARED_WORKSPACE_SUBDIRS,
} from '@ailora/protocol';
import {
  ApprovalGate,
  ConnectorPolicyStore,
  PreapprovalStore,
  classifyPermissionRequest,
  isOwnWorkspaceReversibleSandboxAction,
} from '../approval/index.js';
import {
  LocalWorkspaceExecClient,
  McpRuntimeManager,
  buildOsSandboxRuntimeConfig,
  buildSharedWorkspaceSandboxPolicy,
  ensureBwrapHostMountpoints,
  executeMcpToolAction,
  saveQuarantinedDownload,
  wrapSpawnSpecWithOsSandbox,
} from '../capabilities/index.js';
import { recordHostHtmlSmokeReceipt } from '../config/html-smoke-receipt.js';
import {
  allocateSubagentRunCwd,
  ensureSharedWorkspaceLayout,
  projectGoalWorkspaceToSharedDir,
  resolveLegacyTaskPathReadOnly,
  resolveWorkspacePath,
} from '../config/shared-workspace.js';
import { searchSharedWorkspaceFiles } from '../config/workspace-fs.js';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  McpServerStore,
  PluginService,
  commitGoalChanges,
  openAiloraDatabase,
  rollbackGoalWorkspace,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { resetSharedWorkspaceForDayZero } from '../interaction/routes/system-routes.js';
import { ModelGateway } from '../llm/index.js';
import { createSqliteFallbackDeskBridge, findOrCreateWatchGoal } from '../orchestrator/index.js';
import {
  getSharedWorkspaceDiskMetrics,
  getWorkspaceStorageStats,
  runNightlyHousekeeping,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../worker/adapter.js';
import {
  cleanupSubagentGitWorktree,
  listActiveSubagentGitWorktrees,
  prepareSubagentGitWorktree,
  runUnifiedGitAction,
} from '../worker/git-tool.js';
import { createWorkerToolsContext } from '../worker/tools/context.js';
import { createPublishTool } from '../worker/tools/delivery-tools.js';
import { createFsTools } from '../worker/tools/fs-tools.js';
import { createMcpTools } from '../worker/tools/mcp-tools.js';
import { createShellJobTool } from '../worker/tools/shell-job-tool.js';
import {
  resolveCanonicalHostSkillsStore,
  type WorkerToolsSessionState,
} from '../worker/tools/skill-scope.js';
import { createWorkspaceSnapshotTool } from '../worker/tools/vcs-tools.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createBaseHarness(prefix = 'ailora-adr0123-wsc-') {
  const dir = makeTempDir(prefix);
  const db = openAiloraDatabase({ dbPath: join(dir, 'data', 'ailora.db') });
  runMigrations(db);
  cleanups.push(() => db.close());

  const vault = new SealedVault(join(dir, 'vault', 'vault.enc'), new SecretRedactor());
  vault.create('adr0123-wsc-test-master-key-0123456789');
  vault.setSecret('cred://openai', 'sk-test-adr0123');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'mock-chat',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
  });

  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  return { dir, db, vault, gateway, approvalGate, preapprovalStore, connectorPolicy };
}

function makeFreshSessionState(): WorkerToolsSessionState {
  return {
    readHashes: new Map(),
    writtenPaths: new Set(),
    writtenContentHashes: new Map(),
    deliverables: [],
    finishSummary: null,
    finishAccepted: false,
    pendingApproval: null,
    pendingCheckpoint: null,
    pendingPaymentReconfirm: null,
    pendingBrowserTakeover: null,
    activeSkillScope: null,
    sandboxScopeCleanupFailed: false,
    toolCalls: 0,
    capabilityBlockedEvents: [],
  };
}

function seedRunRow(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly status?: string | undefined;
    readonly agentRole?: string | undefined;
    readonly workspaceCwd?: string | undefined;
    readonly threadId?: string | undefined;
  },
): void {
  const now = new Date().toISOString();
  const threadId = input.threadId ?? 'thread_main';
  db.prepare(
    `INSERT OR IGNORE INTO threads (id, kind, title, pinned, created_at, updated_at)
     VALUES (?, 'main', '主线', 1, ?, ?)`,
  ).run(threadId, now, now);
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status, agent_role, workspace_cwd, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'react', ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    threadId,
    `idem_${input.id}`,
    `trace_${input.id}`,
    input.id,
    input.status ?? 'running',
    input.agentRole ?? 'worker',
    input.workspaceCwd ?? null,
    now,
    now,
  );
}

function toPosixNorm(p: string): string {
  return resolve(p).replace(/\\/g, '/').toLowerCase();
}

function isSameOrAncestor(ancestor: string, descendant: string): boolean {
  const a = toPosixNorm(ancestor).replace(/\/+$/, '');
  const d = toPosixNorm(descendant).replace(/\/+$/, '');
  return a === d || d.startsWith(`${a}/`);
}

async function execTool<T = Record<string, unknown>>(
  toolDef:
    { readonly execute?: ((input: never, options: never) => unknown) | undefined } | undefined,
  input: Record<string, unknown>,
  id = 'tc',
): Promise<T> {
  return (await toolDef!.execute!(
    input as never,
    { toolCallId: id, messages: [], context: {} } as never,
  )) as T;
}

describe('ADR-0123 WS-C: Shared Workspace, Sandbox Hardening, MCP, Tools, Housekeeping & Backup', () => {
  it('1. initializes canonical shared workspace layout (NO duplicate workspace/skills/), allocates safe subagent cwds, and keeps legacy tasks read-only', () => {
    const dir = makeTempDir('ailora-wsc-layout-');
    const layout = ensureSharedWorkspaceLayout(dir);

    for (const sub of SHARED_WORKSPACE_SUBDIRS) {
      expect(existsSync(join(layout.rootAbs, sub))).toBe(true);
    }
    expect(existsSync(layout.toolOutputsAbs)).toBe(true);
    expect(existsSync(layout.mediaScratchAbs)).toBe(true);
    // IRON RULE: NO duplicate workspace/skills/ directory.
    expect(existsSync(join(layout.rootAbs, 'skills'))).toBe(false);

    const cwd = allocateSubagentRunCwd(dir, 'My Researcher!!/../../etc', 'run_abc123456789');
    expect(cwd.dataRelPath).toMatch(/^workspace\/runs\/[a-z0-9-]+-[a-z0-9]+$/);
    expect(existsSync(cwd.absPath)).toBe(true);

    const validPath = resolveWorkspacePath(dir, 'projects/demo/index.ts');
    expect(validPath.workspaceRelPath).toBe('projects/demo/index.ts');
    expect(validPath.dataRelPath).toBe('workspace/projects/demo/index.ts');

    // Path traversal & symlink escapes rejected
    expect(() => resolveWorkspacePath(dir, '../vault/vault.enc')).toThrow();
    expect(() => resolveWorkspacePath(dir, '../../etc/passwd')).toThrow();

    // Legacy tasks/ stays read-only accessible
    const legacyDir = join(dir, 'tasks', 'run_legacy_1');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'summary.md'), '# Legacy Run', 'utf8');
    const legacy = resolveLegacyTaskPathReadOnly(dir, 'tasks/run_legacy_1/summary.md');
    expect(readFileSync(legacy.absPath, 'utf8')).toBe('# Legacy Run');
    expect(() => resolveLegacyTaskPathReadOnly(dir, 'tasks/../../vault.enc')).toThrow();

    // Quarantine & capability boundaries accept shared workspace paths
    const saved = saveQuarantinedDownload({
      dataDir: dir,
      runId: 'run_q1',
      workspaceSubdir: cwd.dataRelPath,
      filename: 'dataset.csv',
      mimeType: 'text/csv',
      content: Buffer.from('a,b\n1,2\n', 'utf8'),
    });
    expect(saved.quarantine_path).toContain(`${cwd.dataRelPath}/quarantine/`);
    expect(existsSync(join(dir, saved.quarantine_path.replace(/^\/+/, '')))).toBe(true);

    expect(
      isOwnWorkspaceReversibleSandboxAction({
        connector: 'sandbox',
        destination: cwd.dataRelPath,
        use_case: 'worker_shell_exec',
        run_id: 'run_q1',
        risk_tier: 'medium',
      }),
    ).toBe(true);
    expect(
      isOwnWorkspaceReversibleSandboxAction({
        connector: 'sandbox',
        destination: 'workspace/goals/goal_1',
        use_case: 'worker_shell_exec',
        run_id: 'run_q1',
        risk_tier: 'medium',
      }),
    ).toBe(false);
    expect(
      classifyPermissionRequest({
        connector: 'sandbox',
        destination: 'workspace/goals/goal_1/notes.md',
        use_case: 'worker_shell_exec',
        run_id: 'run_q1',
        risk_tier: 'medium',
      }).capability,
    ).toBe('project');
  });

  it('2. projects Goal workspaces into workspace/goals/<id>/ preserving CAS commit/rollback and excludes noisy/secret paths in workspace search', () => {
    const { dir, db } = createBaseHarness('ailora-wsc-goals-');
    ensureSharedWorkspaceLayout(dir);

    const { goal } = findOrCreateWatchGoal(db, {
      title: 'Q3 Roadmap',
      threadId: 'thread_main',
      nowIso: new Date().toISOString(),
    });

    const rev1 = commitGoalChanges(db, dir, {
      goalId: goal.id,
      baseRev: 0,
      messageMd: 'initial roadmap',
      actor: 'user',
      changes: [
        {
          path: 'plan.md',
          op: 'write',
          content: '# Q3 Roadmap\nAlpha milestone searchable-needle\n',
        },
        { path: 'notes/draft.txt', op: 'write', content: 'draft details' },
      ],
    });
    expect(rev1.ok).toBe(true);

    const proj1 = projectGoalWorkspaceToSharedDir(db, dir, { goalId: goal.id });
    expect(proj1.rev).toBe(1);
    expect(readFileSync(join(dir, 'workspace', 'goals', goal.id, 'plan.md'), 'utf8')).toContain(
      'searchable-needle',
    );
    expect(existsSync(join(dir, 'workspace', 'goals', goal.id, 'AILORA_README.md'))).toBe(true);

    const rev2 = commitGoalChanges(db, dir, {
      goalId: goal.id,
      baseRev: 1,
      messageMd: 'update roadmap',
      actor: 'user',
      changes: [
        { path: 'plan.md', op: 'write', content: '# Q3 Roadmap v2\nUpdated milestone\n' },
        { path: 'extra.md', op: 'write', content: 'temporary file' },
      ],
    });
    expect(rev2.ok).toBe(true);
    projectGoalWorkspaceToSharedDir(db, dir, { goalId: goal.id });
    expect(existsSync(join(dir, 'workspace', 'goals', goal.id, 'extra.md'))).toBe(true);

    // CAS Rollback back to rev 1 -> re-projection restores rev 1 and removes extra.md
    const rolled = rollbackGoalWorkspace(db, {
      goalId: goal.id,
      rev: 1,
      actor: 'user',
    });
    expect(rolled.head_rev).toBe(1);
    projectGoalWorkspaceToSharedDir(db, dir, { goalId: goal.id });
    expect(readFileSync(join(dir, 'workspace', 'goals', goal.id, 'plan.md'), 'utf8')).toContain(
      'searchable-needle',
    );
    expect(existsSync(join(dir, 'workspace', 'goals', goal.id, 'extra.md'))).toBe(false);

    // Searchable vs excluded paths in shared workspace search (/api/search backend)
    mkdirSync(join(dir, 'workspace', 'projects', 'app', 'node_modules', 'pkg'), {
      recursive: true,
    });
    mkdirSync(join(dir, 'workspace', 'projects', 'app', '.venv', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'projects', 'app', 'venv', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'projects', 'app', '__pycache__'), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'runs', 'worker-12345678'), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'files'), { recursive: true });
    mkdirSync(join(dir, 'memory'), { recursive: true });

    writeFileSync(
      join(dir, 'workspace', 'projects', 'app', 'README.md'),
      'Project searchable-needle doc',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', 'files', 'brief.md'),
      'Shared file searchable-needle doc',
      'utf8',
    );
    // Excluded directories containing the exact same needle
    writeFileSync(
      join(dir, 'workspace', 'projects', 'app', 'node_modules', 'pkg', 'index.js'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', 'projects', 'app', '.venv', 'lib', 'mod.py'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', 'projects', 'app', 'venv', 'lib', 'mod.py'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', 'projects', 'app', '__pycache__', 'mod.pyc'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', 'runs', 'worker-12345678', 'out.txt'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(
      join(dir, 'workspace', '.scratch', 'tool-outputs', 'spill.txt'),
      'searchable-needle',
      'utf8',
    );
    writeFileSync(join(dir, 'memory', 'secret.md'), 'searchable-needle', 'utf8');

    const hits = searchSharedWorkspaceFiles(dir, 'searchable-needle', { maxResults: 20 });
    const paths = hits.map((h) => h.path);
    expect(paths).toContain('/workspace/projects/app/README.md');
    expect(paths).toContain('/workspace/files/brief.md');
    expect(paths).toContain(`/workspace/goals/${goal.id}/plan.md`);
    for (const excluded of [
      'node_modules',
      '.venv',
      '/venv/',
      '__pycache__',
      '/runs/',
      '/.scratch/',
      '/memory/',
    ]) {
      expect(paths.some((p) => p.includes(excluded))).toBe(false);
    }
  });

  it('3. enforces Linux bwrap 0.9.0 security (vault/data/data/ailora.db*/memory blocked, workspace writable zero EROFS, canonical skills --ro-bind, research kernel read-only)', async () => {
    const linuxDataDir = '/var/lib/ailora';
    const linuxWorkspaceRoot = `${linuxDataDir}/workspace`;
    const hostSkillDir = `${linuxWorkspaceRoot}/plugins/csv-analyzer`;
    const mountpointTarget = `${linuxDataDir}/cache/local-exec-skills/job1-skills/csv-analyzer`;

    // ensureBwrapHostMountpoints rejects root-level /skills/* mountpoints that fail under --ro-bind / /
    expect(() =>
      ensureBwrapHostMountpoints([{ source: hostSkillDir, target: '/skills/csv-analyzer' }]),
    ).toThrow(/Disallowed root-level bwrap bind target/);
    if (process.platform !== 'win32') {
      const realTmp = makeTempDir('ailora-wsc-mp-');
      const mpTarget = join(realTmp, 'cache', 'local-exec-skills', 'job1', 'csv-analyzer');
      ensureBwrapHostMountpoints([{ source: realTmp, target: mpTarget }], realTmp);
      expect(existsSync(mpTarget)).toBe(true);
    }

    // A) Writable main/worker shared workspace policy (Linux bwrap 0.9.0)
    const rwPolicy = buildSharedWorkspaceSandboxPolicy({
      dataDir: linuxDataDir,
      role: 'worker',
      runHomeDir: `${linuxDataDir}/local-exec-home/run_rw`,
      cacheDir: `${linuxDataDir}/local-exec-cache`,
      extraReadPaths: [mountpointTarget],
      platform: 'linux',
    });
    const rwCfg = buildOsSandboxRuntimeConfig({
      dataDir: linuxDataDir,
      allowWritePaths: [
        ...rwPolicy.allowWritePaths,
        `${linuxDataDir}/vault`, // Defense-in-depth: secret root must be stripped
        `${linuxDataDir}/data`,
        `${linuxDataDir}/memory`,
      ],
      allowReadPaths: rwPolicy.allowReadPaths,
      readOnlyWorkspace: false,
      platform: 'linux',
    });
    const toPaths = (entries: ReadonlyArray<string | { readonly path: string }> | undefined) =>
      (entries ?? []).map((e) => (typeof e === 'string' ? e : e.path));
    const rwDenyRead = toPaths(rwCfg.filesystem?.denyRead).map(toPosixNorm);
    const rwDenyWrite = toPaths(rwCfg.filesystem?.denyWrite).map(toPosixNorm);
    const rwAllowWrite = toPaths(rwCfg.filesystem?.allowWrite).map(toPosixNorm);

    // Secrets & DB strictly blocked in BOTH denyRead and denyWrite, never in allowWrite
    for (const secretSuffix of [
      '/vault',
      '/data',
      '/data/ailora.db',
      '/data/ailora.db-wal',
      '/data/ailora.db-shm',
      '/memory',
      '/ailora.db',
      '/seal.key',
      '/local-runner',
      '/voice',
    ]) {
      expect(rwDenyRead.some((p) => p.endsWith(secretSuffix))).toBe(true);
      expect(rwDenyWrite.some((p) => p.endsWith(secretSuffix))).toBe(true);
      expect(rwAllowWrite.some((p) => p.endsWith(secretSuffix))).toBe(false);
    }

    // Shared workspace writable -> ZERO EROFS (no denyWrite entry equals or is ancestor of allowWrite)
    expect(rwAllowWrite.some((p) => p === toPosixNorm(linuxWorkspaceRoot))).toBe(true);
    for (const wp of rwAllowWrite) {
      for (const dp of rwDenyWrite) {
        expect(
          isSameOrAncestor(dp, wp),
          `denyWrite "${dp}" must NOT equal or be ancestor of allowWrite "${wp}"`,
        ).toBe(false);
      }
    }
    // workspace/plugins, workspace/plugin-data, and legacy tasks/ remain protected in denyWrite
    expect(rwDenyWrite.some((p) => p.endsWith('/workspace/plugins'))).toBe(true);
    expect(rwDenyWrite.some((p) => p.endsWith('/workspace/plugin-data'))).toBe(true);
    expect(rwDenyWrite.some((p) => p.endsWith('/tasks'))).toBe(true);

    // Simulated Linux bwrap 0.9.0 argv verification with canonical skills --ro-bind before --dev /dev
    let capturedBwrapCmd = '';
    const wrappedRw = await wrapSpawnSpecWithOsSandbox({
      executable: '/bin/sh',
      args: ['-c', 'echo ok'],
      dataDir: linuxDataDir,
      allowWritePaths: rwPolicy.allowWritePaths,
      allowReadPaths: rwPolicy.allowReadPaths,
      readOnlyBinds: [{ source: hostSkillDir, target: mountpointTarget }],
      probeOverride: {
        mode: 'auto',
        supported: true,
        active: true,
        platform: 'linux',
        reason: 'linux_bwrap_ready',
      },
      wrapCommandFn: async (cmd) => {
        capturedBwrapCmd = `bwrap --ro-bind / / --bind '${linuxWorkspaceRoot}' '${linuxWorkspaceRoot}' --dev /dev -- /bin/sh -c '${cmd}'`;
        return capturedBwrapCmd;
      },
    });
    expect(wrappedRw.sandboxed).toBe(true);
    expect(wrappedRw.appliedReadOnlyBinds).toBe(true);
    const wrappedCmdStr = wrappedRw.args.join(' ');
    const roIdx = wrappedCmdStr.indexOf(`--ro-bind ${hostSkillDir} ${mountpointTarget}`);
    const roQuotedIdx = wrappedCmdStr.indexOf(`--ro-bind '${hostSkillDir}' '${mountpointTarget}'`);
    const effectiveRoIdx = roIdx >= 0 ? roIdx : roQuotedIdx;
    const devIdx = wrappedCmdStr.indexOf('--dev /dev');
    expect(effectiveRoIdx).toBeGreaterThan(-1);
    expect(devIdx).toBeGreaterThan(effectiveRoIdx);

    // B) research template (readOnlyWorkspace: true) -> kernel-enforced --ro-bind on entire workspace
    const roPolicy = buildSharedWorkspaceSandboxPolicy({
      dataDir: linuxDataDir,
      role: 'research',
      runHomeDir: `${linuxDataDir}/local-exec-home/run_ro`,
      cacheDir: `${linuxDataDir}/local-exec-cache`,
      platform: 'linux',
    });
    expect(roPolicy.readOnlyWorkspace).toBe(true);
    const roCfg = buildOsSandboxRuntimeConfig({
      dataDir: linuxDataDir,
      allowWritePaths: [...roPolicy.allowWritePaths, linuxWorkspaceRoot],
      allowReadPaths: roPolicy.allowReadPaths,
      readOnlyWorkspace: true,
      platform: 'linux',
    });
    const roAllowWrite = toPaths(roCfg.filesystem?.allowWrite).map(toPosixNorm);
    const roAllowRead = toPaths(roCfg.filesystem?.allowRead).map(toPosixNorm);
    const roDenyWrite = toPaths(roCfg.filesystem?.denyWrite).map(toPosixNorm);
    expect(roAllowWrite.some((p) => isSameOrAncestor(linuxWorkspaceRoot, p))).toBe(false);
    expect(roAllowRead.some((p) => p === toPosixNorm(linuxWorkspaceRoot))).toBe(true);
    expect(roDenyWrite.some((p) => p === toPosixNorm(linuxWorkspaceRoot))).toBe(true);
    // Isolated temp home/cache outside workspace remains writable
    expect(roAllowWrite.some((p) => p.endsWith('/local-exec-home/run_ro'))).toBe(true);

    // C) LocalWorkspaceExecClient runs in shared workspace subdir and exposes persistent workspace/tools PATH + VIRTUAL_ENV
    const harness = createBaseHarness('ailora-wsc-localexec-');
    const ws = ensureSharedWorkspaceLayout(harness.dir);
    mkdirSync(join(ws.subdirs.tools, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin'), {
      recursive: true,
    });
    const client = new LocalWorkspaceExecClient({
      dataDir: harness.dir,
      approvalGate: harness.approvalGate,
      preapprovalStore: harness.preapprovalStore,
      connectorPolicy: harness.connectorPolicy,
      baseEnv: { ...process.env, AILORA_OS_SANDBOX: 'off' },
    });
    cleanups.push(() => client.shutdown());
    const runCwd = allocateSubagentRunCwd(harness.dir, 'worker', 'run_exec_1');
    const execRes = await client.execJob(
      {
        job_id: 'job_shared_ws_1',
        run_id: 'run_exec_1',
        image: 'ailora-sandbox:latest',
        command: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({ws: process.env.AILORA_WORKSPACE_DIR, tools: process.env.AILORA_TOOLS_DIR, venv: process.env.VIRTUAL_ENV, pathHasTools: (process.env.PATH || "").includes("tools")}))',
        ],
        env_safe: {},
        workspace_subdir: runCwd.dataRelPath,
        timeout_ms: 15_000,
      },
      {
        use_case: 'worker_shell_exec',
        actor: 'test',
      },
    );
    expect(execRes.exit_code).toBe(0);
    const parsedEnv = JSON.parse(execRes.stdout.trim()) as {
      ws: string;
      tools: string;
      venv: string;
      pathHasTools: boolean;
    };
    expect(parsedEnv.ws).toContain('workspace');
    expect(parsedEnv.tools).toContain('tools');
    expect(parsedEnv.venv).toContain('.venv');
    expect(parsedEnv.pathHasTools).toBe(true);
  });

  it('4. shares one McpStdioPool, executes unified mcp(list|call), enforces research readOnlyHint filter, and propagates live disable & 3-strike quarantine', async () => {
    const { dir, db, vault, approvalGate, preapprovalStore, connectorPolicy, gateway } =
      createBaseHarness('ailora-wsc-mcp-');
    const mcpStore = new McpServerStore(db, dir);
    const created = mcpStore.createDirectServer(
      {
        name: 'docs-mcp',
        transport: 'streamable_http',
        endpoint_or_cmd: 'https://mcp.example.test/rpc',
        allowlist: ['mcp.example.test'],
        auth_mode: 'none',
        default_risk_tier: 'low',
        elicitation_policy: 'deny',
        confirmed: true,
      },
      'user',
    );
    const pluginService = new PluginService(db, dir);
    pluginService.ensureMigrated();
    const resolvedComp = pluginService.lookupMcpComponent({ serverName: 'docs-mcp' });
    expect(resolvedComp).toBeTruthy();

    let forceServerFail = false;
    const mockFetch: typeof fetch = async (_url, init) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const payload = bodyStr
        ? (JSON.parse(bodyStr) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
          })
        : {};
      const makeSse = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (payload.method === 'initialize') {
        return makeSse({
          jsonrpc: '2.0',
          id: payload.id ?? 1,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'docs-mcp', version: '1.0.0' },
          },
        });
      }
      if (payload.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (payload.method === 'tools/list') {
        if (forceServerFail) {
          return new Response('Internal error', { status: 500 });
        }
        return makeSse({
          jsonrpc: '2.0',
          id: payload.id ?? 2,
          result: {
            tools: [
              {
                name: 'search_docs',
                description: 'Read-only doc search',
                annotations: { readOnlyHint: true, destructiveHint: false },
                inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
              },
              {
                name: 'write_doc',
                description: 'Mutates docs',
                annotations: { readOnlyHint: false, destructiveHint: false },
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'nuke_doc',
                description: 'Destructive tool even with readOnlyHint=true',
                annotations: { readOnlyHint: true, destructiveHint: true },
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        });
      }
      if (payload.method === 'tools/call') {
        if (forceServerFail) {
          return makeSse({
            jsonrpc: '2.0',
            id: payload.id ?? 3,
            result: { isError: true, content: [{ type: 'text', text: 'boom' }] },
          });
        }
        return makeSse({
          jsonrpc: '2.0',
          id: payload.id ?? 3,
          result: { content: [{ type: 'text', text: `ok:${String(payload.params?.['name'])}` }] },
        });
      }
      return makeSse({ jsonrpc: '2.0', id: payload.id ?? 0, result: {} });
    };

    const manager = new McpRuntimeManager({
      db,
      dataDir: dir,
      vault,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transportFetch: mockFetch as never,
    });
    cleanups.push(() => manager.shutdown());

    // Single shared McpStdioPool across agents
    expect(manager.getSharedStdioPool()).toBe(manager.getSharedStdioPool());

    // Full list shows all 3 tools
    const allListed = await executeMcpToolAction(manager, {
      action: 'list',
      server: created.name,
      runId: 'run_mcp_main',
    });
    expect(allListed.action).toBe('list');
    if (allListed.action === 'list') {
      expect(allListed.tools?.map((t) => t.name)).toEqual(['search_docs', 'write_doc', 'nuke_doc']);
    }

    // research readOnlyOnly filter strictly allows ONLY readOnlyHint=true && destructiveHint!=true
    const roListed = await executeMcpToolAction(manager, {
      action: 'list',
      server: created.name,
      runId: 'run_mcp_research',
      readOnlyOnly: true,
    });
    if (roListed.action === 'list') {
      expect(roListed.tools?.map((t) => t.name)).toEqual(['search_docs']);
    }

    // readOnlyOnly call succeeds on search_docs
    const okCall = await executeMcpToolAction(manager, {
      action: 'call',
      server: created.name,
      tool: 'search_docs',
      args: { q: 'hello' },
      runId: 'run_mcp_research',
      readOnlyOnly: true,
    });
    expect(okCall.ok).toBe(true);

    // readOnlyOnly blocks write_doc and nuke_doc with ERR_POLICY_DENIED without incrementing consecutive_failures
    await expect(
      executeMcpToolAction(manager, {
        action: 'call',
        server: created.name,
        tool: 'write_doc',
        args: {},
        runId: 'run_mcp_research',
        readOnlyOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'ERR_POLICY_DENIED' });
    await expect(
      executeMcpToolAction(manager, {
        action: 'call',
        server: created.name,
        tool: 'nuke_doc',
        args: {},
        runId: 'run_mcp_research',
        readOnlyOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'ERR_POLICY_DENIED' });

    const compAfterPolicy = db
      .prepare(
        'SELECT consecutive_failures, status, enabled FROM plugin_components WHERE plugin_name = ? AND component_key = ?',
      )
      .get(resolvedComp!.row.plugin_name, resolvedComp!.row.component_key) as {
      consecutive_failures: number;
      status: string;
      enabled: number;
    };
    expect(compAfterPolicy.consecutive_failures).toBe(0);
    expect(compAfterPolicy.enabled).toBe(1);

    // Worker unified `mcp` tool in research mode also enforces readOnlyOnly
    seedRunRow(db, { id: 'run_mcp_worker', status: 'running' });
    const toolsCtx = createWorkerToolsContext({
      spec: {
        runId: 'run_mcp_worker',
        threadId: 'thread_main',
        traceId: 'trace_1',
        title: 'mcp',
        intent: 'test',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: 'workspace/runs/research-1',
        maxRounds: 5,
        maxCostUsd: 1,
        timeoutMs: 30_000,
        inputRefs: [],
        metadata: { template: 'research' },
      },
      ctx: {
        db,
        dataDir: dir,
        gateway,
        approvalGate,
        preapprovalStore,
        mcpManager: manager,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: join(dir, 'workspace', 'runs', 'research-1'),
      state: makeFreshSessionState(),
    });
    const mcpTools = createMcpTools(toolsCtx);
    const listedViaTool = await execTool<{ ok: boolean; tools: Array<{ name: string }> }>(
      mcpTools['mcp'],
      { action: 'list', server: 'docs-mcp' },
      'tc1',
    );
    expect(listedViaTool.ok).toBe(true);
    expect(listedViaTool.tools).toHaveLength(1);

    // 3 consecutive real failures -> auto-quarantined & immediately propagated to all agents
    forceServerFail = true;
    for (let i = 0; i < 3; i += 1) {
      await expect(
        executeMcpToolAction(manager, {
          action: 'list',
          server: created.name,
          runId: `run_fail_${i}`,
          forceRefresh: true,
        }),
      ).rejects.toThrow();
    }
    const quarantinedRow = db
      .prepare(
        'SELECT status, enabled, quarantine_reason FROM plugin_components WHERE plugin_name = ? AND component_key = ?',
      )
      .get(resolvedComp!.row.plugin_name, resolvedComp!.row.component_key) as {
      status: string;
      enabled: number;
      quarantine_reason: string;
    };
    expect(quarantinedRow.status).toBe('quarantined');
    expect(quarantinedRow.enabled).toBe(0);
    expect(quarantinedRow.quarantine_reason).toBe('consecutive_failures_3');
    forceServerFail = false;
    await expect(
      executeMcpToolAction(manager, {
        action: 'list',
        server: created.name,
        runId: 'run_after_quarantine',
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_DENIED' });
  });

  it('5. enforces fs-tools real-time SHA-256 optimistic lock (ERR_FILE_CONFLICT 409), research readOnly mode, and canonical skills store write rejection', async () => {
    const { dir, db, gateway, approvalGate, preapprovalStore } =
      createBaseHarness('ailora-wsc-fs-');
    const layout = ensureSharedWorkspaceLayout(dir);
    seedRunRow(db, { id: 'run_fs_1', status: 'running' });

    const wsSubdir = 'workspace/projects/lock-demo';
    const wsDir = join(dir, wsSubdir);
    mkdirSync(wsDir, { recursive: true });
    const targetFile = join(wsDir, 'notes.txt');
    writeFileSync(targetFile, 'line 1\nline 2\n', 'utf8');

    const baseSpec: WorkerTaskSpec = {
      runId: 'run_fs_1',
      threadId: 'thread_main',
      traceId: 'trace_fs',
      title: 'fs test',
      intent: 'test',
      mode: 'react',
      adapter: 'builtin',
      acceptanceCriteria: [],
      workspaceSubdir: wsSubdir,
      maxRounds: 5,
      maxCostUsd: 1,
      timeoutMs: 30_000,
      inputRefs: [],
    };
    const baseCtx: WorkerExecutionContext = {
      db,
      dataDir: dir,
      gateway,
      approvalGate,
      preapprovalStore,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    };
    const state = makeFreshSessionState();
    const toolsCtx = createWorkerToolsContext({
      spec: baseSpec,
      ctx: baseCtx,
      workspaceDir: wsDir,
      state,
    });
    const fsTools = createFsTools(toolsCtx);

    // Read file to capture prior hash
    const readRes = await execTool<{ ok: boolean; content_hash: string }>(
      fsTools.read,
      { path: 'notes.txt' },
      'r1',
    );
    expect(readRes.ok).toBe(true);
    const originalHash = readRes.content_hash;

    // Concurrent external modification occurs on disk
    writeFileSync(targetFile, 'line 1\nCONCURRENT EDIT\n', 'utf8');
    const concurrentHash = createHash('sha256')
      .update('line 1\nCONCURRENT EDIT\n', 'utf8')
      .digest('hex');

    // write -> ERR_FILE_CONFLICT (409) with FileConflictDetailsSchema
    const writeConflict = await execTool(
      fsTools.write,
      { path: 'notes.txt', content: 'my stale write\n', expected_hash: originalHash },
      'w1',
    );
    expect(writeConflict['ok']).toBe(false);
    expect(writeConflict['code']).toBe('ERR_FILE_CONFLICT');
    expect(writeConflict['http_status']).toBe(409);
    expect(writeConflict['conflict']).toBe(true);
    const parsedDetails = FileConflictDetailsSchema.parse(writeConflict['details']);
    expect(parsedDetails.expected_sha256).toBe(originalHash);
    expect(parsedDetails.actual_sha256).toBe(concurrentHash);
    // Concurrent disk content untouched
    expect(readFileSync(targetFile, 'utf8')).toBe('line 1\nCONCURRENT EDIT\n');

    // edit -> ERR_FILE_CONFLICT (409)
    const editConflict = await execTool(
      fsTools.edit,
      {
        path: 'notes.txt',
        expected_hash: originalHash,
        hunks: [{ target: 'line 2', replacement: 'line 2b' }],
      },
      'e1',
    );
    expect(editConflict['code']).toBe('ERR_FILE_CONFLICT');
    expect(editConflict['http_status']).toBe(409);

    // apply_patch -> ERR_FILE_CONFLICT (409)
    const patchText = [
      '--- a/notes.txt',
      '+++ b/notes.txt',
      '@@ -1,2 +1,2 @@',
      ' line 1',
      '-line 2',
      '+line 2c',
      '',
    ].join('\n');
    const patchConflict = await execTool(
      fsTools.apply_patch,
      {
        patch: patchText,
        expected_hashes: { 'notes.txt': originalHash },
      },
      'p1',
    );
    expect(patchConflict['code']).toBe('ERR_FILE_CONFLICT');
    expect(patchConflict['http_status']).toBe(409);

    // Direct writes targeting canonical host skills store are rejected
    const skillWriteDenial = await execTool(
      fsTools.write,
      { path: 'workspace/plugins/my-skill/SKILL.md', content: '# hacked' },
      'w_skill',
    );
    expect(skillWriteDenial['ok']).toBe(false);
    expect(skillWriteDenial['code']).toBe('ERR_POLICY_DENIED');
    expect(skillWriteDenial['reason_code']).toBe('canonical_skills_store_read_only');

    // Canonical host skills store resolution (single read-only store, NO workspace/skills/)
    const skillsStore = resolveCanonicalHostSkillsStore({ dataDir: dir, db });
    expect(skillsStore.readOnly).toBe(true);
    expect(skillsStore.envVar).toBe(SANDBOX_SKILLS_ENV_VAR);
    expect(skillsStore.mountRoot).toBe(SANDBOX_SKILLS_MOUNT_ROOT);
    expect(skillsStore.hostPluginsRoot).toBe(join(layout.rootAbs, 'plugins'));

    // readOnly mode (research template) blocks write/edit/apply_patch
    const roFsTools = createFsTools(toolsCtx, { readOnly: true });
    const roWrite = await execTool(
      roFsTools.write,
      { path: 'new.txt', content: 'blocked' },
      'w_ro',
    );
    expect(roWrite['ok']).toBe(false);
    expect(roWrite['code']).toBe('ERR_POLICY_DENIED');
    expect(roWrite['reason_code']).toBe('read_only_workspace');
  });

  it('6. isolates subagent git_worktree at workspace/runs/<slug>-<shortId>/wt/ and cleans up cleanly', async () => {
    const dir = makeTempDir('ailora-wsc-wt-');
    const layout = ensureSharedWorkspaceLayout(dir);
    const repoDir = join(layout.subdirs.projects, 'sample-repo');
    mkdirSync(repoDir, { recursive: true });

    expect(
      (
        await runUnifiedGitAction({
          workspaceDir: repoDir,
          action: 'init',
          args: { initial_branch: 'main' },
        })
      ).ok,
    ).toBe(true);
    writeFileSync(join(repoDir, 'app.txt'), 'v1\n', 'utf8');
    expect(
      (
        await runUnifiedGitAction({
          workspaceDir: repoDir,
          action: 'add',
          args: { path: 'app.txt' },
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await runUnifiedGitAction({
          workspaceDir: repoDir,
          action: 'commit',
          args: { message: 'init' },
        })
      ).ok,
    ).toBe(true);

    const handle = await prepareSubagentGitWorktree({
      dataDir: dir,
      repoDir,
      nameOrSlug: 'code-worker',
      runId: 'run_wt_99887766',
    });
    expect(handle.worktreeRel).toMatch(/^workspace\/runs\/code-worker-[a-z0-9]+\/wt$/);
    expect(existsSync(join(handle.worktreeAbs, 'app.txt'))).toBe(true);
    expect(existsSync(handle.markerPath)).toBe(true);

    // Marker lives outside wt/ so worktree git status stays clean
    const statusInWt = await runUnifiedGitAction({
      workspaceDir: handle.worktreeAbs,
      action: 'status',
    });
    expect(statusInWt.ok).toBe(true);
    expect(statusInWt.data?.['clean']).toBe(true);

    // Commit inside worktree does not alter main repo working tree
    writeFileSync(join(handle.worktreeAbs, 'app.txt'), 'v2-from-subagent\n', 'utf8');
    expect(
      (
        await runUnifiedGitAction({
          workspaceDir: handle.worktreeAbs,
          action: 'add',
          args: { path: 'app.txt' },
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await runUnifiedGitAction({
          workspaceDir: handle.worktreeAbs,
          action: 'commit',
          args: { message: 'subagent edit' },
        })
      ).ok,
    ).toBe(true);
    expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('v1\n');

    expect(listActiveSubagentGitWorktrees(dir)).toHaveLength(1);

    const cleaned = await cleanupSubagentGitWorktree({
      runDirAbs: handle.runDirAbs,
      deleteBranch: true,
      force: true,
    });
    expect(cleaned.ok).toBe(true);
    expect(cleaned.removedWorktree).toBe(true);
    expect(cleaned.deletedBranch).toBe(true);
    expect(cleaned.removedMarker).toBe(true);
    expect(listActiveSubagentGitWorktrees(dir)).toHaveLength(0);
  });

  it('7. supports unified shell_job(start|poll|write|kill|list) and workspace_snapshot(save|diff|restore) with readOnly guards', async () => {
    const { dir, db, gateway, approvalGate, preapprovalStore, connectorPolicy } =
      createBaseHarness('ailora-wsc-unified-');
    ensureSharedWorkspaceLayout(dir);
    const runCwd = allocateSubagentRunCwd(dir, 'worker', 'run_uni_1');
    seedRunRow(db, { id: 'run_uni_1', status: 'running', workspaceCwd: runCwd.dataRelPath });

    const localClient = new LocalWorkspaceExecClient({
      dataDir: dir,
      approvalGate,
      preapprovalStore,
      connectorPolicy,
      baseEnv: { ...process.env, AILORA_OS_SANDBOX: 'off' },
    });
    cleanups.push(() => localClient.shutdown());

    const toolsCtx = createWorkerToolsContext({
      spec: {
        runId: 'run_uni_1',
        threadId: 'thread_main',
        traceId: 'trace_uni',
        title: 'unified tools',
        intent: 'test',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: runCwd.dataRelPath,
        maxRounds: 5,
        maxCostUsd: 1,
        timeoutMs: 30_000,
        inputRefs: [],
      },
      ctx: {
        db,
        dataDir: dir,
        gateway,
        approvalGate,
        preapprovalStore,
        sandboxClient: localClient,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: runCwd.absPath,
      state: makeFreshSessionState(),
    });

    // Unified workspace_snapshot
    const snapTool = createWorkspaceSnapshotTool(toolsCtx);
    writeFileSync(join(runCwd.absPath, 'main.ts'), 'export const v = 1;\n', 'utf8');
    mkdirSync(join(runCwd.absPath, '.venv'), { recursive: true });
    writeFileSync(join(runCwd.absPath, '.venv', 'ignore.py'), 'ignored\n', 'utf8');

    const saved = await execTool<{ ok: boolean; snapshot_id: string; file_count: number }>(
      snapTool,
      { action: 'save', label: 'v1' },
      's1',
    );
    expect(saved.ok).toBe(true);
    expect(saved.file_count).toBe(1); // .venv excluded

    writeFileSync(join(runCwd.absPath, 'main.ts'), 'export const v = 2;\n', 'utf8');
    writeFileSync(join(runCwd.absPath, 'extra.ts'), 'new\n', 'utf8');

    const diffed = await execTool<{ ok: boolean; added: string[]; modified: string[] }>(
      snapTool,
      { action: 'diff', snapshot_id: saved.snapshot_id },
      's2',
    );
    expect(diffed.ok).toBe(true);
    expect(diffed.added).toEqual(['extra.ts']);
    expect(diffed.modified).toEqual(['main.ts']);

    // Read-only mode denies workspace_snapshot(restore)
    const roSnapTool = createWorkspaceSnapshotTool(toolsCtx, { readOnly: true });
    const roRestore = await execTool(
      roSnapTool,
      { action: 'restore', snapshot_id: saved.snapshot_id },
      's_ro',
    );
    expect(roRestore['code']).toBe('ERR_POLICY_DENIED');

    const restored = await execTool<{
      ok: boolean;
      restored_files: string[];
      removed_files: string[];
    }>(snapTool, { action: 'restore', snapshot_id: saved.snapshot_id }, 's3');
    expect(restored.ok).toBe(true);
    expect(readFileSync(join(runCwd.absPath, 'main.ts'), 'utf8')).toBe('export const v = 1;\n');
    expect(existsSync(join(runCwd.absPath, 'extra.ts'))).toBe(false);

    // Unified shell_job (with lightweight mock broker so test is deterministic cross-platform)
    const jobOutput = new Map<string, string>();
    const mockSandbox = {
      ...localClient,
      authorizeSandboxAction: localClient.authorizeSandboxAction.bind(localClient),
      startJobWithReceipt: async (req: { job_id: string }) => {
        jobOutput.set(req.job_id, 'started\n');
        return {
          job_id: req.job_id,
          status: 'running' as const,
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
      },
      writeJob: async (req: { job_id: string; input_text: string }) => {
        jobOutput.set(req.job_id, (jobOutput.get(req.job_id) ?? '') + req.input_text);
        return { job_id: req.job_id, written_bytes: Buffer.byteLength(req.input_text, 'utf8') };
      },
      pollJob: async (req: { job_id: string }) => ({
        job_id: req.job_id,
        status: 'running' as const,
        exit_code: null,
        output: jobOutput.get(req.job_id) ?? '',
        output_bytes: Buffer.byteLength(jobOutput.get(req.job_id) ?? '', 'utf8'),
        output_truncated: false,
        ports: [],
        started_at: new Date().toISOString(),
        ended_at: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      killPersistentJob: async (req: { job_id: string }) => ({
        job_id: req.job_id,
        killed: true,
        status: 'killed' as const,
      }),
    };
    const jobToolsCtx = createWorkerToolsContext({
      spec: toolsCtx.spec,
      ctx: { ...toolsCtx.ctx, sandboxClient: mockSandbox as never },
      workspaceDir: runCwd.absPath,
      state: makeFreshSessionState(),
    });
    const shellJobTool = createShellJobTool(jobToolsCtx);

    const started = await execTool<{ ok: boolean; job_id: string }>(
      shellJobTool,
      { action: 'start', command: 'echo hello', ttl_sec: 60 },
      'j1',
    );
    expect(started.ok).toBe(true);

    const listed = await execTool<{ ok: boolean; count: number }>(
      shellJobTool,
      { action: 'list', active_only: true },
      'j2',
    );
    expect(listed.ok).toBe(true);
    expect(listed.count).toBe(1);

    const written = await execTool<{ ok: boolean; written_bytes: number }>(
      shellJobTool,
      { action: 'write', job_id: started.job_id, input_text: 'echo ping\n' },
      'j3',
    );
    expect(written.ok).toBe(true);

    const polled = await execTool<{ ok: boolean; output_tail: string }>(
      shellJobTool,
      { action: 'poll', job_id: started.job_id, tail_chars: 1000 },
      'j4',
    );
    expect(polled.ok).toBe(true);
    expect(polled.output_tail).toContain('echo ping');

    const killed = await execTool<{ ok: boolean; killed: boolean }>(
      shellJobTool,
      { action: 'kill', job_id: started.job_id },
      'j5',
    );
    expect(killed.ok).toBe(true);
    expect(killed.killed).toBe(true);

    // Read-only mode blocks shell_job(start)
    const roShellJob = createShellJobTool(jobToolsCtx, { readOnly: true });
    const roStart = await execTool(roShellJob, { action: 'start', command: 'echo no' }, 'j_ro');
    expect(roStart['code']).toBe('ERR_POLICY_DENIED');
  });

  it('8. enforces converged publish(kind: "file" | "app") boundary for Collection files, micro_card HTML, and app_bundle CAS', async () => {
    const { dir, db, gateway, approvalGate, preapprovalStore } =
      createBaseHarness('ailora-wsc-publish-');
    ensureSharedWorkspaceLayout(dir);
    seedRunRow(db, { id: 'run_pub_1', status: 'running' });

    const wsSubdir = 'workspace/projects/pub-demo';
    const wsDir = join(dir, wsSubdir);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'report.md'), '# Quarterly Report\nAll metrics green.\n', 'utf8');
    mkdirSync(join(wsDir, '.scratch', 'tool-outputs'), { recursive: true });
    writeFileSync(join(wsDir, '.scratch', 'tool-outputs', 'spill.txt'), 'raw log', 'utf8');

    const validHtml = [
      '<!doctype html>',
      '<html><head><meta charset="utf-8"><title>Demo</title></head>',
      '<body><main id="app"><h1>Calculator</h1><button id="btn">Go</button></main>',
      '<script>document.getElementById("btn").addEventListener("click", () => { document.title = "Clicked"; });</script>',
      '</body></html>',
    ].join('\n');
    writeFileSync(join(wsDir, 'calc.html'), validHtml, 'utf8');
    // Record valid host smoke receipt for micro_card verification
    recordHostHtmlSmokeReceipt(db, 'run_pub_1', { rawHtml: validHtml, sanitizedHtml: validHtml });

    // Invalid HTML referencing external CDN script
    const badCdnHtml =
      '<!doctype html><html><head><script src="https://cdn.example.com/evil.js"></script></head><body>hi</body></html>';
    writeFileSync(join(wsDir, 'bad.html'), badCdnHtml, 'utf8');

    // Valid app_bundle directory
    const bundleDir = join(wsDir, 'my-app-bundle');
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(
      join(bundleDir, 'index.html'),
      '<!doctype html><html><head><meta charset="utf-8"><title>Bundle</title></head><body><div id="root">Hello</div><script type="module" src="./app.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      join(bundleDir, 'app.js'),
      'document.getElementById("root").textContent = "Ready";\n',
      'utf8',
    );

    const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => {});
    const mockBrowserPort = {
      smokeTestHtml: async () => ({
        ok: true,
        errors: [],
        warnings: [],
        consoleErrors: [],
        pageErrors: [],
        textLength: 20,
        rendered: true,
      }),
      smokeTestBundle: async () => ({
        ok: true,
        errors: [],
        warnings: [],
        consoleErrors: [],
        pageErrors: [],
        textLength: 20,
        rendered: true,
      }),
    };

    const toolsCtx = createWorkerToolsContext({
      spec: {
        runId: 'run_pub_1',
        threadId: 'thread_main',
        traceId: 'trace_pub',
        title: 'publish',
        intent: 'test',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: wsSubdir,
        maxRounds: 5,
        maxCostUsd: 1,
        timeoutMs: 30_000,
        inputRefs: [],
      },
      ctx: {
        db,
        dataDir: dir,
        gateway,
        approvalGate,
        preapprovalStore,
        deskBridge,
        browserSessionManager: mockBrowserPort as never,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: wsDir,
      state: makeFreshSessionState(),
    });
    const publishTool = createPublishTool(toolsCtx);

    // Before publish: workspace files are silent (0 library items)
    expect(
      (db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
    ).toBe(0);

    // Scratch path rejected
    const scratchReject = await execTool<{ ok: boolean }>(
      publishTool,
      { kind: 'file', path: '.scratch/tool-outputs/spill.txt' },
      'pub_bad_scratch',
    );
    expect(scratchReject.ok).toBe(false);

    // Explicit file publish enters Collection
    const filePub = await execTool<{ ok: boolean; library_item_id: string }>(
      publishTool,
      { kind: 'file', path: 'report.md', title: 'Quarterly Report' },
      'pub_file',
    );
    expect(filePub.ok).toBe(true);
    expect(filePub.library_item_id).toBeTruthy();

    // Bad CDN HTML rejected by static CSP checks
    const badAppPub = await execTool<{ ok: boolean; error: string }>(
      publishTool,
      { kind: 'app', html_path: 'bad.html', title: 'Bad App', summary: 'Should fail' },
      'pub_bad_html',
    );
    expect(badAppPub.ok).toBe(false);

    // Valid micro_card HTML published
    const microPub = await execTool<{
      ok: boolean;
      board_id: string;
      presentation_surface: string;
    }>(
      publishTool,
      {
        kind: 'app',
        html_path: 'calc.html',
        title: 'Calculator',
        summary: 'Interactive calc',
        deliverable_key: 'calc',
      },
      'pub_micro',
    );
    expect(microPub.ok).toBe(true);
    expect(microPub.presentation_surface).toBe('micro_card');
    expect(microPub.board_id).toBeTruthy();

    // Valid app_bundle CAS + verifyInteractiveAppBundle published
    const bundlePub = await execTool<{
      ok: boolean;
      board_id: string;
      presentation_surface: string;
    }>(
      publishTool,
      {
        kind: 'app',
        bundle_dir: 'my-app-bundle',
        title: 'Bundle App',
        summary: 'Multi-file bundle',
        deliverable_key: 'bundle-app',
      },
      'pub_bundle',
    );
    expect(bundlePub.ok).toBe(true);
    expect(bundlePub.presentation_surface).toBe('app_bundle');
    expect(bundlePub.board_id).toBeTruthy();
  });

  it('9. tracks workspace disk metrics and prunes ONLY stale runs/.scratch/inbox/messages/tasks with ZERO deletion of protected directories', async () => {
    const { dir, db } = createBaseHarness('ailora-wsc-hk-');
    const layout = ensureSharedWorkspaceLayout(dir);

    const nowMs = Date.parse('2027-01-15T12:00:00.000Z');
    const oldDate = new Date(nowMs - 14 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    // Protected persistent directories (aged 14d — MUST NEVER be deleted!)
    const protectedFiles = [
      join(layout.subdirs.projects, 'repo', 'index.ts'),
      join(layout.subdirs.files, 'important.md'),
      join(layout.subdirs.tools, 'my-cli.sh'),
      join(layout.subdirs.goals, 'goal_1', 'plan.md'),
      join(layout.subdirs.agents, 'custom-analyst.md'),
      join(layout.rootAbs, 'plugins', 'demo', 'SKILL.md'),
      join(dir, 'library', 'saved.md'),
      join(dir, 'memory', 'MEMORY.md'),
    ];
    for (const file of protectedFiles) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'protected persistent content', 'utf8');
      utimesSync(file, oldDate, oldDate);
      utimesSync(join(file, '..'), oldDate, oldDate);
    }

    // Active/paused subagent run dir (aged 14d — MUST be skipped!)
    const activeRunDir = allocateSubagentRunCwd(dir, 'worker', 'run_active_11223344');
    seedRunRow(db, {
      id: 'run_active_11223344',
      status: 'paused',
      workspaceCwd: activeRunDir.dataRelPath,
    });
    writeFileSync(join(activeRunDir.absPath, 'state.txt'), 'active', 'utf8');
    utimesSync(activeRunDir.absPath, oldDate, oldDate);

    // Active git_worktree run dir (aged 14d — MUST be skipped!)
    const wtRepoDir = join(layout.subdirs.projects, 'wt-hk-repo');
    mkdirSync(wtRepoDir, { recursive: true });
    await runUnifiedGitAction({
      workspaceDir: wtRepoDir,
      action: 'init',
      args: { initial_branch: 'main' },
    });
    writeFileSync(join(wtRepoDir, 'a.txt'), 'a\n', 'utf8');
    await runUnifiedGitAction({ workspaceDir: wtRepoDir, action: 'add', args: { path: 'a.txt' } });
    await runUnifiedGitAction({
      workspaceDir: wtRepoDir,
      action: 'commit',
      args: { message: 'init' },
    });
    const wtHandle = await prepareSubagentGitWorktree({
      dataDir: dir,
      repoDir: wtRepoDir,
      nameOrSlug: 'wt-agent',
      runId: 'run_wt_hk_12345678',
    });
    utimesSync(wtHandle.runDirAbs, oldDate, oldDate);

    // Stale unreferenced workspace/runs/* dir -> SHOULD be pruned
    const staleRunDir = allocateSubagentRunCwd(dir, 'old', 'run_stale_99887766');
    writeFileSync(join(staleRunDir.absPath, 'temp.txt'), 'stale run output', 'utf8');
    utimesSync(staleRunDir.absPath, oldDate, oldDate);

    // Stale .scratch/tool-outputs & .scratch/media -> SHOULD be pruned
    const staleSpill = join(layout.toolOutputsAbs, 'old-spill.txt');
    const staleMedia = join(layout.mediaScratchAbs, 'old-frame.png');
    writeFileSync(staleSpill, 'big tool spill', 'utf8');
    writeFileSync(staleMedia, 'frame bytes', 'utf8');
    utimesSync(staleSpill, oldDate, oldDate);
    utimesSync(staleMedia, oldDate, oldDate);

    // Stale legacy zombie tasks/run_* -> SHOULD be pruned
    const legacyTaskDir = join(dir, 'tasks', 'run_zombie_old');
    mkdirSync(legacyTaskDir, { recursive: true });
    writeFileSync(join(legacyTaskDir, 'out.txt'), 'zombie', 'utf8');
    utimesSync(legacyTaskDir, oldDate, oldDate);

    // Processed thread_inbox & delivered agent_messages -> SHOULD be pruned; pending kept
    seedRunRow(db, { id: 'run_done_old', status: 'completed' });
    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO thread_inbox (id, thread_id, kind, status, sender_role, payload_json, created_at, processed_at)
         VALUES ('inb_old', 'thread_main', 'user_message', 'processed', 'user', '{}', ?, ?)`,
      ).run(oldIso, oldIso);
      db.prepare(
        `INSERT INTO thread_inbox (id, thread_id, kind, status, sender_role, payload_json, created_at)
         VALUES ('inb_pending', 'thread_main', 'user_message', 'pending', 'user', '{}', ?)`,
      ).run(oldIso);
      db.prepare(
        `INSERT INTO agent_messages (id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id, kind, content, created_at, delivered_at)
         VALUES ('am_old', 'thread_main', 'run_done_old', 'subagent', 'run_done_old', 'main', 'main', 'done', 'finished', ?, ?)`,
      ).run(oldIso, oldIso);
      db.prepare(
        `INSERT INTO agent_messages (id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id, kind, content, created_at, delivered_at)
         VALUES ('am_active_undelivered', 'thread_main', 'run_active_11223344', 'subagent', 'run_active_11223344', 'main', 'main', 'progress', 'working', ?, NULL)`,
      ).run(oldIso);
    });

    // Disk metrics before pruning
    const metricsBefore = getSharedWorkspaceDiskMetrics(dir);
    expect(metricsBefore.total_bytes).toBeGreaterThan(0);
    expect(metricsBefore.projects_bytes).toBeGreaterThan(0);
    expect(metricsBefore.runs_bytes).toBeGreaterThan(0);
    expect(metricsBefore.scratch_tool_outputs_bytes).toBeGreaterThan(0);
    expect(metricsBefore.scratch_media_bytes).toBeGreaterThan(0);
    expect(getWorkspaceStorageStats(dir).workspaceBytes).toBe(metricsBefore.total_bytes);

    const report = runNightlyHousekeeping({
      db,
      dataDir: dir,
      nowMs,
      diskUsedRatioFn: () => 0.3,
    });

    expect(report.deletedWorkspaceRunDirs).toBe(1);
    expect(report.deletedScratchToolOutputs).toBe(1);
    expect(report.deletedScratchMediaFiles).toBe(1);
    expect(report.deletedTaskDirs).toBe(1);
    expect(report.cleanedThreadInboxRows).toBe(1);
    expect(report.cleanedAgentMessagesRows).toBe(1);

    // Stale targets deleted
    expect(existsSync(staleRunDir.absPath)).toBe(false);
    expect(existsSync(staleSpill)).toBe(false);
    expect(existsSync(staleMedia)).toBe(false);
    expect(existsSync(legacyTaskDir)).toBe(false);

    // Active run & active git_worktree preserved
    expect(existsSync(activeRunDir.absPath)).toBe(true);
    expect(existsSync(wtHandle.runDirAbs)).toBe(true);
    // Pending inbox & active undelivered agent_message preserved
    expect(db.prepare("SELECT id FROM thread_inbox WHERE id = 'inb_pending'").get()).toBeTruthy();
    expect(
      db.prepare("SELECT id FROM agent_messages WHERE id = 'am_active_undelivered'").get(),
    ).toBeTruthy();

    // IRON RULE: 0 accidental deletion of projects/files/tools/goals/agents/plugins/library/memory
    for (const file of protectedFiles) {
      expect(existsSync(file), `Protected file "${file}" must NOT be deleted`).toBe(true);
    }

    await cleanupSubagentGitWorktree({
      runDirAbs: wtHandle.runDirAbs,
      deleteBranch: true,
      force: true,
    });
  });

  it('10. excludes .venv/venv/node_modules/__pycache__/.git/runs/.scratch/tasks from backup, restores historical verifier DB backups, and performs Day-0 reset', async () => {
    const src = createBaseHarness('ailora-wsc-bkp-src-');
    const ws = ensureSharedWorkspaceLayout(src.dir);

    // User persistent workspace files that MUST be exported
    mkdirSync(join(ws.subdirs.projects, 'demo'), { recursive: true });
    writeFileSync(
      join(ws.subdirs.projects, 'demo', 'index.ts'),
      'export const answer = 42;\n',
      'utf8',
    );
    writeFileSync(join(ws.subdirs.files, 'notes.md'), '# Persistent User Notes\n', 'utf8');
    writeFileSync(
      join(ws.subdirs.agents, 'code-reviewer.md'),
      '---\nname: code-reviewer\n---\nReview carefully.\n',
      'utf8',
    );

    // Noisy/ephemeral directories that MUST be excluded from backup export
    const excludedDirsAndFiles = [
      join(ws.subdirs.projects, 'demo', '.venv', 'bin', 'python'),
      join(ws.subdirs.projects, 'demo', 'venv', 'lib', 'pkg.py'),
      join(ws.subdirs.projects, 'demo', 'node_modules', 'lodash', 'index.js'),
      join(ws.subdirs.projects, 'demo', '__pycache__', 'mod.cpython-312.pyc'),
      join(ws.subdirs.projects, 'demo', '.git', 'HEAD'),
      join(ws.subdirs.runs, 'worker-12345678', 'scratch.log'),
      join(ws.toolOutputsAbs, 'spill-1.txt'),
      join(ws.mediaScratchAbs, 'frame-1.png'),
      join(ws.subdirs.tools, 'tool-bin'),
      join(src.dir, 'tasks', 'run_old_1', 'legacy.txt'),
    ];
    for (const file of excludedDirsAndFiles) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'should-not-be-backed-up', 'utf8');
    }

    // Active Goal workspace exported via CAS and projected upon restore
    const { goal } = findOrCreateWatchGoal(src.db, {
      title: 'Backup Goal',
      threadId: 'thread_main',
      nowIso: new Date().toISOString(),
    });
    commitGoalChanges(src.db, src.dir, {
      goalId: goal.id,
      baseRev: 0,
      messageMd: 'seed goal',
      actor: 'user',
      changes: [{ path: 'spec.md', op: 'write', content: '# Restored Goal Spec\n' }],
    });

    // Historical verifier run + library_item referencing that historical verifier run
    seedRunRow(src.db, {
      id: 'run_hist_verifier_1',
      status: 'completed',
      agentRole: 'verifier',
    });
    const libBytes = Buffer.from('# Verified Deliverable\n', 'utf8');
    const libHash = createHash('sha256').update(libBytes).digest('hex');
    mkdirSync(join(src.dir, 'library'), { recursive: true });
    writeFileSync(join(src.dir, 'library', 'lib_ver_1.md'), libBytes);
    withImmediateTx(src.db, () => {
      src.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES ('lib_ver_1', 'run_hist_verifier_1', 'Verified Report', 'markdown', 'text/markdown', ?, 'library/lib_ver_1.md', ?, '[]', ?)`,
        )
        .run(libHash, libBytes.byteLength, new Date().toISOString());
    });

    const exported = exportBackupZip(src.db, src.dir, [
      'conversations',
      'memories',
      'library_files',
    ]);
    const zipEntries = readZipArchive(exported.buffer);
    const entryPaths = zipEntries.map((e) => e.path);

    // User persistent workspace/{projects,files,agents} included
    expect(entryPaths).toContain('files/workspace/projects/demo/index.ts');
    expect(entryPaths).toContain('files/workspace/files/notes.md');
    expect(entryPaths).toContain('files/workspace/agents/code-reviewer.md');
    expect((exported.manifest['counts'] as Record<string, number>)['shared_workspace_files']).toBe(
      3,
    );

    // Excluded noisy/ephemeral paths STRICTLY absent from ZIP
    for (const forbidden of [
      '.venv',
      '/venv/',
      'node_modules',
      '__pycache__',
      '/.git/',
      'workspace/runs/',
      'workspace/.scratch/',
      'workspace/tools/',
      'files/tasks/',
    ]) {
      expect(
        entryPaths.some((p) => p.includes(forbidden)),
        `Backup ZIP must exclude "${forbidden}"`,
      ).toBe(false);
    }

    // Restore onto a fresh target DB (with no `run_hist_verifier_1` row, plus inject a blocked
    // `.venv` & `workspace/runs/` entry into ZIP to verify restore-time blocking as well!)
    const dst = createBaseHarness('ailora-wsc-bkp-dst-');
    // Also place a historical verifier run in target DB to prove read-only compatibility
    seedRunRow(dst.db, { id: 'run_existing_verifier', status: 'completed', agentRole: 'verifier' });
    const poisonedWithExcluded = createZipArchive([
      ...zipEntries.map((e) => ({ path: e.path, data: e.data })),
      { path: 'files/workspace/projects/demo/.venv/evil.py', data: Buffer.from('bad') },
      { path: 'files/workspace/runs/stale-1/out.txt', data: Buffer.from('bad') },
      { path: 'files/tasks/run_1/evil.txt', data: Buffer.from('bad') },
    ]);

    const restored = await planAndRestoreBackup(
      dst.db,
      dst.dir,
      { format: 'zip', zipBuffer: poisonedWithExcluded },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(readFileSync(join(dst.dir, 'workspace', 'projects', 'demo', 'index.ts'), 'utf8')).toBe(
      'export const answer = 42;\n',
    );
    expect(readFileSync(join(dst.dir, 'workspace', 'files', 'notes.md'), 'utf8')).toBe(
      '# Persistent User Notes\n',
    );
    expect(
      readFileSync(join(dst.dir, 'workspace', 'agents', 'code-reviewer.md'), 'utf8'),
    ).toContain('Review carefully.');
    // Goal projected into workspace/goals/<goal-id>/ on restore
    expect(readFileSync(join(dst.dir, 'workspace', 'goals', goal.id, 'spec.md'), 'utf8')).toContain(
      'Restored Goal Spec',
    );
    // Blocked paths NOT restored & NO duplicate workspace/skills/
    expect(existsSync(join(dst.dir, 'workspace', 'projects', 'demo', '.venv', 'evil.py'))).toBe(
      false,
    );
    expect(existsSync(join(dst.dir, 'workspace', 'runs', 'stale-1', 'out.txt'))).toBe(false);
    expect(existsSync(join(dst.dir, 'tasks', 'run_1', 'evil.txt'))).toBe(false);
    expect(existsSync(join(dst.dir, 'workspace', 'skills'))).toBe(false);

    // Historical verifier run preserved and restored library item passed FK check cleanly
    expect(
      dst.db.prepare("SELECT agent_role FROM runs WHERE id = 'run_existing_verifier'").get(),
    ).toEqual({ agent_role: 'verifier' });
    expect(
      dst.db.prepare("SELECT id, source_run_id FROM library_items WHERE id = 'lib_ver_1'").get(),
    ).toEqual({ id: 'lib_ver_1', source_run_id: null });

    // Day-0 Reset clears workspace/, recreates clean SHARED_WORKSPACE_SUBDIRS, clears thread_inbox
    // & agent_messages, and invokes cascade-stop hooks
    const nowIso = new Date().toISOString();
    seedRunRow(dst.db, { id: 'run_active_reset', status: 'running' });
    withImmediateTx(dst.db, () => {
      dst.db
        .prepare(
          `INSERT INTO thread_inbox (id, thread_id, kind, status, sender_role, payload_json, created_at)
           VALUES ('inb_reset_1', 'thread_main', 'user_message', 'pending', 'user', '{}', ?)`,
        )
        .run(nowIso);
      dst.db
        .prepare(
          `INSERT INTO agent_messages (id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id, kind, content, created_at)
           VALUES ('am_reset_1', 'thread_main', 'run_active_reset', 'main', 'main', 'subagent', 'run_active_reset', 'instruction', 'hi', ?)`,
        )
        .run(nowIso);
    });

    const stoppedThreads: string[] = [];
    let localCancelled = false;
    let mcpClosed = false;
    const resetRes = await resetSharedWorkspaceForDayZero({
      db: dst.db,
      workspaceDataDir: dst.dir,
      onCascadeStopThread: (tid) => {
        stoppedThreads.push(tid);
      },
      localExecCancelAll: async () => {
        localCancelled = true;
      },
      mcpCloseAll: async () => {
        mcpClosed = true;
      },
    });
    expect(stoppedThreads).toContain('thread_main');
    expect(localCancelled).toBe(true);
    expect(mcpClosed).toBe(true);
    expect(resetRes.clearedThreadInboxRows).toBe(1);
    expect(resetRes.clearedAgentMessagesRows).toBe(1);
    expect(
      (dst.db.prepare('SELECT COUNT(*) AS cnt FROM thread_inbox').get() as { cnt: number }).cnt,
    ).toBe(0);
    expect(
      (dst.db.prepare('SELECT COUNT(*) AS cnt FROM agent_messages').get() as { cnt: number }).cnt,
    ).toBe(0);
    // Dirty workspace file gone; clean canonical subdirs recreated; NO workspace/skills/
    expect(existsSync(join(dst.dir, 'workspace', 'projects', 'demo', 'index.ts'))).toBe(false);
    for (const sub of SHARED_WORKSPACE_SUBDIRS) {
      expect(existsSync(join(dst.dir, 'workspace', sub))).toBe(true);
    }
    expect(existsSync(join(dst.dir, 'workspace', 'skills'))).toBe(false);
  });
});
