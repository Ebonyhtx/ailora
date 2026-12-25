import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  buildBrokerExecApprovalPayload,
  getToolDefinition,
  toolsForProfileNames,
  type BrokerExecRequest,
  type BrowserSessionPort,
} from '@ailora/protocol';
import { ApprovalGate, AutonomyGrantStore, PreapprovalStore } from '../approval/index.js';
import { SandboxBrokerClient } from '../capabilities/index.js';
import { formatApprovalCardDestination } from '../orchestrator/run-worker.js';
import { openAiloraDatabase, PluginService, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  CORE_WORKER_TOOL_CONTRACTS,
  ExternalCliWorkerAdapter,
  createBuiltinWorkerTools,
  resolvePackageInstallIdentity,
  type WorkerApprovalRequest,
  type WorkerTaskSpec,
} from '../worker/index.js';
import { CHAT_TOOL_METADATA } from '../interaction/tool-metadata.js';

const BROKER_SECRET = 'audit_broker_secret_value_123456';

type Exec = (input: unknown) => Promise<Record<string, unknown>>;
const exec = (toolEntry: unknown, input: unknown): Promise<Record<string, unknown>> =>
  (toolEntry as { execute: Exec }).execute(input);

function createFakeBrowserSessionPort(): BrowserSessionPort {
  return {
    openSession: async () => {
      throw new Error('not used');
    },
    performAction: async () => {
      throw new Error('not used');
    },
    closeSession: async () => {
      throw new Error('not used');
    },
    verifyHtml: async () => ({
      ok: true,
      verifiable: true,
      errors: [],
      warnings: [],
      smoke_tested_in_browser: true,
      interactive_count: 1,
    }),
  };
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-audit-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('audit-test-master-key');
  vault.setSecret('cred://openai', 'sk-audit-test');
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
  });
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
       VALUES ('dev-1', 'Audit Desk', 'web', 'pk-audit', 'hash-audit', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
    ).run();
  });
  let runSeq = 0;
  const spawnRun = (input: { readonly title?: string; readonly intent?: string } = {}) => {
    runSeq += 1;
    const spawned = runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: `audit_seed_${runSeq}_${Date.now()}`,
      trace_id: `tr_audit_${runSeq}`,
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: input.title ?? 'Audit Task',
      intent: input.intent ?? 'Exercise hardened runtime contracts',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 6, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
      input_refs: [],
    });
    return spawned.run.id;
  };
  const cleanup = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, db, vault, gateway, runStore, approvalGate, spawnRun, cleanup };
}

function specFor(
  runId: string,
  metadata: Record<string, unknown> = {},
  agentRole?: 'worker' | 'verifier',
): WorkerTaskSpec {
  return {
    runId,
    threadId: 'thread_main',
    traceId: `tr_${runId}`,
    title: 'Audit Worker Task',
    intent: 'Exercise hardened runtime contracts',
    mode: 'react',
    adapter: 'builtin',
    ...(agentRole ? { agentRole } : {}),
    acceptanceCriteria: [],
    workspaceSubdir: `tasks/${runId}`,
    maxRounds: 4,
    maxCostUsd: 1.0,
    timeoutMs: 60_000,
    inputRefs: [],
    metadata,
  };
}

function makeWorkerTools(
  h: ReturnType<typeof createHarness>,
  runId: string,
  ctxExtra: Record<string, unknown> = {},
  metadata: Record<string, unknown> = {},
  agentRole?: 'worker' | 'verifier',
) {
  const spec = specFor(runId, metadata, agentRole);
  return createBuiltinWorkerTools(spec, {
    db: h.db,
    dataDir: h.dir,
    gateway: h.gateway,
    approvalGate: h.approvalGate,
    abortSignal: new AbortController().signal,
    drainSteers: () => [],
    ...ctxExtra,
  });
}

function approveRequest(
  h: ReturnType<typeof createHarness>,
  request: WorkerApprovalRequest,
  runId: string,
  scope: 'once' | 'run' = 'once',
) {
  const pending = h.approvalGate.createPendingApproval({
    runId,
    cardMessageId: `msg_${Math.random().toString(36).slice(2, 10)}`,
    connector: request.connector,
    destination: request.destination,
    useCase: request.use_case,
    impactSummary: request.impact_summary,
    scope,
    riskTier: request.risk_tier,
  });
  h.approvalGate.decideApproval(pending.id, {
    decision: 'approve',
    decided_by_device_id: 'dev-1',
  });
  return pending;
}

function verifyExecToken(request: BrokerExecRequest): boolean {
  const expected = createHmac('sha256', BROKER_SECRET)
    .update(buildBrokerExecApprovalPayload(request), 'utf8')
    .digest('hex');
  return expected === request.approval_token;
}

function createSandboxRig(
  h: ReturnType<typeof createHarness>,
  options: { readonly onExec?: (request: BrokerExecRequest) => void } = {},
) {
  const execRequests: BrokerExecRequest[] = [];
  const routes: Array<{ readonly route: string; readonly body: Record<string, unknown> }> = [];
  const client = new SandboxBrokerClient({
    baseUrl: 'http://sandbox-broker:9000',
    brokerSecret: BROKER_SECRET,
    approvalGate: h.approvalGate,
    preapprovalStore: new PreapprovalStore(h.db),
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      routes.push({ route: url, body });
      if (url.endsWith('/v1/jobs/exec')) {
        const req = body as unknown as BrokerExecRequest;
        execRequests.push(req);
        options.onExec?.(req);
        return new Response(
          JSON.stringify({
            job_id: req.job_id,
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: 'sandbox-ok',
            stderr: '',
            truncated: false,
            duration_ms: 7,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/jobs/start')) {
        return new Response(
          JSON.stringify({
            job_id: body['job_id'],
            status: 'running',
            started_at: '2026-12-15T00:00:00.000Z',
            expires_at: '2026-12-15T00:10:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/poll')) {
        return new Response(
          JSON.stringify({
            job_id: body['job_id'],
            status: 'running',
            exit_code: null,
            output: 'hello from job',
            output_bytes: 14,
            output_truncated: false,
            ports: [3000],
            started_at: '2026-12-15T00:00:00.000Z',
            ended_at: null,
            expires_at: '2026-12-15T00:10:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/write')) {
        return new Response(
          JSON.stringify({
            job_id: body['job_id'],
            written_bytes: String(body['input_text'] ?? '').length,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/terminate')) {
        return new Response(
          JSON.stringify({ job_id: body['job_id'], killed: true, status: 'killed' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/jobs/list')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                job_id: 'sj_other',
                run_id: 'run_other',
                status: 'exited',
                exit_code: 0,
                output_bytes: 2,
                output_truncated: false,
                ports: [],
                started_at: '2026-12-15T00:00:00.000Z',
                ended_at: '2026-12-15T00:01:00.000Z',
                expires_at: '2026-12-15T00:10:00.000Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected sandbox route ${url}`);
    },
  });
  return { client, execRequests, routes };
}

describe('ADR-0034 audit hardening — P0/P1/P2 contracts', () => {
  it('derives Turn metadata, Worker contracts, runtime tool names and capability catalog from one registry', () => {
    const h = createHarness();
    try {
      const mainTools = toolsForProfileNames('main').sort();
      const workerTools = toolsForProfileNames('worker').sort();
      const verifierTools = toolsForProfileNames('verifier').sort();
      expect(Object.keys(CHAT_TOOL_METADATA).sort()).toEqual(mainTools);
      expect(Object.keys(CORE_WORKER_TOOL_CONTRACTS).sort()).toEqual(workerTools);
      expect(workerTools).not.toContain('git_status');
      expect(workerTools).not.toContain('git_diff');
      expect(workerTools).not.toContain('spawn_subagent');
      expect(workerTools).not.toContain('wait_subagent');
      expect(workerTools).not.toContain('ask_user');
      expect(workerTools).not.toContain('present_media');
      expect(workerTools).toEqual(
        expect.arrayContaining([
          'read_library',
          'read_skill',
          'save_skill',
          'git',
          'shell_job_start',
          'package_install',
          'run_tests',
          'run_build',
          'mcp_list_tools',
          'finish',
        ]),
      );
      expect(verifierTools).toEqual([
        'artifact_glob',
        'artifact_grep',
        'artifact_read',
        'inspect_image',
        'read_library',
        'submit_verdict',
        'verify_browser',
        'verify_exec',
        'verify_job_kill',
        'verify_job_poll',
        'verify_job_start',
      ]);

      const { tools } = makeWorkerTools(h, h.spawnRun());
      expect(Object.keys(tools).sort()).toEqual(
        workerTools.filter((name) => name !== 'commit_goal_changes'),
      );
      expect(CORE_WORKER_TOOL_CONTRACTS.shell?.requiresApproval).toBe(true);
      for (const name of ['shell', 'shell_job_start', 'mcp_call']) {
        expect(getToolDefinition(name)?.approval).toBeTruthy();
      }
      // Own-workspace tests/builds/package_install are default-allowed and carry no approval metadata (ADR-0086).
      for (const name of ['run_tests', 'run_build', 'package_install']) {
        expect(getToolDefinition(name)?.approval).toBeUndefined();
      }
    } finally {
      h.cleanup();
    }
  });

  it('allows reversible shell commands in the run’s own workspace by default without approval cards and still signs broker tokens', async () => {
    const h = createHarness();
    const runId = h.spawnRun();
    const rig = createSandboxRig(h);
    try {
      const first = makeWorkerTools(h, runId, { sandboxClient: rig.client });
      const okRes = await exec(first.tools.shell!, { command: 'echo hi', timeout_sec: 5 });
      expect(okRes['ok']).toBe(true);
      expect(okRes['needs_approval']).toBeUndefined();
      expect(first.state.pendingApproval).toBeNull();
      expect(rig.execRequests).toHaveLength(1);
      const req = rig.execRequests[0]!;
      expect(req.use_case).toBe('worker_shell_exec');
      expect(req.sandbox_profile).toBeUndefined();
      expect(req.memory_mb).toBe(512);
      expect(req.approval_id).toMatch(/^auto:own_workspace:worker_shell_exec:/);
      expect(req.workspace_subdir).toBe(`tasks/${runId}`);
      expect(req.approval_token).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyExecToken(req)).toBe(true);
      // No approval rows or cards are created for own-workspace reversible work.
      const approvals = h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as {
        cnt: number;
      };
      expect(approvals.cnt).toBe(0);

      const second = makeWorkerTools(h, runId, { sandboxClient: rig.client });
      const again = await exec(second.tools.shell!, { command: 'echo again', timeout_sec: 5 });
      expect(again['ok']).toBe(true);
      expect(rig.execRequests).toHaveLength(2);

      // Interactive-app shell commands use the build resource preset instead of legacy caps.
      const appTools = makeWorkerTools(
        h,
        runId,
        { sandboxClient: rig.client },
        { task_kind: 'interactive_app' },
      );
      const appShell = await exec(appTools.tools.shell!, { command: 'vite build', timeout_sec: 5 });
      expect(appShell['ok']).toBe(true);
      const appReq = rig.execRequests.at(-1)!;
      expect(appReq.sandbox_profile).toBe('build');
      expect(appReq.memory_mb).toBeUndefined();
      expect(appReq.cpus).toBeUndefined();
      expect(appReq.pids_limit).toBeUndefined();
      const appStarted = await exec(appTools.tools.shell_job_start!, {
        command: 'node server.js',
        ttl_sec: 60,
      });
      expect(appStarted['ok']).toBe(true);
      const appStartRoute = rig.routes.filter((r) => r.route.endsWith('/v1/jobs/start')).at(-1)!;
      expect(appStartRoute.body['sandbox_profile']).toBe('build');
      expect(appStartRoute.body['memory_mb']).toBeUndefined();
      expect(appStartRoute.body['cpus']).toBeUndefined();
      expect(appStartRoute.body['pids_limit']).toBeUndefined();
      await exec(appTools.tools.shell_job_kill!, { job_id: String(appStarted['job_id']) });
    } finally {
      h.cleanup();
    }
  });

  it('allows persistent jobs, package installs, tests and builds in the own workspace by default and persists job metadata', async () => {
    const h = createHarness();
    const runId = h.spawnRun();
    const rig = createSandboxRig(h);
    try {
      // Persistent job start -> executes immediately inside own workspace, then poll/write/control.
      const startTools = makeWorkerTools(h, runId, { sandboxClient: rig.client });
      const started = await exec(startTools.tools.shell_job_start!, {
        command: 'node server.js',
        ttl_sec: 120,
      });
      expect(started['ok']).toBe(true);
      expect(started['needs_approval']).toBeUndefined();
      const jobId = String(started['job_id']);
      const row = h.db.prepare('SELECT * FROM sandbox_jobs WHERE id = ?').get(jobId) as {
        approval_id: string;
        broker_job_id: string;
        run_id: string;
        status: string;
      };
      expect(row.run_id).toBe(runId);
      expect(row.approval_id).toMatch(/^auto:own_workspace:worker_shell_job:/);
      expect(row.status).toBe('running');
      expect(rig.routes.some((r) => r.route.endsWith('/v1/jobs/start'))).toBe(true);
      const startRoute = rig.routes.find((r) => r.route.endsWith('/v1/jobs/start'))!;
      expect(String(startRoute.body['approval_token'])).toMatch(/^[0-9a-f]{64}$/);
      expect(startRoute.body['use_case']).toBe('worker_shell_job');
      expect(startRoute.body['sandbox_profile']).toBeUndefined();
      expect(startRoute.body['memory_mb']).toBe(512);

      const polled = await exec(startTools.tools.shell_job_poll!, {
        job_id: jobId,
        tail_chars: 200,
      });
      expect(polled['ok']).toBe(true);
      expect(polled['output_tail']).toContain('hello from job');
      expect(polled['ports']).toEqual([3000]);
      const written = await exec(startTools.tools.shell_job_write!, {
        job_id: jobId,
        input_text: 'exit\n',
      });
      expect(written['ok']).toBe(true);
      expect(written['written_bytes']).toBe(5);
      const listed = await exec(startTools.tools.shell_job_list!, {});
      expect(listed['ok']).toBe(true);
      expect(Array.isArray(listed['jobs'])).toBe(true);
      const killed = await exec(startTools.tools.shell_job_kill!, { job_id: jobId });
      expect(killed['ok']).toBe(true);
      expect(killed['status']).toBe('killed');
      const afterKill = h.db.prepare('SELECT status FROM sandbox_jobs WHERE id = ?').get(jobId) as {
        status: string;
      };
      expect(afterKill.status).toBe('killed');

      // Project manifest for package/test/build tools.
      const workspace = join(h.dir, `tasks/${runId}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({
          name: 'audit-app',
          packageManager: 'pnpm@9.0.0',
          scripts: { test: 'node test.js', build: 'node build.js' },
        }),
        'utf8',
      );

      const testTools = makeWorkerTools(h, runId, { sandboxClient: rig.client });
      const testRes = await exec(testTools.tools.run_tests!, {
        filter: 'smoke',
        timeout_sec: 20,
      });
      expect(testRes['ok']).toBe(true);
      expect(testRes['needs_approval']).toBeUndefined();
      expect(String(testRes['command'])).toContain('pnpm run --silent test -- smoke');
      const testReq = rig.execRequests.at(-1)!;
      expect(testReq.use_case).toBe('worker_test_run');
      expect(testReq.sandbox_profile).toBe('build');
      expect(testReq.memory_mb).toBeUndefined();
      expect(testReq.approval_id).toMatch(/^auto:own_workspace:worker_test_run:/);
      expect(verifyExecToken(testReq)).toBe(true);

      const buildTools = makeWorkerTools(h, runId, { sandboxClient: rig.client });
      const buildRes = await exec(buildTools.tools.run_build!, { timeout_sec: 20 });
      expect(buildRes['ok']).toBe(true);
      expect(buildRes['needs_approval']).toBeUndefined();
      expect(String(buildRes['command'])).toContain('pnpm run --silent build');
      const buildReq = rig.execRequests.at(-1)!;
      expect(buildReq.sandbox_profile).toBe('build');
      expect(buildReq.memory_mb).toBeUndefined();
      expect(buildReq.cpus).toBeUndefined();
      expect(buildReq.pids_limit).toBeUndefined();

      // ADR-0086: task-workspace package install with a valid declared manifest is a
      // reversible build capability governed by the controlled sandbox package registry.
      // It auto-allows without approval cards or rows, while still signing broker HMAC tokens
      // and auditing the dependency-set identity.
      const approvalRequests: WorkerApprovalRequest[] = [];
      const installTools = makeWorkerTools(h, runId, {
        sandboxClient: rig.client,
        onApprovalRequired: (req: WorkerApprovalRequest) => approvalRequests.push(req),
      });
      const installed = await exec(installTools.tools.package_install!, { timeout_sec: 30 });
      expect(installed['ok']).toBe(true);
      expect(installed['needs_approval']).toBeUndefined();
      expect(approvalRequests).toHaveLength(0);
      const installReq = rig.execRequests.at(-1)!;
      expect(installReq.use_case).toBe('worker_package_install');
      expect(installReq.sandbox_profile).toBe('build');
      expect(installReq.memory_mb).toBeUndefined();
      expect(installReq.network_profile).toBe('package');
      expect(installReq.package_cache).toBe(true);
      expect(installReq.env_safe['NPM_CONFIG_CACHE']).toBe('/cache/npm');
      expect(installReq.env_safe['NPM_CONFIG_STORE_DIR']).toBe('/cache/pnpm');
      expect(installReq.approval_id).toMatch(/^auto:own_workspace:worker_package_install:/);
      expect(verifyExecToken(installReq)).toBe(true);

      const expectedIdentity = resolvePackageInstallIdentity(workspace, 'pnpm');
      expect(expectedIdentity.destination).toMatch(/^package:pnpm:audit-app@[0-9a-f]{16}$/);
      expect(
        formatApprovalCardDestination('worker_package_install', expectedIdentity.destination),
      ).toMatch(/^audit-app · pnpm（依赖集 [0-9a-f]{8}）$/);
      expect(formatApprovalCardDestination('worker_web_fetch', 'example.com')).toBe('example.com');

      const approvals = h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as {
        cnt: number;
      };
      expect(approvals.cnt).toBe(0);
      const pkgAudit = h.db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'permission.auto_allowed'
           ORDER BY timestamp DESC LIMIT 1`,
        )
        .get() as { metadata_json: string } | undefined;
      expect(pkgAudit).toBeTruthy();
      const pkgAuditMeta = JSON.parse(pkgAudit!.metadata_json) as Record<string, unknown>;
      expect(pkgAuditMeta['reason_code']).toBe('task_workspace_package_registry');
      expect(pkgAuditMeta['package_identity']).toBe(expectedIdentity.destination);
      expect(pkgAuditMeta['package_manager']).toBe('pnpm');
      expect(pkgAuditMeta['package_digest']).toMatch(/^[0-9a-f]{16}$/);

      // ADR-0086: package_set grants are retired; creating one fails closed while existing
      // validation for site/project grants remains enforced.
      const store = new AutonomyGrantStore(h.db);
      expect(() =>
        store.createGrant({
          spec: {
            kind: 'site',
            scope: { connector: 'browser', origin: '*.example.com' },
            constraints: {},
          },
          sourceKind: 'legacy_migration',
          actorDeviceId: 'dev-1',
        }),
      ).toThrowError(AiloraError);
      expect(() =>
        store.createGrant({
          spec: {
            kind: 'package_set',
            scope: {
              project_key: '',
              package_identity: expectedIdentity.destination,
            },
            constraints: {},
          },
          sourceKind: 'legacy_migration',
          actorDeviceId: 'dev-1',
        }),
      ).toThrowError(AiloraError);
      expect(() =>
        store.createGrant({
          spec: {
            kind: 'project',
            scope: {
              target_kind: 'goal_workspace',
              goal_id: 'gol_test',
              base_rel_path: '../escape',
            },
            constraints: {},
          },
          sourceKind: 'legacy_migration',
          actorDeviceId: 'dev-1',
        }),
      ).toThrowError(AiloraError);

      // Changed manifests in a fresh run also auto-allow inside the task workspace when
      // package capability is available, with zero approval cards and a fresh identity hash.
      const run3 = h.spawnRun({ title: 'Changed Package Run' });
      const workspace3 = join(h.dir, `tasks/${run3}`);
      mkdirSync(workspace3, { recursive: true });
      writeFileSync(
        join(workspace3, 'package.json'),
        JSON.stringify({
          name: 'audit-app',
          packageManager: 'pnpm@9.0.0',
          dependencies: { leftpad: '2.0.0' },
          scripts: { test: 'node test.js', build: 'node build.js' },
        }),
        'utf8',
      );
      const changedTools = makeWorkerTools(h, run3, {
        sandboxClient: rig.client,
        onApprovalRequired: (req: WorkerApprovalRequest) => approvalRequests.push(req),
      });
      const changedRes = await exec(changedTools.tools.package_install!, { timeout_sec: 30 });
      expect(changedRes['ok']).toBe(true);
      expect(changedRes['needs_approval']).toBeUndefined();
      expect(approvalRequests).toHaveLength(0);
      expect(rig.execRequests.at(-1)?.approval_id).toMatch(
        /^auto:own_workspace:worker_package_install:/,
      );

      // Missing manifest still fails closed before invoking the broker or issuing approvals.
      const run4 = h.spawnRun({ title: 'Missing Manifest Run' });
      const workspace4 = join(h.dir, `tasks/${run4}`);
      mkdirSync(workspace4, { recursive: true });
      const execCountBeforeMissing = rig.execRequests.length;
      const missingTools = makeWorkerTools(h, run4, {
        sandboxClient: rig.client,
        onApprovalRequired: (req: WorkerApprovalRequest) => approvalRequests.push(req),
      });
      const missingRes = await exec(missingTools.tools.package_install!, { timeout_sec: 30 });
      expect(missingRes['ok']).toBe(false);
      expect(missingRes['needs_approval']).toBeUndefined();
      expect(rig.execRequests).toHaveLength(execCountBeforeMissing);
      expect(approvalRequests).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('runs external CLI adapters only inside sandbox-broker after approval, scans artifacts and gates acceptance', async () => {
    const h = createHarness();
    const runId = h.spawnRun({ title: 'External CLI Task' });
    const workspace = join(h.dir, `tasks/${runId}`);
    const rig = createSandboxRig(h, {
      onExec: (req) => {
        if (req.use_case === 'worker_external_agent') {
          writeFileSync(
            join(workspace, 'report.md'),
            '# Sandbox result\n\nwritten in sandbox',
            'utf8',
          );
        }
      },
    });
    const adapter = new ExternalCliWorkerAdapter('codex', 'Codex CLI', 'codex', (prompt) => [
      'exec',
      prompt,
    ]);
    const baseCtx = {
      db: h.db,
      dataDir: h.dir,
      gateway: h.gateway,
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    };
    try {
      const roleDenied = await adapter.execute(
        { ...specFor(runId), agentRole: 'verifier' },
        baseCtx,
      );
      expect(roleDenied.status).toBe('failed');
      expect(roleDenied.errorCode).toBe('ERR_AUTH_FORBIDDEN');
      expect(rig.execRequests).toHaveLength(0);

      const noBroker = await adapter.execute(specFor(runId), {
        ...baseCtx,
        sandboxClient: undefined,
      } as never);
      expect(noBroker.status).toBe('failed');
      expect(noBroker.errorCode).toBe('ERR_SANDBOX_BROKER_UNAVAILABLE');

      const interrupted = await adapter.execute(specFor(runId), baseCtx);
      expect(interrupted.status).toBe('interrupted');
      expect(interrupted.interruption?.awaiting).toBe('approval');
      expect(rig.execRequests).toHaveLength(0);
      const approvalReq =
        interrupted.interruption?.awaiting === 'approval'
          ? interrupted.interruption.approval_request
          : undefined;
      expect(approvalReq?.use_case).toBe('worker_external_agent');
      expect(approvalReq?.risk_tier).toBe('high');
      const approved = approveRequest(h, approvalReq!, runId);

      const completed = await adapter.execute(specFor(runId), baseCtx);
      expect(completed.status).toBe('completed');
      expect(completed.acceptancePassed).toBe(true);
      expect(completed.artifacts.map((a) => a.path)).toContain('report.md');
      expect(existsSync(workspace)).toBe(true);
      expect(existsSync(join(h.dir, `tasks/${runId}-evidence`))).toBe(true);
      expect(rig.execRequests).toHaveLength(1);
      const req = rig.execRequests[0]!;
      expect(req.command[0]).toBe('codex');
      expect(req.command[1]).toBe('exec');
      expect(req.env_safe).toEqual({ CI: '1' });
      expect(req.network_profile).toBeUndefined();
      expect(req.workspace_subdir).toBe(`tasks/${runId}`);
      expect(req.approval_id).toBe(approved.id);
      expect(verifyExecToken(req)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('supports 1:N boards keyed by source_run_id + deliverable_key, multi-app finish, reuse and explicit partial failures', async () => {
    const h = createHarness();
    const runId = h.spawnRun({ title: 'Multi App Task', intent: 'Build multiple apps' });
    const workspace = join(h.dir, `tasks/${runId}`);
    mkdirSync(workspace, { recursive: true });
    const bridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => undefined);
    const ctxExtra = { deskBridge: bridge, browserSessionManager: createFakeBrowserSessionPort() };
    const html = (name: string) =>
      `<!doctype html><html><body><h1>${name}</h1><button type="button" id="b">Go</button><script>document.getElementById("b").addEventListener("click", function () { console.log("ok"); });</script></body></html>`;
    try {
      const session = makeWorkerTools(h, runId, ctxExtra, { task_kind: 'interactive_app' });
      for (const [key, title] of [
        ['alpha', 'Alpha 应用'],
        ['beta', 'Beta 应用'],
      ] as const) {
        const w = await exec(session.tools.write!, {
          path: `apps/${key}/index.html`,
          content: html(title),
        });
        expect(w['ok']).toBe(true);
      }
      const publishInput = {
        summary: '两个应用都已完成。',
        publish_boards: [
          {
            deliverable_key: 'alpha',
            html_path: 'apps/alpha/index.html',
            title: 'Alpha 应用',
            summary: '第一个应用',
            app_mode: 'interactive',
          },
          {
            deliverable_key: 'beta',
            html_path: 'apps/beta/index.html',
            title: 'Beta 应用',
            summary: '第二个应用',
            app_mode: 'interactive',
          },
        ],
      };
      const firstFinish = await exec(session.tools.finish!, publishInput);
      expect(firstFinish['ok']).toBe(true);
      expect(firstFinish['accepted']).toBe(true);
      expect((firstFinish['published_boards'] as unknown[]).length).toBe(2);
      const rowsFirst = h.db
        .prepare(
          'SELECT id, source_run_id, deliverable_key, config_json FROM boards WHERE source_run_id = ? AND deleted_at IS NULL ORDER BY deliverable_key ASC',
        )
        .all(runId) as Array<{
        id: string;
        source_run_id: string;
        deliverable_key: string;
        config_json: string;
      }>;
      expect(rowsFirst.map((r) => r.deliverable_key)).toEqual(['alpha', 'beta']);
      expect(rowsFirst.every((r) => r.source_run_id === runId)).toBe(true);
      expect(JSON.parse(rowsFirst[0]!.config_json).html).toContain('Alpha 应用');
      expect(JSON.parse(rowsFirst[1]!.config_json).html).toContain('Beta 应用');

      // Re-finishing updates both boards in place, never duplicating.
      const secondFinish = await exec(
        makeWorkerTools(h, runId, ctxExtra, { task_kind: 'interactive_app' }).tools.finish!,
        publishInput,
      );
      expect(secondFinish['ok']).toBe(true);
      const rowsSecond = h.db
        .prepare(
          'SELECT id, deliverable_key FROM boards WHERE source_run_id = ? AND deleted_at IS NULL ORDER BY deliverable_key ASC',
        )
        .all(runId) as Array<{ id: string; deliverable_key: string }>;
      expect(rowsSecond.map((r) => r.id)).toEqual(rowsFirst.map((r) => r.id));

      // Partial failure: valid app publishes, missing app fails explicitly; retry completes the set.
      const run2 = h.spawnRun({ title: 'Partial App Task', intent: 'Build two apps' });
      const workspace2 = join(h.dir, `tasks/${run2}`);
      mkdirSync(join(workspace2, 'apps/one'), { recursive: true });
      writeFileSync(join(workspace2, 'apps/one/index.html'), html('One'), 'utf8');
      const partialSession = makeWorkerTools(h, run2, ctxExtra, { task_kind: 'interactive_app' });
      const partial = await exec(partialSession.tools.finish!, {
        summary: '尝试发布。',
        publish_boards: [
          {
            deliverable_key: 'one',
            html_path: 'apps/one/index.html',
            title: 'One',
            summary: 'ok',
            app_mode: 'interactive',
          },
          {
            deliverable_key: 'two',
            html_path: 'apps/two/index.html',
            title: 'Two',
            summary: 'missing',
            app_mode: 'interactive',
          },
        ],
      });
      expect(partial['ok']).toBe(false);
      expect(partial['partial']).toBe(true);
      expect((partial['published_boards'] as unknown[]).length).toBe(1);
      expect(
        (partial['failed_boards'] as Array<{ deliverable_key: string }>)[0]?.deliverable_key,
      ).toBe('two');
      const run2RowsAfterPartial = h.db
        .prepare(
          'SELECT id, deliverable_key FROM boards WHERE source_run_id = ? AND deleted_at IS NULL ORDER BY deliverable_key ASC',
        )
        .all(run2) as Array<{ id: string; deliverable_key: string }>;
      expect(run2RowsAfterPartial.map((r) => r.deliverable_key)).toEqual(['one']);

      mkdirSync(join(workspace2, 'apps/two'), { recursive: true });
      writeFileSync(join(workspace2, 'apps/two/index.html'), html('Two'), 'utf8');
      const retrySession = makeWorkerTools(h, run2, ctxExtra, { task_kind: 'interactive_app' });
      const retry = await exec(retrySession.tools.finish!, {
        summary: '两个应用都发布好了。',
        publish_boards: [
          {
            deliverable_key: 'one',
            html_path: 'apps/one/index.html',
            title: 'One',
            summary: 'ok',
            app_mode: 'interactive',
          },
          {
            deliverable_key: 'two',
            html_path: 'apps/two/index.html',
            title: 'Two',
            summary: 'ok now',
            app_mode: 'interactive',
          },
        ],
      });
      expect(retry['ok']).toBe(true);
      const run2RowsFinal = h.db
        .prepare(
          'SELECT id, deliverable_key FROM boards WHERE source_run_id = ? AND deleted_at IS NULL ORDER BY deliverable_key ASC',
        )
        .all(run2) as Array<{ id: string; deliverable_key: string }>;
      expect(run2RowsFinal.map((r) => r.deliverable_key)).toEqual(['one', 'two']);
      expect(run2RowsFinal[0]!.id).toBe(run2RowsAfterPartial[0]!.id);
    } finally {
      h.cleanup();
    }
  });

  it('enforces active skill tool/egress scopes at runtime through real read_skill/save_skill tools', async () => {
    const h = createHarness();
    const runId = h.spawnRun({ title: 'Skill Runtime Task' });
    try {
      const saveSession = makeWorkerTools(h, runId);
      const saved = await exec(saveSession.tools.save_skill!, {
        slug: 'safe-reader',
        name: '安全阅读',
        description: '只读文件并从允许的域名读网页',
        instructions_md: '# 安全阅读\n\n1. 读取文件\n2. 从 api.example.com 获取资料',
        allowed_tools: ['read', 'web_fetch'],
        egress_domains: ['api.example.com'],
      });
      expect(saved['ok']).toBe(true);
      expect(saved['pending_approval']).toBe(true);
      expect(existsSync(join(h.dir, String(saved['path'])))).toBe(true);
      const svc = new PluginService(h.db, h.dir);
      const savedPlugin = svc
        .listPlugins()
        .find((plugin) =>
          plugin.components.some(
            (comp) => comp.component_type === 'skill' && comp.component_key === 'safe-reader',
          ),
        )!;
      svc.approveComponent(savedPlugin.name, 'skill', 'safe-reader', 'dev_test');

      const session = makeWorkerTools(h, runId);
      const loaded = await exec(session.tools.read_skill!, { slug: 'safe-reader' });
      expect(loaded['ok']).toBe(true);
      expect(loaded['activated']).toBe(true);
      expect(session.state.activeSkillScope?.slug).toBe('safe-reader');

      // Disallowed tool is blocked by the runtime wrapper.
      const deniedWrite = await exec(session.tools.write!, {
        path: 'blocked.md',
        content: 'should not exist',
      });
      expect(deniedWrite['ok']).toBe(false);
      expect(deniedWrite['skill_scope_denied']).toBe(true);
      expect(existsSync(join(h.dir, `tasks/${runId}/blocked.md`))).toBe(false);

      // Allowed tool works.
      const missingRead = await exec(session.tools.read!, { path: 'missing.md' });
      expect(missingRead['error']).toContain('not found');
      expect(missingRead['skill_scope_denied']).toBeUndefined();

      // Disallowed egress host is denied before any connector call.
      const deniedEgress = await exec(session.tools.web_fetch!, {
        url: 'https://evil.example/data',
      });
      expect(deniedEgress['ok']).toBe(false);
      expect(deniedEgress['skill_scope_denied']).toBe(true);
      expect(String(deniedEgress['error'])).toMatch(/egress|domain|not allowed/i);

      // Allowed egress host passes the skill gate and reaches the missing-connector notice instead.
      const allowedHost = await exec(session.tools.web_fetch!, {
        url: 'https://api.example.com/data',
      });
      expect(allowedHost['skill_scope_denied']).toBeUndefined();
      expect(String(allowedHost['error'] ?? '')).toContain('connector unavailable');
    } finally {
      h.cleanup();
    }
  });

  it('takes a pre-mutation snapshot before file changes, diffs/restores it, and persists plan dependency metadata', async () => {
    const h = createHarness();
    const runId = h.spawnRun({ title: 'Snapshot Plan Task' });
    const workspace = join(h.dir, `tasks/${runId}`);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'base.md'), 'base content\n', 'utf8');
    const childRunId = h.spawnRun({ title: 'Plan owner child' });
    const bridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => undefined);
    try {
      const { tools } = makeWorkerTools(h, runId, { deskBridge: bridge });
      await exec(tools.read!, { path: 'base.md' });
      const wrote = await exec(tools.write!, {
        path: 'base.md',
        content: 'changed content\n',
      });
      expect(wrote['ok']).toBe(true);
      expect(readFileSync(join(workspace, 'base.md'), 'utf8')).toBe('changed content\n');
      const snap = h.db
        .prepare(
          "SELECT id, label FROM workspace_snapshots WHERE run_id = ? AND label = 'pre-mutation' ORDER BY created_at DESC LIMIT 1",
        )
        .get(runId) as { id: string; label: string } | undefined;
      expect(snap).toBeTruthy();

      const diff = await exec(tools.workspace_diff!, { snapshot_id: snap!.id });
      expect(diff['ok']).toBe(true);
      expect(diff['modified']).toContain('base.md');

      const restored = await exec(tools.workspace_restore!, { snapshot_id: snap!.id });
      expect(restored['ok']).toBe(true);
      expect(readFileSync(join(workspace, 'base.md'), 'utf8')).toBe('base content\n');

      const plan = await exec(tools.update_plan!, {
        steps: [
          { id: 'step_a', title: '第一步', status: 'done' },
          {
            id: 'step_b',
            title: '第二步',
            status: 'pending',
            depends_on: ['step_a'],
            owner_run_id: childRunId,
            artifact_refs: ['library://lib_1'],
            parallel_group: 'lane-1',
          },
        ],
      });
      expect(plan['ok']).toBe(true);
      const rows = h.db
        .prepare(
          'SELECT title, depends_on_json, owner_run_id, artifact_refs_json, parallel_group FROM run_plan_steps WHERE run_id = ? ORDER BY seq ASC',
        )
        .all(runId) as Array<{
        title: string;
        depends_on_json: string;
        owner_run_id: string | null;
        artifact_refs_json: string;
        parallel_group: string | null;
      }>;
      expect(rows).toHaveLength(2);
      expect(JSON.parse(rows[1]!.depends_on_json)).toEqual(['step_a']);
      expect(rows[1]!.owner_run_id).toBe(childRunId);
      expect(JSON.parse(rows[1]!.artifact_refs_json)).toEqual(['library://lib_1']);
      expect(rows[1]!.parallel_group).toBe('lane-1');
    } finally {
      h.cleanup();
    }
  });

  it('fails closed on package_install for undeclared, malformed, and unknown-ecosystem workspaces', async () => {
    const h = createHarness();
    try {
      const runId = h.spawnRun({ title: 'D15 Package Toolchain Task' });
      const workspace = join(h.dir, `tasks/${runId}`);
      mkdirSync(workspace, { recursive: true });
      let execCalls = 0;
      const fakeSandbox = {
        async execJob() {
          execCalls += 1;
          throw new Error('sandbox must not be called when toolchain identity is unresolved');
        },
      } as unknown as SandboxBrokerClient;

      // 1. Valid package.json with scripts but no packageManager field and no lockfile:
      // script execution may keep the npm convenience default, but installation is ambiguous.
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ name: 'ambiguous-app', scripts: { test: 'node --test' } }),
        'utf8',
      );
      const ambiguousTools = makeWorkerTools(h, runId, { sandboxClient: fakeSandbox });
      const ambiguousRes = await exec(ambiguousTools.tools.package_install!, { timeout_sec: 30 });
      expect(ambiguousRes['ok']).toBe(false);
      expect(ambiguousRes['error_code']).toBe('ERR_POLICY_DENIED');
      expect(ambiguousRes['code']).toBe('ERR_POLICY_DENIED');
      expect(ambiguousRes['reason_code']).toBe('package_identity_unresolved');
      expect(String(ambiguousRes['agent_feedback'] ?? '')).toContain('ask the user');
      expect(execCalls).toBe(0);

      // 2. Malformed package.json fails closed rather than guessing npm.
      writeFileSync(join(workspace, 'package.json'), '{ not-json', 'utf8');
      const malformedRes = await exec(
        makeWorkerTools(h, runId, { sandboxClient: fakeSandbox }).tools.package_install!,
        { timeout_sec: 30 },
      );
      expect(malformedRes['ok']).toBe(false);
      expect(malformedRes['error_code']).toBe('ERR_POLICY_DENIED');
      expect(malformedRes['reason_code']).toBe('package_identity_unresolved');
      expect(execCalls).toBe(0);

      // 3. Unrecognized ecosystem manifest (no manifest understood by the resolver).
      rmSync(join(workspace, 'package.json'));
      writeFileSync(join(workspace, 'deno.json'), JSON.stringify({ tasks: { test: 'deno test' } }));
      const unknownRes = await exec(
        makeWorkerTools(h, runId, { sandboxClient: fakeSandbox }).tools.package_install!,
        { timeout_sec: 30 },
      );
      expect(unknownRes['ok']).toBe(false);
      expect(unknownRes['error_code']).toBe('ERR_POLICY_DENIED');
      expect(unknownRes['reason_code']).toBe('package_identity_unresolved');
      expect(execCalls).toBe(0);

      // 4. Declared manager with an unknown value also fails closed.
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ packageManager: 'deno@2.0.0', scripts: { test: 'deno test' } }),
        'utf8',
      );
      const badManagerRes = await exec(
        makeWorkerTools(h, runId, { sandboxClient: fakeSandbox }).tools.package_install!,
        { timeout_sec: 30 },
      );
      expect(badManagerRes['ok']).toBe(false);
      expect(badManagerRes['error_code']).toBe('ERR_POLICY_DENIED');
      expect(badManagerRes['reason_code']).toBe('package_identity_unresolved');
      expect(execCalls).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});
