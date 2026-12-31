import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import {
  APP_DELIVERY_CONTRACT,
  TOOL_REGISTRY,
  buildBrokerExecApprovalPayload,
  formatAppDeliveryContractForMain,
  formatAppDeliveryContractForVerifier,
  formatAppDeliveryContractForWorker,
  isEgressEligibleHostname,
  type BrokerExecRequest,
  type BrokerHealthResponse,
  type SandboxRuntimeStatus,
} from '@ailora/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalGate,
  AutonomyGrantStore,
  PermissionEngine,
  buildApprovalAutonomyOffers,
  listActiveAuthorizations,
} from '../approval/index.js';
import {
  SandboxBrokerClient,
  SandboxStatusProbe,
  deriveBuildProfileCapability,
  derivePackageProfileCapability,
  type BuildProfileCapability,
} from '../capabilities/index.js';
import {
  applyWorkerPlanUpdate,
  listRunPlanSteps,
  openAiloraDatabase,
  reopenLastPlanStepForAcceptance,
  runMigrations,
} from '../db/index.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  buildLiveWorkspaceSnapshot,
  formatRuntimeCapabilitiesLine,
} from '../interaction/agent-core.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { AILORA_HANDBOOK_VERSION, AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import {
  ACCEPTANCE_PHASE_CONTEXT_KEY,
  RunStore,
  RunWorker,
  clearRunAcceptancePhase,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
  setRunAcceptancePhase,
  setRunRepairPhase,
} from '../orchestrator/index.js';
import {
  RUN_BUILD_PROFILE_CONTEXT_KEY,
  RUN_PACKAGE_PROFILE_CONTEXT_KEY,
  combineRunBuildCapability,
  combineRunPackageCapability,
  resolveFrozenRunBuildProfile,
  resolveFrozenRunBuildProfileAsync,
} from '../orchestrator/run-worker.js';
import { runReservedDefectRepair } from '../orchestrator/acceptance/repair.js';
import {
  classifyWorkerFailure,
  getOrCreateTaskState,
} from '../orchestrator/acceptance/retry-policy.js';
import { runAcceptancePipeline } from '../orchestrator/acceptance/index.js';
import { WatchObserver } from '../watch/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { buildBuiltinWorkerSystemPrefix } from '../worker/builtin-agent.js';
import {
  BuiltinGeneralWorkerAdapter,
  createBuiltinWorkerTools,
  hasActiveSandboxJobsForRun,
  terminateActiveSandboxJobsForRun,
} from '../worker/index.js';
import { detectWorkspaceToolchain } from '../worker/acceptance.js';
import { buildEvaluatorSystemPrompt } from '../worker/evaluator/agent.js';
import { verifyInteractiveAppHtml } from '../worker/skills/interactive-app.js';

const ROOT = resolve(process.cwd(), '..', '..');
const BROKER_SECRET = 'adr0086_broker_secret_32_bytes_min';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const MOCK_USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

function toolResponse(
  toolName: string,
  input: unknown,
  id = `tc_${toolName}_${Math.random().toString(36).slice(2, 8)}`,
): MockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function narratedToolResponse(
  text: string,
  toolName: string,
  input: unknown,
  id = `tc_${toolName}_${Math.random().toString(36).slice(2, 8)}`,
): MockResponse {
  return {
    content: [
      { type: 'text', text },
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0086-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('adr0086-master-key');
  vault.setSecret('cred://openai', 'sk-adr0086-test');
  const store = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, vault, store, approvalGate };
}

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function createMockGateway(
  h: ReturnType<typeof createHarness>,
  doGenerate: (options?: unknown) => Promise<MockResponse>,
): ModelGateway {
  return new ModelGateway({
    db: h.db,
    vault: h.vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 2.5,
          outputCostPer1M: 10,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async (options) => doGenerate(options),
      }),
  });
}

function makeSandboxStatus(overrides: Partial<SandboxRuntimeStatus> = {}): SandboxRuntimeStatus {
  return {
    configured: true,
    sandbox_ready: true,
    broker_status: 'ready',
    docker_ready: true,
    sandbox_image_present: true,
    degraded_reasons: [],
    package_profile: {
      enabled: true,
      registry_configured: true,
      cache_dir: '/var/lib/ailora/cache/packages',
    },
    build_profile: {
      enabled: true,
      mode: 'public',
      cache_dir: '/var/lib/ailora/cache/packages',
    },
    last_checked_at: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

function createBlockedBuildSandboxClient(h: ReturnType<typeof createHarness>): SandboxBrokerClient {
  return new SandboxBrokerClient({
    baseUrl: 'http://sandbox-broker.test:9001',
    brokerSecret: BROKER_SECRET,
    approvalGate: h.approvalGate,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
            message: 'Build network disabled',
            retryable: false,
            trace_id: 'tr_build_blocked',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
  });
}

type FakeBrokerFailure = number | { readonly status: number; readonly code: string } | void;

function createFakeSandboxClient(
  h: ReturnType<typeof createHarness>,
  options: {
    readonly onExec?: (req: BrokerExecRequest) => {
      readonly exit_code?: number;
      readonly stdout?: string;
      readonly stderr?: string;
    } | void;
    readonly onKill?: (jobId: string) => FakeBrokerFailure;
    readonly onPoll?: (jobId: string) => FakeBrokerFailure;
    readonly onWrite?: (jobId: string) => FakeBrokerFailure;
    readonly onStart?: (req: Record<string, unknown>) => void;
    readonly healthResponse?: BrokerHealthResponse;
  } = {},
) {
  const execRequests: BrokerExecRequest[] = [];
  const killRequests: string[] = [];
  const startRequests: Array<Record<string, unknown>> = [];
  const writeRequests: Array<Record<string, unknown>> = [];
  const failureResponse = (outcome: FakeBrokerFailure): Response | null => {
    if (!outcome) return null;
    const status = typeof outcome === 'number' ? outcome : outcome.status;
    if (status < 400) return null;
    const code = typeof outcome === 'number' ? 'ERR_SANDBOX_BROKER_UNAVAILABLE' : outcome.code;
    return new Response(
      JSON.stringify({
        error: {
          code,
          message: 'simulated broker failure',
          retryable: false,
          trace_id: 'tr_fake_broker',
        },
      }),
      { status, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (url.endsWith('/terminate')) {
      const jobId = String(body?.job_id ?? '');
      killRequests.push(jobId);
      const failure = failureResponse(options.onKill?.(jobId));
      if (failure) return failure;
      return new Response(JSON.stringify({ job_id: jobId, killed: true, status: 'killed' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/v1/jobs/start')) {
      const req = body as Record<string, unknown>;
      startRequests.push(req);
      options.onStart?.(req);
      const nowMs = Date.now();
      const ttlMs = typeof req['ttl_ms'] === 'number' ? req['ttl_ms'] : 60_000;
      return new Response(
        JSON.stringify({
          job_id: req['job_id'],
          status: 'running',
          started_at: new Date(nowMs).toISOString(),
          expires_at: new Date(nowMs + ttlMs).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/write')) {
      const req = body as Record<string, unknown>;
      writeRequests.push(req);
      const failure = failureResponse(options.onWrite?.(String(req['job_id'] ?? '')));
      if (failure) return failure;
      return new Response(
        JSON.stringify({
          job_id: req['job_id'],
          written_bytes: Buffer.byteLength(String(req['input_text'] ?? ''), 'utf8'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/poll')) {
      const req = body as Record<string, unknown>;
      const failure = failureResponse(options.onPoll?.(String(req['job_id'] ?? '')));
      if (failure) return failure;
      const nowIso = new Date().toISOString();
      return new Response(
        JSON.stringify({
          job_id: req['job_id'],
          status: 'running',
          exit_code: null,
          output: 'server listening on 8000\n',
          output_bytes: 25,
          output_truncated: false,
          ports: [8000],
          started_at: nowIso,
          ended_at: null,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/v1/health')) {
      return new Response(
        JSON.stringify(
          options.healthResponse ?? {
            status: 'ok',
            active_jobs: 0,
            max_concurrent_jobs: 2,
            browser_active: false,
            docker_ready: true,
            sandbox_image_present: true,
            degraded_reasons: [],
            package_profile: {
              enabled: true,
              registry_configured: true,
              cache_dir: '/var/lib/ailora/cache/packages',
            },
            build_profile: {
              enabled: true,
              mode: 'public',
              cache_dir: '/var/lib/ailora/cache/packages',
            },
            browser_profile: {
              enabled: true,
              active: false,
              refs: 0,
              max_sessions: 1,
              idle_reap_ms: 300_000,
            },
            egress_profile: {
              enabled: true,
              network_name: 'ailora-egress-net',
              proxy_container: 'ailora-egress-proxy',
              proxy_running: true,
              active_tokens: 0,
            },
          },
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/v1/jobs/exec')) {
      const req = body as BrokerExecRequest;
      execRequests.push(req);
      const custom = options.onExec?.(req);
      return new Response(
        JSON.stringify({
          job_id: req.job_id,
          exit_code: custom?.exit_code ?? 0,
          timed_out: false,
          oom_killed: false,
          duration_ms: 15,
          stdout: custom?.stdout ?? 'ok',
          stderr: custom?.stderr ?? '',
          truncated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const client = new SandboxBrokerClient({
    baseUrl: 'http://sandbox-broker.test:9001',
    brokerSecret: BROKER_SECRET,
    approvalGate: h.approvalGate,
    fetchFn,
  });
  const verifyExecToken = (req: BrokerExecRequest): boolean => {
    const { approval_token, ...unsigned } = req;
    const expected = createHmac('sha256', BROKER_SECRET)
      .update(buildBrokerExecApprovalPayload(unsigned), 'utf8')
      .digest('hex');
    return approval_token === expected;
  };
  return { client, execRequests, killRequests, startRequests, writeRequests, verifyExecToken };
}

function spawnWorkerRun(
  store: RunStore,
  idKey: string,
  overrides?: {
    readonly createdAt?: string;
    readonly timeoutMs?: number;
    readonly threadId?: string;
  },
) {
  const createdAt = overrides?.createdAt ?? '2026-12-25T00:00:00.000Z';
  const threadId = overrides?.threadId ?? 'thread_main';
  const { run } = store.spawnRun(
    {
      schema_version: '1.0',
      idempotency_key: idKey,
      trace_id: `tr_${idKey}`,
      thread_id: threadId,
      session_key: `ailora:web:${threadId}`,
      title: '三维太阳系应用',
      intent: '构建三维太阳系应用',
      acceptance_criteria: ['可交互运行'],
      mode: 'react',
      credential_scope: [],
      constraints: {
        max_rounds: 6,
        max_cost_usd: 0.5,
        timeout_ms: overrides?.timeoutMs ?? 60_000,
        durability: 'async',
      },
      input_refs: [],
    },
    createdAt,
  );
  return run;
}

function makeWorkerSpec(runId: string, title: string, intent: string) {
  return {
    runId,
    threadId: 'thread_main',
    traceId: `tr_${runId}`,
    mode: 'react' as const,
    adapter: 'builtin' as const,
    title,
    intent,
    acceptanceCriteria: ['Working deliverable'],
    workspaceSubdir: `tasks/${runId}`,
    credentialScope: [] as const,
    inputRefs: [] as const,
    maxRounds: 8,
    maxCostUsd: 0.5,
    timeoutMs: 30_000,
  };
}

function insertActiveSandboxJob(
  h: ReturnType<typeof createHarness>,
  runId: string,
  id: string,
  brokerJobId = `sj_${id}`,
): void {
  const nowIso = '2026-12-25T00:00:00.000Z';
  h.db
    .prepare(
      `INSERT INTO sandbox_jobs (
         id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
         approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
         started_at, last_polled_at, ended_at, expires_at
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
    )
    .run(
      id,
      runId,
      'thread_main',
      brokerJobId,
      JSON.stringify(['sh']),
      `tasks/${runId}`,
      `apr_${id}`,
      nowIso,
      nowIso,
      '2026-12-25T00:10:00.000Z',
    );
}

describe('ADR-0086: controlled sandbox package install, single app contract, loop guard & lifecycle', () => {
  it('derives accurate build_profile capability truth across broker health states while keeping historical package_profile helpers compatible (ADR-0088)', async () => {
    expect(deriveBuildProfileCapability(makeSandboxStatus())).toEqual({
      available: true,
      enabled: true,
      cache_configured: true,
    });
    expect(
      deriveBuildProfileCapability(
        makeSandboxStatus({
          build_profile: {
            enabled: false,
            mode: 'disabled',
            cache_dir: '/var/lib/ailora/cache/packages',
          },
        }),
      ),
    ).toMatchObject({
      available: false,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
    });
    expect(
      deriveBuildProfileCapability(
        makeSandboxStatus({
          degraded_reasons: ['egress_proxy_unavailable'],
        }),
      ),
    ).toMatchObject({
      available: false,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    });
    expect(
      deriveBuildProfileCapability(
        makeSandboxStatus({
          sandbox_ready: false,
          broker_status: 'degraded',
          docker_ready: false,
          degraded_reasons: ['docker_unavailable'],
        }),
      ),
    ).toMatchObject({
      available: false,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    });
    // Historical package_profile helper stays read-compatible, but an older broker without
    // build_profile must not be sent network_profile:'build' by new core.
    expect(derivePackageProfileCapability(makeSandboxStatus()).available).toBe(true);
    expect(deriveBuildProfileCapability(makeSandboxStatus({ build_profile: null }))).toMatchObject({
      available: false,
      enabled: false,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
    });

    const h = createHarness();
    const rig = createFakeSandboxClient(h);
    const probe = new SandboxStatusProbe(rig.client, { intervalMs: 0 });
    const status = await probe.awaitStatus({ timeoutMs: 1000 });
    expect(status.sandbox_ready).toBe(true);
    expect(status.build_profile).toEqual({
      enabled: true,
      mode: 'public',
      cache_dir: '/var/lib/ailora/cache/packages',
    });
    probe.stop();

    const enabledSnapshot = buildLiveWorkspaceSnapshot(h.db, makeSandboxStatus());
    expect(enabledSnapshot).toContain('runtime_capabilities:');
    expect(enabledSnapshot).toContain('build_network=enabled');
    expect(enabledSnapshot).not.toContain('http://');
    expect(enabledSnapshot).not.toContain('https://');

    const disabledSnapshot = buildLiveWorkspaceSnapshot(
      h.db,
      makeSandboxStatus({
        build_profile: {
          enabled: false,
          mode: 'disabled',
          cache_dir: '/var/lib/ailora/cache/packages',
        },
      }),
    );
    expect(disabledSnapshot).toContain('build_network=disabled (disabled_by_deployment');
    expect(disabledSnapshot).toContain('do not promise downloading external packages');
    expect(
      formatRuntimeCapabilitiesLine({
        configured: true,
        sandbox_ready: false,
        broker_status: 'unchecked',
        docker_ready: null,
        sandbox_image_present: null,
        degraded_reasons: [],
        package_profile: null,
        build_profile: null,
        last_checked_at: null,
      }),
    ).toBeNull();
    // Mixed-version broker shape: sandbox ready but build_profile omitted (legacy package_profile true)
    // must NOT advertise build network to the main model.
    expect(
      formatRuntimeCapabilitiesLine(
        makeSandboxStatus({
          build_profile: null,
          package_profile: {
            enabled: true,
            registry_configured: true,
            cache_dir: '/var/lib/ailora/cache/packages',
          },
        }),
      ),
    ).toContain('build_network=disabled (disabled_by_deployment');
  });

  it('freezes worker.build_profile.v1 per run, honors historical worker.package_profile.v1 rows, scopes custom-skill egress, and serializes build slots via FIFO queue (ADR-0088)', async () => {
    const h = createHarness();
    const runDisabled = spawnWorkerRun(h.store, 'build:frozen:disabled');
    let liveBuildEnabled = false;
    const liveCapGetter = async (): Promise<BuildProfileCapability> =>
      deriveBuildProfileCapability(
        makeSandboxStatus({
          build_profile: {
            enabled: liveBuildEnabled,
            mode: liveBuildEnabled ? 'public' : 'disabled',
            cache_dir: '/var/lib/ailora/cache/packages',
          },
        }),
      );

    const frozenDisabled = await resolveFrozenRunBuildProfileAsync(
      h.db,
      runDisabled.id,
      liveCapGetter,
    );
    expect(frozenDisabled).toMatchObject({
      available: false,
      enabled: false,
      cache_configured: true,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
    });
    // Flipping live broker status later MUST NOT mutate the frozen run capability snapshot.
    liveBuildEnabled = true;
    const frozenAgain = resolveFrozenRunBuildProfile(h.db, runDisabled.id, () =>
      deriveBuildProfileCapability(makeSandboxStatus()),
    );
    expect(frozenAgain).toEqual(frozenDisabled);
    const storedRow = h.db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runDisabled.id, RUN_BUILD_PROFILE_CONTEXT_KEY) as { value_json: string } | undefined;
    expect(storedRow).toBeTruthy();

    // Historical ADR-0086 run_context row (`worker.package_profile.v1`) stays on its cache
    // decision but fails closed offline for the new generic build network on resume.
    const legacyRun = spawnWorkerRun(h.store, 'build:legacy:pkg-profile');
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, '2026-12-25T00:00:00.000Z')`,
      )
      .run(
        legacyRun.id,
        RUN_PACKAGE_PROFILE_CONTEXT_KEY,
        JSON.stringify({
          available: true,
          enabled: true,
          registry_configured: true,
          cache_configured: true,
          unavailable_code: undefined,
        }),
      );
    const legacyResolved = resolveFrozenRunBuildProfile(h.db, legacyRun.id, () =>
      deriveBuildProfileCapability(makeSandboxStatus()),
    );
    expect(legacyResolved.available).toBe(false);
    expect(legacyResolved.enabled).toBe(false);
    expect(legacyResolved.cache_configured).toBe(true);
    expect(legacyResolved.unavailable_code).toBe('ERR_SANDBOX_BUILD_NETWORK_DISABLED');

    const rig = createFakeSandboxClient(h);
    const disabledToolset = createBuiltinWorkerTools(
      makeWorkerSpec(runDisabled.id, 'Disabled build net', 'Run offline command'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        sandboxAvailable: true,
        buildProfileAvailable: false,
        buildProfileUnavailableCode: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(disabledToolset.tools['package_install']).toBeUndefined();
    const execDisabledShell = disabledToolset.tools['shell']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    await execDisabledShell(
      { command: 'python3 --version', timeout_sec: 15 },
      { toolCallId: 'tc_off', messages: [] },
    );
    expect(rig.execRequests.at(-1)?.network_profile).toBe('none');

    // Enabled build sandbox auto-allows shell / run_build across any language with zero approval cards
    // and enforces custom-skill egress_domains confinement when a custom skill is active.
    const runEnabled = spawnWorkerRun(h.store, 'build:frozen:enabled');
    const enabledToolset = createBuiltinWorkerTools(
      makeWorkerSpec(runEnabled.id, 'Enabled build net', 'Install and build'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        sandboxAvailable: true,
        buildProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        onApprovalRequired: () => {
          throw new Error('Own-workspace build sandbox must never emit an approval card');
        },
      },
    );
    const execShell = enabledToolset.tools['shell']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const installResult = await execShell(
      { command: 'npm view three version && pip install --user jinja2', timeout_sec: 60 },
      { toolCallId: 'tc_build_ok', messages: [] },
    );
    expect(installResult['ok']).toBe(true);
    expect(rig.execRequests.at(-1)!.network_profile).toBe('build');
    expect(rig.verifyExecToken(rig.execRequests.at(-1)!)).toBe(true);

    // Custom skill with empty egress_domains confines shell to network_profile='none';
    // custom skill with explicit egress_domains confines shell to network_profile='egress'.
    enabledToolset.state.activeSkillScope = {
      slug: 'offline-custom-skill',
      name: 'Offline Skill',
      allowed_tools: ['shell', 'finish'],
      egress_domains: [],
      verified: true,
      custom: true,
    };
    await execShell(
      { command: 'echo offline', timeout_sec: 15 },
      { toolCallId: 'tc_cs0', messages: [] },
    );
    expect(rig.execRequests.at(-1)!.network_profile).toBe('none');

    enabledToolset.state.activeSkillScope = {
      slug: 'scoped-custom-skill',
      name: 'Scoped Skill',
      allowed_tools: ['shell', 'finish'],
      egress_domains: ['npmjs.org'],
      verified: true,
      custom: true,
    };
    await execShell(
      { command: 'curl -sI https://registry.npmjs.org', timeout_sec: 15 },
      { toolCallId: 'tc_cs1', messages: [] },
    );
    expect(rig.execRequests.at(-1)!.network_profile).toBe('build');
    expect(rig.execRequests.at(-1)!.egress_allowlist).toEqual(['npmjs.org', '*.npmjs.org']);
    expect(rig.verifyExecToken(rig.execRequests.at(-1)!)).toBe(true);

    const approvalRows = h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as {
      cnt: number;
    };
    expect(approvalRows.cnt).toBe(0);
    expect(
      buildApprovalAutonomyOffers(h.db, {
        connector: 'sandbox',
        destination: `tasks/${runEnabled.id}`,
        use_case: 'worker_package_install',
        risk_tier: 'low',
        run_id: runEnabled.id,
      }),
    ).toEqual([]);
  });

  it('preserves backup/restore compatibility for historical package_set rows without activating them', async () => {
    const src = createHarness();
    const dst = createHarness();
    const nowIso = '2026-12-25T00:00:00.000Z';
    const identity = `package:pnpm:three-demo@${'c'.repeat(16)}`;
    const srcGrants = new AutonomyGrantStore(src.db);
    srcGrants.createGrant({
      spec: {
        kind: 'read_source',
        scope: { connector: 'http', destinations: ['docs.example.com'] },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_read_keep',
      actorDeviceId: null,
      nowMs: Date.parse(nowIso),
    });
    src.db
      .prepare(
        `INSERT INTO autonomy_grants (
           id, kind, scope_json, constraints_json, source_kind, source_ref,
           created_by_device_id, created_at, expires_at, max_actions, used_count
         ) VALUES ('ag_hist_pkg_bak', 'package_set', ?, '{}', 'approval_remember', 'apr_hist', NULL, ?, NULL, NULL, 0)`,
      )
      .run(JSON.stringify({ project_key: '', package_identity: identity }), nowIso);

    const zip = exportBackupZip(src.db, src.dir, ['settings']);
    const restored = await planAndRestoreBackup(
      dst.db,
      dst.dir,
      { format: 'zip', zipBuffer: zip.buffer },
      false,
    );
    expect(restored.ok).toBe(true);

    const active = listActiveAuthorizations(dst.db, { nowMs: Date.parse(nowIso) + 1000 });
    expect(active.some((item) => item.kind === 'read_source')).toBe(true);
    expect(active.some((item) => item.kind === 'package_set')).toBe(false);

    const engine = new PermissionEngine({ approvalGate: dst.approvalGate });
    const evalRes = engine.evaluate({
      connector: 'sandbox',
      destination: identity,
      use_case: 'worker_package_install',
      risk_tier: 'low',
      run_id: 'run_restored',
      nowMs: Date.parse(nowIso) + 2000,
      detail: { package_identity: identity, package_resolved: true },
    });
    expect(evalRes.outcome).toBe('ask_user');
    expect(evalRes.grant_id).toBeUndefined();
  });

  it('keeps one coherent app-delivery contract across protocol, main, handbook, worker, skill, and verifier, and verifies build-inlined offline HTML', async () => {
    expect(APP_DELIVERY_CONTRACT.version).toBe('2026-12-25.v2');
    expect(APP_DELIVERY_CONTRACT.max_single_html_bytes).toBe(1024 * 1024);
    expect(APP_DELIVERY_CONTRACT.forbids_external_cdn).toBe(true);
    expect(TOOL_REGISTRY['package_install']).toBeUndefined();
    expect(TOOL_REGISTRY['web_fetch']?.description).toContain('50,000');
    expect(TOOL_REGISTRY['web_fetch']?.description).toContain(
      'not a workspace file or package downloader',
    );

    const mainContract = formatAppDeliveryContractForMain();
    const workerContract = formatAppDeliveryContractForWorker({
      sandboxAvailable: true,
      buildNetworkAvailable: true,
    });
    const workerDisabledContract = formatAppDeliveryContractForWorker({
      sandboxAvailable: true,
      buildNetworkAvailable: false,
    });
    const verifierContract = formatAppDeliveryContractForVerifier();
    expect(mainContract).toContain('1 MiB');
    expect(workerContract).toContain('bundle_dir');
    expect(verifierContract).toContain('single-file HTML');

    const h = createHarness();
    const interactionTools = createInteractionAgentTools({
      db: h.db,
      runStore: h.store,
      threadId: 'thread_main',
      traceId: 'tr_contract',
      dataDir: h.dir,
      flushEvents: () => undefined,
    });
    expect(interactionTools['delegate_worker']?.description).toBe(
      TOOL_REGISTRY['delegate_worker']?.description,
    );
    expect(interactionTools['delegate_worker']?.description).toContain(mainContract);

    expect(AILORA_HANDBOOK_VERSION).toBe('1.20.0');
    expect(AILORA_SELF_HANDBOOK).toContain(mainContract);
    expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain(mainContract);
    const docsHandbook = readFileSync(resolve(ROOT, 'docs/18-ailora-self-handbook.md'), 'utf8');
    expect(docsHandbook).toContain('1.20.0');
    expect(docsHandbook).toContain('generic isolated build sandbox');
    expect(docsHandbook).toContain('APP_DELIVERY_CONTRACT');

    const workerEnabledPrefix = buildBuiltinWorkerSystemPrefix(true, true);
    const workerDisabledPrefix = buildBuiltinWorkerSystemPrefix(true, false);
    expect(workerEnabledPrefix).toContain(workerContract);
    expect(workerEnabledPrefix).not.toContain('package_install');
    expect(workerEnabledPrefix).toContain('never CDN fallback');
    expect(workerEnabledPrefix).not.toContain('write pure JavaScript');
    expect(workerDisabledPrefix).toContain(workerDisabledContract);
    expect(workerDisabledPrefix).toContain('DISABLED in this deployment');
    expect(workerDisabledPrefix).not.toContain('write pure JavaScript');

    const verifierPrompt = buildEvaluatorSystemPrompt();
    expect(verifierPrompt).toContain(verifierContract);
    expect(verifierPrompt).toContain('webgl_available');

    const skillDoc = readFileSync(resolve(ROOT, 'docs/skills/interactive-app/SKILL.md'), 'utf8');
    expect(skillDoc).toContain('single-file HTML');
    expect(skillDoc).toContain('bundle_dir');
    expect(skillDoc).toContain('never fall back to CDN');

    // Build-time inlined Three.js-style offline single-file HTML passes static verification.
    const inlinedHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Solar 3D</title></head><body>
      <canvas id="scene"></canvas><button type="button" id="toggle">Pause</button>
      <script>
        /* build-time inlined minimal Three.js runtime bundle */
        const THREE = { REVISION: '170', Scene: function () { this.children = []; } };
        const scene = new THREE.Scene();
        document.getElementById('toggle').addEventListener('click', () => {
          document.body.dataset.paused = '1';
        });
      </script></body></html>`;
    const okCheck = await verifyInteractiveAppHtml(inlinedHtml, { runId: 'run_inline_ok' });
    expect(okCheck.ok).toBe(true);

    // External CDN <script src> remains strictly rejected.
    const cdnHtml = `<!doctype html><html><head><script src="https://unpkg.com/three@0.170.0/build/three.min.js"></script></head><body><button type="button">Go</button></body></html>`;
    const cdnCheck = await verifyInteractiveAppHtml(cdnHtml, { runId: 'run_cdn_blocked' });
    expect(cdnCheck.ok).toBe(false);
    expect(cdnCheck.errors.join(' ')).toMatch(/external|csp|cdn|script/i);
  });

  it('does not count non-mutating shell probes as progress, allows workspace-mutating shell progress, and stops early on capability_blocked', async () => {
    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // 1. Repeated exit-0 non-mutating shell commands do NOT reset stagnation -> ERR_WORKER_STAGNANT
    const probeRig = createFakeSandboxClient(h, {
      onExec: () => ({ exit_code: 0, stdout: 'dns lookup failed (probe)' }),
    });
    const probeRun = spawnWorkerRun(h.store, 'loop:probe:stagnant');
    let probeCall = 0;
    const probeGateway = createMockGateway(h, async () => {
      probeCall += 1;
      return toolResponse('shell', { command: `echo probe_${probeCall}`, timeout_sec: 10 });
    });
    const probeRes = await adapter.execute(
      makeWorkerSpec(probeRun.id, 'Probe loop test', 'Build 3D app'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: probeGateway,
        approvalGate: h.approvalGate,
        sandboxClient: probeRig.client,
        sandboxAvailable: true,
        packageProfileAvailable: false,
        packageProfileUnavailableCode: 'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(probeRes.status).toBe('failed');
    expect(probeRes.errorCode).toBe('ERR_WORKER_STAGNANT');
    expect(probeCall).toBeLessThanOrEqual(36);
    expect(probeRes.summary).toContain('未产生实际改动的探测');

    // 2. Workspace-mutating shell build steps DO advance workspace fingerprint and finish cleanly
    const mutateRun = spawnWorkerRun(h.store, 'loop:mutate:progress');
    const mutateWs = join(h.dir, `tasks/${mutateRun.id}`);
    mkdirSync(mutateWs, { recursive: true });
    let mutateStep = 0;
    const mutateRig = createFakeSandboxClient(h, {
      onExec: () => {
        mutateStep += 1;
        writeFileSync(
          join(mutateWs, `build-step-${mutateStep}.txt`),
          `generated artifact step ${mutateStep}\n`,
          'utf8',
        );
        return { exit_code: 0, stdout: `built step ${mutateStep}` };
      },
    });
    let mutateCall = 0;
    const mutateGateway = createMockGateway(h, async () => {
      mutateCall += 1;
      if (mutateCall <= 4) {
        return toolResponse('shell', {
          command: `node build-step-${mutateCall}.js`,
          timeout_sec: 10,
        });
      }
      return toolResponse('finish', { summary: 'Built artifacts across 4 shell build steps' });
    });
    const mutateRes = await adapter.execute(
      makeWorkerSpec(mutateRun.id, 'Mutating build test', 'Run multi-step build'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: mutateGateway,
        approvalGate: h.approvalGate,
        sandboxClient: mutateRig.client,
        sandboxAvailable: true,
        packageProfileAvailable: false,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(mutateRes.status).toBe('completed');
    expect(mutateCall).toBe(5);

    // 3. Repeated capability_blocked tool responses stop early with ERR_WORKER_CAPABILITY_BLOCKED
    const blockedRun = spawnWorkerRun(h.store, 'loop:capability:blocked');
    const blockedWs = join(h.dir, `tasks/${blockedRun.id}`);
    mkdirSync(blockedWs, { recursive: true });
    writeFileSync(
      join(blockedWs, 'package.json'),
      JSON.stringify({
        name: 'blocked-app',
        packageManager: 'pnpm@9.0.0',
        dependencies: { three: '0.170.0' },
      }),
      'utf8',
    );
    const failingBrokerClient = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      approvalGate: h.approvalGate,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
              message: 'Build network disabled',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    let blockedCall = 0;
    const blockedGateway = createMockGateway(h, async () => {
      blockedCall += 1;
      return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
    });
    const blockedRes = await adapter.execute(
      makeWorkerSpec(blockedRun.id, 'Capability blocked test', 'Install three'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: blockedGateway,
        approvalGate: h.approvalGate,
        sandboxClient: failingBrokerClient,
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(blockedRes.status).toBe('failed');
    expect(blockedRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(blockedCall).toBeLessThanOrEqual(24);
  });

  it('separates verifier phase budget from worker timeout, overwrites summary_md + posts one user failure reply, and never reopens terminal runs', async () => {
    const h = createHarness();
    const startMs = Date.parse('2026-12-25T00:00:00.000Z');
    const run = spawnWorkerRun(h.store, 'lifecycle:verifier:budget', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    h.store.transitionRun(run.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    h.db
      .prepare('UPDATE runs SET summary_md = ? WHERE id = ?')
      .run('旧的进行中摘要：准备安装依赖', run.id);
    applyWorkerPlanUpdate(h.db, {
      runId: run.id,
      input: { steps: [{ title: '构建三维应用' }, { title: '独立验收' }] },
      nowIso: '2026-12-25T00:00:02.000Z',
    });

    // While inside an active verifier phase budget, worker timeout_ms (60s) must NOT preempt the run.
    setRunAcceptancePhase(h.db, run.id, {
      phase: 'verifier',
      started_at: '2026-12-25T00:00:55.000Z',
      budget_ms: 120_000,
      verifier_run_id: 'run_ver_child',
    });
    const duringVerifier = inspectActiveRunsReadOnly(h.db, startMs + 90_000);
    expect(duringVerifier.some((f) => f.runId === run.id && f.reason === 'timeout_exceeded')).toBe(
      false,
    );

    // Once the verifier phase budget expires (55s + 120s = 175s < 200s), watchdog flags timeout_exceeded.
    const afterVerifierBudget = inspectActiveRunsReadOnly(h.db, startMs + 200_000);
    const timeoutFinding = afterVerifierBudget.find(
      (f) => f.runId === run.id && f.reason === 'timeout_exceeded',
    );
    expect(timeoutFinding).toBeDefined();

    // Wire RunWorker.notifyWatchdogFailure via enforceWatchdogFindings callback.
    const progressEvents: Array<{ readonly state: string; readonly reason: string }> = [];
    const gateway = createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' }));
    const worker = new RunWorker(h.db, h.store, gateway, undefined, {
      dataDir: h.dir,
      approvalGate: h.approvalGate,
      onProgress: (ev) => progressEvents.push({ state: ev.state, reason: ev.reason }),
    });
    const failIso = '2026-12-25T00:03:20.000Z';
    const transitioned = enforceWatchdogFindings(h.store, [timeoutFinding!], failIso, {
      onRunTransitioned: (event) => {
        worker.notifyWatchdogFailure({
          run: event.run,
          failureSummary: event.failureSummary,
          nowIso: event.nowIso,
        });
      },
    });
    expect(transitioned).toBe(1);

    // 1. Run is failed, stale summary_md is overwritten, phase key cleared, zero running plan steps.
    const failedRun = h.store.requireRun(run.id);
    expect(failedRun.status).toBe('failed');
    expect(failedRun.summary_md).toContain('运行时间超出上限');
    expect(failedRun.summary_md).not.toContain('旧的进行中摘要');
    const phaseRow = h.db
      .prepare('SELECT 1 FROM run_context WHERE run_id = ? AND key = ?')
      .get(run.id, ACCEPTANCE_PHASE_CONTEXT_KEY);
    expect(phaseRow).toBeUndefined();
    const stepsAfterFail = listRunPlanSteps(h.db, run.id);
    expect(stepsAfterFail.some((s) => s.status === 'running')).toBe(false);

    // 2. Exactly ONE user-visible failure reply posted to thread_main (idempotent if called again).
    worker.notifyWatchdogFailure({
      run: failedRun,
      failureSummary: failedRun.summary_md!,
      nowIso: failIso,
    });
    const replies = h.db
      .prepare("SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora'")
      .all(run.id) as Array<{ content_json: string }>;
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content_json).toContain('运行时间超出上限');
    expect(progressEvents.some((ev) => ev.state === 'needs_attention')).toBe(true);

    // 3. Neither reopenLastPlanStepForAcceptance nor runReservedDefectRepair may reopen a failed run.
    const firstStepId = stepsAfterFail[0]!.id;
    h.db.prepare("UPDATE run_plan_steps SET status = 'done' WHERE id = ?").run(firstStepId);
    reopenLastPlanStepForAcceptance(h.db, run.id, failIso);
    expect(listRunPlanSteps(h.db, run.id).some((s) => s.status === 'running')).toBe(false);

    const taskState = getOrCreateTaskState(h.db, run.id);
    let repairDispatched = false;
    const repairOutcome = await runReservedDefectRepair({
      db: h.db,
      store: h.store,
      run: failedRun,
      rootRunId: run.id,
      handoffId: 'hnd_test',
      adapterKind: 'builtin',
      taskState,
      failureClass: 'deliverable_defect',
      fingerprints: ['fp_1'],
      executeAttempt: async () => {
        repairDispatched = true;
        throw new Error('must not execute repair on failed run');
      },
      persistAcceptanceDecision: () => undefined,
    });
    expect(repairOutcome.reserved).toBe(false);
    expect(repairOutcome.reason).toBe('run_not_running');
    expect(repairDispatched).toBe(false);
    expect(listRunPlanSteps(h.db, run.id).some((s) => s.status === 'running')).toBe(false);
    clearRunAcceptancePhase(h.db, run.id);
  });

  it('keeps offline sandbox ready when egress proxy is degraded and surfaces build_network=disabled via SandboxStatusProbe.refresh()', async () => {
    const h = createHarness();
    const rig = createFakeSandboxClient(h, {
      healthResponse: {
        status: 'degraded',
        active_jobs: 0,
        max_concurrent_jobs: 2,
        browser_active: false,
        docker_ready: true,
        sandbox_image_present: true,
        degraded_reasons: ['egress_proxy_unavailable'],
        package_profile: {
          enabled: false,
          registry_configured: false,
          cache_dir: '/var/lib/ailora/cache/packages',
        },
        build_profile: {
          enabled: true,
          mode: 'public',
          cache_dir: '/var/lib/ailora/cache/packages',
        },
        browser_profile: {
          enabled: true,
          active: false,
          refs: 0,
          max_sessions: 1,
          idle_reap_ms: 300_000,
        },
        egress_profile: {
          enabled: true,
          network_name: 'ailora-egress-net',
          proxy_container: 'ailora-egress-proxy',
          proxy_running: false,
          active_tokens: 0,
        },
      },
    });
    const probe = new SandboxStatusProbe(rig.client, { intervalMs: 0 });
    const status = await probe.refresh();
    expect(status.sandbox_ready).toBe(true);
    expect(status.degraded_reasons).toEqual(['egress_proxy_unavailable']);
    expect(deriveBuildProfileCapability(status)).toMatchObject({
      available: false,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    });
    const snapshot = buildLiveWorkspaceSnapshot(h.db, status);
    expect(snapshot).toContain('sandbox=ready, build_network=degraded (egress_proxy_unavailable');
    probe.stop();
  });

  it('rejects symlinked workspace_path and symlinked manifests in run_tests and run_build without leaking outside package metadata', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'pkg:symlink:escape');
    const ws = join(h.dir, `tasks/${run.id}`);
    mkdirSync(ws, { recursive: true });
    const outsideDir = join(h.dir, 'outside-secret-pkg');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, 'package.json'),
      JSON.stringify({
        name: 'secret-host-pkg',
        packageManager: 'pnpm@9.0.0',
        scripts: { test: 'echo ok', build: 'echo ok' },
      }),
      'utf8',
    );
    const linkedSub = join(ws, 'linked-sub');
    symlinkSync(outsideDir, linkedSub, process.platform === 'win32' ? 'junction' : 'dir');

    const rig = createFakeSandboxClient(h);
    const toolset = createBuiltinWorkerTools(
      makeWorkerSpec(run.id, 'Symlink escape', 'Run build and tests'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        sandboxAvailable: true,
        buildProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );

    for (const sibling of ['run_tests', 'run_build'] as const) {
      const execSibling = toolset.tools[sibling]!.execute as unknown as (
        args: Record<string, unknown>,
        opts: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
      const siblingRes = await execSibling(
        { workspace_path: 'linked-sub', command: 'echo ok', timeout_sec: 30 },
        { toolCallId: `tc_sym_${sibling}`, messages: [] },
      );
      expect(siblingRes['ok']).toBe(false);
      expect(siblingRes['code']).toBe('ERR_POLICY_DENIED');
      expect(JSON.stringify(siblingRes)).not.toContain('secret-host-pkg');
    }
    expect(rig.execRequests).toHaveLength(0);

    // Explicit "." workspace_path normalizes cleanly to the task workspace root with explicit command.
    const dotRun = spawnWorkerRun(h.store, 'pkg:dot:root');
    const dotWs = join(h.dir, `tasks/${dotRun.id}`);
    mkdirSync(dotWs, { recursive: true });
    const dotToolset = createBuiltinWorkerTools(
      makeWorkerSpec(dotRun.id, 'Dot root', 'Run build'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        sandboxAvailable: true,
        buildProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    const execDotBuild = dotToolset.tools['run_build']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const dotRes = await execDotBuild(
      { workspace_path: '.', command: 'python3 -c "print(1)"', timeout_sec: 30 },
      { toolCallId: 'tc_dot', messages: [] },
    );
    expect(dotRes['ok']).toBe(true);
    expect(rig.execRequests).toHaveLength(1);
    rig.execRequests.length = 0;

    // Direct symlinked package.json inside the task workspace must also fail closed in detectWorkspaceToolchain.
    let fileSymlinkCreated = false;
    try {
      symlinkSync(join(outsideDir, 'package.json'), join(ws, 'package.json'), 'file');
      fileSymlinkCreated = true;
    } catch {
      fileSymlinkCreated = false;
    }
    if (fileSymlinkCreated) {
      expect(detectWorkspaceToolchain(ws)).toMatchObject({
        package_manager: null,
        package_manager_declared: false,
      });
      const execBuildNoCmd = toolset.tools['run_build']!.execute as unknown as (
        args: Record<string, unknown>,
        opts: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
      const fileEscapeRes = await execBuildNoCmd(
        { timeout_sec: 30 },
        { toolCallId: 'tc_sym_file', messages: [] },
      );
      expect(fileEscapeRes['ok']).toBe(false);
      expect(JSON.stringify(fileEscapeRes)).not.toContain('secret-host-pkg');
      expect(rig.execRequests).toHaveLength(0);
    }
  });

  it('tracks broker capability_blocked build-network returns with non-retryable feedback, serializes concurrent build slots in FIFO order, and fails closed on malformed acceptance phase timestamps', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'build:capability:blocked');
    const blockedClient = createBlockedBuildSandboxClient(h);
    const blockedToolset = createBuiltinWorkerTools(
      makeWorkerSpec(run.id, 'Build blocked', 'Install packages'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: blockedClient,
        sandboxAvailable: true,
        buildProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    const execBlockedShell = blockedToolset.tools['shell']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const res = await execBlockedShell(
      { command: 'npm install three', timeout_sec: 30 },
      { toolCallId: 'tc_nc', messages: [] },
    );
    expect(res['capability_blocked']).toBe(true);
    expect(String(res['agent_feedback'])).toContain('Sandbox build network is disabled');
    expect(blockedToolset.state.capabilityBlockedEvents).toHaveLength(1);

    // FIFO build-slot serialization: two concurrent sandbox_profile='build' execJob calls
    // serialize with max in-flight concurrency = 1, sign fresh post-queue HMAC tokens even if
    // clock advances past TTL while waiting, and abort cleanly while queued without dispatching.
    let nowMs = 1_700_000_000_000;
    let inFlightBuilds = 0;
    let maxInFlightBuilds = 0;
    let releaseFirstBuild!: () => void;
    const firstBuildGate = new Promise<void>((r) => {
      releaseFirstBuild = r;
    });
    const dispatchedJobIds: string[] = [];
    const fifoClient = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      approvalGate: h.approvalGate,
      now: () => nowMs,
      fetchFn: async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as BrokerExecRequest;
        dispatchedJobIds.push(req.job_id);
        // Verify HMAC signature AND that token has NOT expired at actual dispatch time!
        const { approval_token, ...rest } = req;
        const expected = createHmac('sha256', BROKER_SECRET)
          .update(buildBrokerExecApprovalPayload(rest), 'utf8')
          .digest('hex');
        expect(approval_token).toBe(expected);
        expect(req.approval_expires_at_ms).toBeGreaterThan(nowMs);
        inFlightBuilds += 1;
        maxInFlightBuilds = Math.max(maxInFlightBuilds, inFlightBuilds);
        try {
          if (req.job_id === 'job_fifo_1') await firstBuildGate;
          return new Response(
            JSON.stringify({
              job_id: req.job_id,
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              duration_ms: 10,
              stdout: req.job_id,
              stderr: '',
              truncated: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        } finally {
          inFlightBuilds -= 1;
        }
      },
    });
    const abortQueued = new AbortController();
    const p1 = fifoClient.execJob(
      {
        job_id: 'job_fifo_1',
        run_id: run.id,
        image: 'ghcr.io/ebonyhtx/ailora-sandbox:latest',
        command: ['/bin/sh', '-lc', 'echo 1'],
        env_safe: {},
        timeout_ms: 30_000,
        sandbox_profile: 'build',
        workspace_subdir: `tasks/${run.id}`,
      },
      { use_case: 'worker_build_run' },
    );
    const pAborted = fifoClient.execJob(
      {
        job_id: 'job_fifo_aborted',
        run_id: run.id,
        image: 'ghcr.io/ebonyhtx/ailora-sandbox:latest',
        command: ['/bin/sh', '-lc', 'echo aborted'],
        env_safe: {},
        timeout_ms: 30_000,
        sandbox_profile: 'build',
        workspace_subdir: `tasks/${run.id}`,
      },
      { use_case: 'worker_build_run' },
      abortQueued.signal,
    );
    const p2 = fifoClient.execJob(
      {
        job_id: 'job_fifo_2',
        run_id: run.id,
        image: 'ghcr.io/ebonyhtx/ailora-sandbox:latest',
        command: ['/bin/sh', '-lc', 'echo 2'],
        env_safe: {},
        timeout_ms: 30_000,
        sandbox_profile: 'build',
        workspace_subdir: `tasks/${run.id}`,
      },
      { use_case: 'worker_build_run' },
    );
    abortQueued.abort();
    await expect(pAborted).rejects.toThrow();
    // Advance simulated clock by 120s (> 60s token TTL) while job_fifo_2 is still queued!
    nowMs += 120_000;
    releaseFirstBuild();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.stdout).toBe('job_fifo_1');
    expect(r2.stdout).toBe('job_fifo_2');
    expect(maxInFlightBuilds).toBe(1);
    expect(dispatchedJobIds).toEqual(['job_fifo_1', 'job_fifo_2']);

    // Malformed acceptance.phase_state.v1 `started_at` must fail closed to standard worker timeout.
    const badPhaseRun = spawnWorkerRun(h.store, 'lifecycle:bad:phase:ts', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    h.store.transitionRun(badPhaseRun.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, '2026-12-25T00:00:10.000Z')`,
      )
      .run(
        badPhaseRun.id,
        ACCEPTANCE_PHASE_CONTEXT_KEY,
        JSON.stringify({ phase: 'verifier', started_at: 'not-a-timestamp', budget_ms: 120_000 }),
      );
    const findings = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-25T00:02:00.000Z'));
    expect(
      findings.some((f) => f.runId === badPhaseRun.id && f.reason === 'timeout_exceeded'),
    ).toBe(true);
  });

  it('preserves watchdog failure summary_md and needs_attention progress when an in-flight RunWorker unwinds after watchdog abort', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'lifecycle:live:watchdog:abort', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    const progressEvents: Array<{ readonly state: string; readonly reason: string }> = [];
    let releaseWorker!: () => void;
    let workerStarted!: () => void;
    const workerStartedPromise = new Promise<void>((resolveStarted) => {
      workerStarted = resolveStarted;
    });
    const workerGate = new Promise<void>((resolveGate) => {
      releaseWorker = resolveGate;
    });
    const gateway = createMockGateway(h, async () => {
      workerStarted();
      await workerGate;
      return toolResponse('finish', { summary: '过期的乐观完成摘要' });
    });
    const worker = new RunWorker(h.db, h.store, gateway, undefined, {
      dataDir: h.dir,
      approvalGate: h.approvalGate,
      onProgress: (ev) => {
        if (ev.runId === run.id) {
          progressEvents.push({ state: ev.state, reason: ev.reason });
        }
      },
    });

    const drainPromise = worker.drainQueuedRuns(1);
    await workerStartedPromise;

    // Watchdog fires while worker is in-flight: transitions run to failed, overwrites summary_md,
    // aborts pool slot via notifyWatchdogFailure, posts failure reply, emits needs_attention.
    const failIso = '2026-12-25T00:02:00.000Z';
    const findings = inspectActiveRunsReadOnly(h.db, Date.parse(failIso));
    const timeoutFinding = findings.find(
      (f) => f.runId === run.id && f.reason === 'timeout_exceeded',
    );
    expect(timeoutFinding).toBeDefined();
    enforceWatchdogFindings(h.store, [timeoutFinding!], failIso, {
      onRunTransitioned: (event) => {
        worker.notifyWatchdogFailure({
          run: event.run,
          failureSummary: event.failureSummary,
          nowIso: event.nowIso,
        });
      },
    });

    // Now let the aborted worker finish unwinding.
    releaseWorker();
    await drainPromise;

    const finalRun = h.store.requireRun(run.id);
    expect(finalRun.status).toBe('failed');
    expect(finalRun.summary_md).toContain('运行时间超出上限');
    expect(finalRun.summary_md).not.toContain('过期的乐观完成摘要');
    // Final progress state MUST remain needs_attention (never clobbered back to idle).
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents[progressEvents.length - 1]?.state).toBe('needs_attention');
    // Exactly ONE user-visible failure reply in the thread.
    const replies = h.db
      .prepare("SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora'")
      .all(run.id) as Array<{ content_json: string }>;
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content_json).toContain('运行时间超出上限');
  });

  it('maps ERR_WORKER_CAPABILITY_BLOCKED to env_unavailable with zero infra retries and handles pre-broker capability_blocked rounds without false emptyRounds', async () => {
    expect(
      classifyWorkerFailure({
        status: 'failed',
        summary: 'Package network disabled',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
        errorMessage: 'Package network disabled',
      }),
    ).toBe('env_unavailable');

    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // 1. Pre-broker capability_blocked (sandboxClient=undefined) across 2 rounds stops with
    // ERR_WORKER_CAPABILITY_BLOCKED and injects zero bogus <tool_required> reminders.
    const preBrokerRun = spawnWorkerRun(h.store, 'cap:prebroker:e2e');
    const seenPrompts: string[] = [];
    const preBrokerGateway = createMockGateway(h, async (opts) => {
      seenPrompts.push(JSON.stringify(opts ?? {}));
      return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
    });
    const preBrokerRes = await adapter.execute(
      makeWorkerSpec(preBrokerRun.id, 'Pre-broker e2e', 'Install three'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: preBrokerGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(preBrokerRes.status).toBe('failed');
    expect(preBrokerRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(seenPrompts.join('\n')).not.toContain('<tool_required');

    // 2. If the model obeys agent_feedback after a pre-broker capability block and explains
    // the blocker in prose on the next round (both normal and appMode), it must exit cleanly
    // with ERR_WORKER_CAPABILITY_BLOCKED preserving the honest prose (not ERR_WORKER_NO_TOOL_PROGRESS
    // or ERR_INTERACTIVE_APP_INVALID) and zero <tool_required> injection.
    for (const isAppMode of [false, true]) {
      const honestRun = spawnWorkerRun(
        h.store,
        `cap:prebroker:honest:${isAppMode ? 'app' : 'gen'}`,
      );
      let honestRound = 0;
      const honestPrompts: string[] = [];
      const honestGateway = createMockGateway(h, async (opts) => {
        honestPrompts.push(JSON.stringify(opts ?? {}));
        honestRound += 1;
        if (honestRound === 1)
          return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
        return textResponse(
          '当前部署未开启受控包安装网络，无法安装 Three.js；请先配置受控包源或改用无需第三方依赖的方案。',
        );
      });
      const honestSpec = {
        ...makeWorkerSpec(honestRun.id, 'Honest blocker', 'Build Three.js app'),
        ...(isAppMode ? { metadata: { task_kind: 'app', artifact_kind: 'app_bundle' } } : {}),
      };
      const honestRes = await adapter.execute(honestSpec, {
        db: h.db,
        dataDir: h.dir,
        gateway: honestGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(honestRes.status).toBe('failed');
      expect(honestRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
      expect(honestRes.summary).toContain('未开启受控包安装网络');
      expect(honestRound).toBe(2);
      expect(honestPrompts.join('\n')).not.toContain('<tool_required');
      expect(honestPrompts.join('\n')).not.toContain('<loop_breaker');
    }

    // 2b. Post-broker capability_blocked (broker 403) must NOT inject contradictory <loop_breaker>.
    const postBrokerRun = spawnWorkerRun(h.store, 'cap:postbroker:noloopbreaker');
    const postBrokerWs = join(h.dir, `tasks/${postBrokerRun.id}`);
    mkdirSync(postBrokerWs, { recursive: true });
    writeFileSync(
      join(postBrokerWs, 'package.json'),
      JSON.stringify({
        name: 'pb-app',
        packageManager: 'pnpm@9.0.0',
        dependencies: { three: '0.170.0' },
      }),
      'utf8',
    );
    const postBrokerClient = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      approvalGate: h.approvalGate,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
              message: 'Package network disabled',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const postBrokerPrompts: string[] = [];
    const postBrokerGateway = createMockGateway(h, async (opts) => {
      postBrokerPrompts.push(JSON.stringify(opts ?? {}));
      return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
    });
    const postBrokerRes = await adapter.execute(
      makeWorkerSpec(postBrokerRun.id, 'Post-broker block', 'Install three'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: postBrokerGateway,
        approvalGate: h.approvalGate,
        sandboxClient: postBrokerClient,
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(postBrokerRes.status).toBe('failed');
    expect(postBrokerRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(postBrokerPrompts.join('\n')).not.toContain('<loop_breaker');

    // 3. Acceptance pipeline on ERR_WORKER_CAPABILITY_BLOCKED triggers 0 infra retries and
    // reports env_unavailable with the concrete blocker detail.
    const pipeRun = spawnWorkerRun(h.store, 'cap:acceptance:env_unavailable');
    h.store.transitionRun(pipeRun.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    let retryAttempts = 0;
    const pipeGateway = createMockGateway(h, async () =>
      textResponse('当前部署未配置受控包源，无法自动安装依赖。'),
    );
    const pipeResult = await runAcceptancePipeline({
      db: h.db,
      store: h.store,
      gateway: pipeGateway,
      dataDir: h.dir,
      run: h.store.requireRun(pipeRun.id),
      agentRole: 'worker',
      adapter,
      watchObserver: new WatchObserver(h.db, { dataDir: h.dir }),
      taskMeta: {},
      workspaceSubdir: `tasks/${pipeRun.id}`,
      criteria: ['Use Three.js'],
      adapterKind: 'builtin',
      res: {
        status: 'failed',
        summary: '此部署未开启沙盒受控包安装网络',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
        errorMessage: '此部署未开启沙盒受控包安装网络',
      },
      abortSignal: new AbortController().signal,
      executeAttempt: async () => {
        retryAttempts += 1;
        throw new Error('Must never infra-retry ERR_WORKER_CAPABILITY_BLOCKED');
      },
      persistSummary: () => undefined,
      isRoutine: false,
      isReminder: false,
    });
    expect(retryAttempts).toBe(0);
    expect(pipeResult.acceptanceStatus).toBe('env_unavailable');
    expect(pipeResult.safeSummaryKey).toBe('env_unavailable');
    expect(pipeResult.handoff.unresolved.join(' ')).toContain('此部署未开启沙盒受控包安装网络');
  });

  it('does not overwrite watchdog summary_md or re-enter acceptance when watchdog aborts an in-flight workerRetryReservation attempt', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'lifecycle:retry:watchdog:abort', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    h.store.transitionRun(run.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    const controller = new AbortController();
    let persistCalls = 0;
    let attemptCalls = 0;
    const gateway = createMockGateway(h, async () => textResponse('should not present'));
    const result = await runAcceptancePipeline({
      db: h.db,
      store: h.store,
      gateway,
      dataDir: h.dir,
      run: h.store.requireRun(run.id),
      agentRole: 'worker',
      adapter: new BuiltinGeneralWorkerAdapter(),
      watchObserver: new WatchObserver(h.db, { dataDir: h.dir }),
      taskMeta: {},
      workspaceSubdir: `tasks/${run.id}`,
      criteria: ['Done'],
      adapterKind: 'builtin',
      res: {
        status: 'failed',
        summary: 'first attempt transient error',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_UNKNOWN',
        errorMessage: 'transient failure',
      },
      abortSignal: controller.signal,
      executeAttempt: async () => {
        attemptCalls += 1;
        // Watchdog terminates the run while the worker retry is in flight once its own
        // repair phase budget elapses (the original worker timeout must not preempt it).
        const timeoutCheckMs = Date.now() + 200_000;
        const findings = inspectActiveRunsReadOnly(h.db, timeoutCheckMs);
        const timeoutFinding = findings.find(
          (f) => f.runId === run.id && f.reason === 'timeout_exceeded',
        );
        expect(timeoutFinding?.detail).toContain('repair');
        enforceWatchdogFindings(h.store, [timeoutFinding!], new Date(timeoutCheckMs).toISOString());
        controller.abort();
        // Worker unwinds with a stale completed summary.
        return {
          status: 'completed',
          summary: 'stale retry summary that must not win',
          artifacts: [],
          acceptancePassed: true,
        };
      },
      persistSummary: (text: string) => {
        persistCalls += 1;
        h.db
          .prepare("UPDATE runs SET summary_md = ? WHERE id = ? AND status = 'running'")
          .run(text, run.id);
      },
      isRoutine: false,
      isReminder: false,
    });
    expect(attemptCalls).toBe(1);
    expect(persistCalls).toBe(0);
    expect(result.res.status).toBe('cancelled');
    const latest = h.store.requireRun(run.id);
    expect(latest.status).toBe('failed');
    expect(latest.summary_md).toContain('运行时间超出上限');
    expect(latest.summary_md).not.toContain('stale retry summary');
  });

  it('unwinds aborted, externally interrupted, and watchdog-failed root runs cleanly without TDZ ReferenceError or bogus crash replies', async () => {
    const h = createHarness();

    const runScenario = async (
      key: string,
      onStarted: (runId: string, worker: RunWorker) => void,
    ) => {
      const run = spawnWorkerRun(h.store, key);
      const events: Array<{ readonly state: string; readonly reason: string }> = [];
      let release!: () => void;
      let started!: () => void;
      const startedPromise = new Promise<void>((r) => {
        started = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const gateway = createMockGateway(h, async () => {
        started();
        await gate;
        return toolResponse('finish', { summary: 'stale summary' });
      });
      const worker = new RunWorker(h.db, h.store, gateway, undefined, {
        dataDir: h.dir,
        approvalGate: h.approvalGate,
        onProgress: (ev) => {
          if (ev.runId === run.id) events.push({ state: ev.state, reason: ev.reason });
        },
      });
      const drain = worker.drainQueuedRuns(1);
      await startedPromise;
      onStarted(run.id, worker);
      release();
      await drain;
      const replies = h.db
        .prepare("SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora'")
        .all(run.id) as Array<{ content_json: string }>;
      return { run: h.store.requireRun(run.id), events, replies };
    };

    // (a) User cancel aborts in-flight worker -> emits idle('run_aborted'), 0 crash replies.
    const cancelled = await runScenario('tdz:user:cancel', (runId, worker) => {
      h.store.transitionRun(runId, 'cancelled', { reason: 'user_cancelled' });
      worker.getPool().cancelRun(runId);
    });
    expect(cancelled.events.at(-1)).toEqual({ state: 'idle', reason: 'run_aborted' });
    expect(cancelled.replies).toHaveLength(0);

    // (b) External transition to interrupted WITHOUT abortSignal -> emits idle('run_no_longer_running'), 0 crash replies.
    const interrupted = await runScenario('tdz:ext:interrupted', (runId) => {
      h.store.transitionRun(runId, 'interrupted', { reason: 'external_shutdown' });
    });
    expect(interrupted.events.at(-1)).toEqual({ state: 'idle', reason: 'run_no_longer_running' });
    expect(interrupted.replies).toHaveLength(0);

    // (c) Watchdog-failed root run WITHOUT pre-posted reply -> emits needs_attention('run_failed'), 0 bogus "执行时遇到异常" crash replies.
    const failedNoReply = await runScenario('tdz:watchdog:no:reply', (runId) => {
      h.store.transitionRun(runId, 'failed', { reason: 'watchdog:timeout_exceeded' });
    });
    expect(failedNoReply.events.at(-1)).toEqual({ state: 'needs_attention', reason: 'run_failed' });
    expect(failedNoReply.replies).toHaveLength(0);
  });

  it('bails out with zero presentation LLM calls or DB writes when watchdog aborts during clean-room evaluation or defect repair', async () => {
    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // (a) Watchdog aborts during runCleanRoomEvaluator (independent_eval route)
    const evalRun = spawnWorkerRun(h.store, 'lifecycle:abort:during:evaluator');
    const evalWs = join(h.dir, `tasks/${evalRun.id}`);
    mkdirSync(evalWs, { recursive: true });
    writeFileSync(
      join(evalWs, 'index.html'),
      '<!doctype html><html><body><button type="button" id="b">Go</button><script>document.getElementById("b").addEventListener("click", () => {});</script></body></html>',
      'utf8',
    );
    h.store.transitionRun(evalRun.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    const evalController = new AbortController();
    let evalPresentationCalls = 0;
    const evalGateway = createMockGateway(h, async () => {
      // Simulate watchdog terminating subject run while evaluator model call is in flight.
      h.store.transitionRun(evalRun.id, 'failed', { reason: 'watchdog:timeout_exceeded' });
      evalController.abort();
      return textResponse('{"verdict":"unavailable","reasons":["aborted"]}');
    });
    const evalResult = await runAcceptancePipeline({
      db: h.db,
      store: h.store,
      gateway: evalGateway,
      dataDir: h.dir,
      run: h.store.requireRun(evalRun.id),
      agentRole: 'worker',
      adapter,
      watchObserver: new WatchObserver(h.db, { dataDir: h.dir }),
      taskMeta: { artifact_kind: 'html_preview' },
      workspaceSubdir: `tasks/${evalRun.id}`,
      criteria: ['Button renders and responds to click'],
      adapterKind: 'builtin',
      res: {
        status: 'completed',
        summary: 'Built app',
        artifacts: [
          {
            path: `tasks/${evalRun.id}/index.html`,
            title: 'App',
            artifactKind: 'html_preview',
            mimeType: 'text/html',
            bytes: 160,
          },
        ],
        acceptancePassed: true,
      },
      abortSignal: evalController.signal,
      executeAttempt: async () => {
        throw new Error('must not repair aborted run');
      },
      persistSummary: () => undefined,
      onPresentation: async () => {
        evalPresentationCalls += 1;
        return {
          deliverToChat: true,
          action: 'deliver',
          safeSummaryKey: 'delivered',
          presentationText: 'should never run',
          includeDeliverables: false,
        };
      },
      isRoutine: false,
      isReminder: false,
    });
    expect(evalResult.res.status).toBe('cancelled');
    expect(evalPresentationCalls).toBe(0);
    expect(
      (
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE run_id = ?')
          .get(evalRun.id) as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM subagent_handoffs WHERE run_id = ?')
          .get(evalRun.id) as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      h.db
        .prepare('SELECT 1 FROM run_context WHERE run_id = ? AND key = ?')
        .get(evalRun.id, ACCEPTANCE_PHASE_CONTEXT_KEY),
    ).toBeUndefined();

    // (b) Watchdog aborts during runReservedDefectRepair (triggered by broken HTML syntax carrier failure)
    const repairRun = spawnWorkerRun(h.store, 'lifecycle:abort:during:repair');
    const repairWs = join(h.dir, `tasks/${repairRun.id}`);
    mkdirSync(repairWs, { recursive: true });
    writeFileSync(
      join(repairWs, 'broken.html'),
      '<!doctype html><html><body><script>function ( {</script></body></html>',
      'utf8',
    );
    h.store.transitionRun(repairRun.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    const repairController = new AbortController();
    let repairPresentationCalls = 0;
    const repairResult = await runAcceptancePipeline({
      db: h.db,
      store: h.store,
      gateway: createMockGateway(h, async () => textResponse('should never present')),
      dataDir: h.dir,
      run: h.store.requireRun(repairRun.id),
      agentRole: 'worker',
      adapter,
      watchObserver: new WatchObserver(h.db, { dataDir: h.dir }),
      taskMeta: { artifact_kind: 'html_preview' },
      workspaceSubdir: `tasks/${repairRun.id}`,
      criteria: ['Valid JS syntax'],
      adapterKind: 'builtin',
      res: {
        status: 'completed',
        summary: 'Built broken app',
        artifacts: [
          {
            path: `tasks/${repairRun.id}/broken.html`,
            title: 'Broken App',
            artifactKind: 'html_preview',
            mimeType: 'text/html',
            bytes: 72,
          },
        ],
        acceptancePassed: true,
      },
      abortSignal: repairController.signal,
      executeAttempt: async () => {
        // Watchdog terminates the run while repair is executing.
        h.store.transitionRun(repairRun.id, 'failed', { reason: 'watchdog:timeout_exceeded' });
        repairController.abort();
        return {
          status: 'completed',
          summary: 'stale repaired summary',
          artifacts: [],
          acceptancePassed: true,
        };
      },
      persistSummary: () => undefined,
      onPresentation: async () => {
        repairPresentationCalls += 1;
        return {
          deliverToChat: true,
          action: 'deliver',
          safeSummaryKey: 'delivered',
          presentationText: 'should never run',
          includeDeliverables: false,
        };
      },
      isRoutine: false,
      isReminder: false,
    });
    expect(repairResult.res.status).toBe('cancelled');
    expect(repairPresentationCalls).toBe(0);
    // Only the pre-abort `repair` reservation decision exists; zero post-abort terminal decisions or handoffs.
    const repairDecisions = h.db
      .prepare('SELECT action FROM acceptance_decisions WHERE run_id = ?')
      .all(repairRun.id) as Array<{ action: string }>;
    expect(repairDecisions.map((r) => r.action)).toEqual(['repair']);
    expect(
      (
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM subagent_handoffs WHERE run_id = ?')
          .get(repairRun.id) as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      h.db
        .prepare('SELECT 1 FROM run_context WHERE run_id = ? AND key = ?')
        .get(repairRun.id, ACCEPTANCE_PHASE_CONTEXT_KEY),
    ).toBeUndefined();
  });

  it('stops same-round capability_blocked prose cleanly in round>=1, preserves mid-flight steers without dropping them, and omits loop_breaker on mixed read+package_install rounds', async () => {
    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // (a) round >= 1 (!appMode): Round 0 writes package.json; Round 1 calls package_install
    // (blocked) + outputs honest prose inside the SAME maxSteps=6 generateText call ->
    // MUST return status='failed', errorCode='ERR_WORKER_CAPABILITY_BLOCKED' (never 'completed').
    const sameRoundRun = spawnWorkerRun(h.store, 'cap:sameround:r1');
    let sameRoundStep = 0;
    const sameRoundGateway = createMockGateway(h, async () => {
      sameRoundStep += 1;
      if (sameRoundStep === 1) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'sr-app', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (sameRoundStep === 2) {
        return textResponse('已写入 package.json，下一步安装依赖。');
      }
      if (sameRoundStep === 3) {
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      }
      return textResponse('当前部署未开启受控包安装网络，无法安装 Three.js 依赖。');
    });
    const sameRoundRes = await adapter.execute(
      makeWorkerSpec(sameRoundRun.id, 'Same-round block', 'Write manifest then install three'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: sameRoundGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(sameRoundRes.status).toBe('failed');
    expect(sameRoundRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(sameRoundRes.summary).toContain('未开启受控包安装网络');

    // (b) Mid-flight steer queued before post-capability_blocked prose must NOT be dropped by
    // exit-guard checks and must arrive via <mid_flight_steer> on the next round.
    const steerRun = spawnWorkerRun(h.store, 'cap:steer:preserved');
    const pendingSteers: Array<{
      readonly id: string;
      readonly runId: string;
      readonly instruction: string;
      readonly receivedAt: string;
    }> = [];
    let steerCall = 0;
    const steerPrompts: string[] = [];
    const steerGateway = createMockGateway(h, async (opts) => {
      steerPrompts.push(JSON.stringify(opts ?? {}));
      steerCall += 1;
      if (steerCall === 1) {
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      }
      if (steerCall === 2) {
        // Queue a user steer while the model is finishing its blocker prose in Round 0.
        pendingSteers.push({
          id: 'steer_canvas_1',
          runId: steerRun.id,
          instruction: '改用原生 Canvas 2D，不用 Three.js',
          receivedAt: '2026-12-25T00:01:00.000Z',
        });
        return textResponse('未开启受控包源，无法安装 Three.js。');
      }
      return toolResponse('finish', { summary: '已按你的补充改用原生 Canvas 2D 完成。' });
    });
    const steerRes = await adapter.execute(
      makeWorkerSpec(steerRun.id, 'Steer pivot', 'Build 3D scene'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: steerGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => pendingSteers.splice(0),
      },
    );
    expect(steerRes.status).toBe('completed');
    expect(steerPrompts.join('\n')).toContain('<mid_flight_steer>');
    expect(steerPrompts.join('\n')).toContain('改用原生 Canvas 2D，不用 Three.js');

    // (c) Mixed read('package.json') + blocked package_install in the same round must NOT
    // increment stagnantRounds or inject contradictory <loop_breaker> on the next round.
    const mixedRun = spawnWorkerRun(h.store, 'cap:mixed:read:pkg');
    const mixedWs = join(h.dir, `tasks/${mixedRun.id}`);
    mkdirSync(mixedWs, { recursive: true });
    writeFileSync(
      join(mixedWs, 'package.json'),
      JSON.stringify({ name: 'mixed-app', packageManager: 'pnpm@9.0.0' }),
      'utf8',
    );
    let mixedCall = 0;
    const mixedPrompts: string[] = [];
    const mixedGateway = createMockGateway(h, async (opts) => {
      mixedPrompts.push(JSON.stringify(opts ?? {}));
      mixedCall += 1;
      if (mixedCall === 1) return toolResponse('read', { path: 'package.json' });
      return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
    });
    const mixedRes = await adapter.execute(
      makeWorkerSpec(mixedRun.id, 'Mixed read+pkg', 'Inspect manifest and install'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: mixedGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(mixedRes.status).toBe('failed');
    expect(mixedRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(mixedPrompts.join('\n')).not.toContain('<loop_breaker');
  });

  it('does not post bogus crash replies when externally failed or interrupted runs unwind by throwing in generateText', async () => {
    const h = createHarness();

    const runThrowingScenario = async (
      key: string,
      onStarted: (runId: string, worker: RunWorker) => void,
    ) => {
      const run = spawnWorkerRun(h.store, key);
      const events: Array<{ readonly state: string; readonly reason: string }> = [];
      let release!: () => void;
      let started!: () => void;
      const startedPromise = new Promise<void>((r) => {
        started = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const gateway = createMockGateway(h, async () => {
        started();
        await gate;
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      });
      const worker = new RunWorker(h.db, h.store, gateway, undefined, {
        dataDir: h.dir,
        approvalGate: h.approvalGate,
        onProgress: (ev) => {
          if (ev.runId === run.id) events.push({ state: ev.state, reason: ev.reason });
        },
      });
      const drain = worker.drainQueuedRuns(1);
      await startedPromise;
      onStarted(run.id, worker);
      release();
      await drain;
      const replies = h.db
        .prepare("SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora'")
        .all(run.id) as Array<{ content_json: string }>;
      return { events, replies };
    };

    // (a) Externally failed run throwing AbortError -> needs_attention('run_failed'), 0 bogus crash replies.
    const failedThrow = await runThrowingScenario('throw:ext:failed', (runId, worker) => {
      h.store.transitionRun(runId, 'failed', { reason: 'watchdog:timeout_exceeded' });
      worker.getPool().cancelRun(runId);
    });
    expect(failedThrow.events.at(-1)).toEqual({ state: 'needs_attention', reason: 'run_failed' });
    expect(failedThrow.replies).toHaveLength(0);

    // (b) Externally interrupted run throwing without abortSignal -> idle('run_cancelled'), 0 bogus crash replies.
    const interruptedThrow = await runThrowingScenario('throw:ext:interrupted', (runId) => {
      h.store.transitionRun(runId, 'interrupted', { reason: 'external_shutdown' });
    });
    expect(interruptedThrow.events.at(-1)).toEqual({ state: 'idle', reason: 'run_cancelled' });
    expect(interruptedThrow.replies).toHaveLength(0);
  });

  it('handles single-round write->package_install(blocked)->prose, post-block write pivot, and mid-flight steer to prose without false completion or stale block state', async () => {
    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // (a) Single maxSteps=6 round: write('package.json') -> package_install (blocked) -> honest prose
    // works identically in both !appMode and appMode without extra turns or false completion.
    for (const isAppMode of [false, true]) {
      const run = spawnWorkerRun(
        h.store,
        `cap:oneround:write-block-prose:${isAppMode ? 'app' : 'gen'}`,
      );
      let calls = 0;
      const gateway = createMockGateway(h, async () => {
        calls += 1;
        if (calls === 1) {
          return toolResponse('write', {
            path: 'package.json',
            content: JSON.stringify({ name: 'one-round', packageManager: 'pnpm@9.0.0' }),
          });
        }
        if (calls === 2) {
          return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
        }
        return textResponse('当前部署未开启受控包源，无法自动安装 Three.js 依赖。');
      });
      const spec = {
        ...makeWorkerSpec(run.id, 'Single-round write+block', 'Install Three.js'),
        ...(isAppMode ? { metadata: { task_kind: 'app', artifact_kind: 'app_bundle' } } : {}),
      };
      const res = await adapter.execute(spec, {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(res.status).toBe('failed');
      expect(res.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
      expect(res.summary).toContain('未开启受控包源');
      expect(calls).toBe(3);
    }

    // (b) Post-block write pivot WITHOUT finish in Round 0 (package_install -> write -> read -> prose)
    // genuinely exercises `roundEndedCapabilityBlocked` / `madeProgressAfterBlock`: even with a
    // trailing read + prose, workspace mutation strictly after the block clears the block so Round 1 finishes.
    const pivotRun = spawnWorkerRun(h.store, 'cap:oneround:pivot');
    let pivotCall = 0;
    const pivotGateway = createMockGateway(h, async () => {
      pivotCall += 1;
      if (pivotCall === 1)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (pivotCall === 2) {
        return toolResponse('write', {
          path: 'notes.md',
          content: '# Standalone solution without third-party packages\n',
        });
      }
      if (pivotCall === 3) return toolResponse('read', { path: 'notes.md' });
      if (pivotCall === 4) {
        return textResponse('已改用无需第三方依赖的本地文档方案，接下来确认并结束。');
      }
      return toolResponse('finish', { summary: '已改用无需第三方依赖的方案完成。' });
    });
    const pivotRes = await adapter.execute(
      makeWorkerSpec(pivotRun.id, 'Pivot after block', 'Produce deliverable'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: pivotGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(pivotRes.status).toBe('completed');
    expect(pivotRes.errorCode).toBeUndefined();
    expect(pivotCall).toBe(5);

    // (c) Mid-flight steer to a prose-only answer after a capability-blocked round resets
    // stale capabilityBlockedRounds so the steered prose reply completes cleanly.
    const steerProseRun = spawnWorkerRun(h.store, 'cap:steer:to-prose');
    const pendingSteers: Array<{
      readonly id: string;
      readonly runId: string;
      readonly instruction: string;
      readonly receivedAt: string;
    }> = [];
    let steerProseCall = 0;
    const steerProseGateway = createMockGateway(h, async () => {
      steerProseCall += 1;
      if (steerProseCall === 1)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (steerProseCall === 2) {
        pendingSteers.push({
          id: 'steer_explain_only',
          runId: steerProseRun.id,
          instruction: '不用装 Three.js 了，直接告诉我怎么配置受控包源',
          receivedAt: '2026-12-25T00:02:00.000Z',
        });
        return textResponse('包源未开启，暂时无法安装 Three.js。');
      }
      return textResponse(
        '在部署环境中开启 AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true 并配置受控镜像即可。',
      );
    });
    const steerProseRes = await adapter.execute(
      makeWorkerSpec(steerProseRun.id, 'Steer to prose', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: steerProseGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => pendingSteers.splice(0),
      },
    );
    expect(steerProseRes.status).toBe('completed');
    expect(steerProseRes.errorCode).toBeUndefined();
    expect(steerProseRes.summary).toContain('AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true');
  });

  it('keeps capability blocks intact across trailing reads/plan bookkeeping, stops repeat write+block+read loops, and fails honestly when maxRounds exhausts while blocked', async () => {
    const h = createHarness();
    const adapter = new BuiltinGeneralWorkerAdapter();

    // (a) write('package.json') -> package_install(blocked) -> read('package.json') -> honest prose
    // fails cleanly with ERR_WORKER_CAPABILITY_BLOCKED in both !appMode and appMode.
    for (const isAppMode of [false, true]) {
      const run = spawnWorkerRun(h.store, `cap:post-read:${isAppMode ? 'app' : 'gen'}`);
      let calls = 0;
      const gateway = createMockGateway(h, async () => {
        calls += 1;
        if (calls === 1) {
          return toolResponse('write', {
            path: 'package.json',
            content: JSON.stringify({ name: 'post-read', packageManager: 'pnpm@9.0.0' }),
          });
        }
        if (calls === 2)
          return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
        if (calls === 3) return toolResponse('read', { path: 'package.json' });
        return textResponse('当前部署未开启受控包源，无法自动安装 Three.js。');
      });
      const spec = {
        ...makeWorkerSpec(run.id, 'Post-block read', 'Install Three.js'),
        ...(isAppMode ? { metadata: { task_kind: 'app', artifact_kind: 'app_bundle' } } : {}),
      };
      const res = await adapter.execute(spec, {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(res.status).toBe('failed');
      expect(res.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
      expect(res.summary).toContain('未开启受控包源');
      expect(calls).toBe(4);
    }

    // (b) Same sequence in round >= 1 (after an earlier write round) must NOT fall into the
    // round>=1 natural-prose completion branch.
    const round1Run = spawnWorkerRun(h.store, 'cap:post-read:round1');
    let round1Calls = 0;
    const round1Gateway = createMockGateway(h, async () => {
      round1Calls += 1;
      if (round1Calls === 1) return toolResponse('write', { path: 'init.txt', content: 'init\n' });
      if (round1Calls === 2) return textResponse('已初始化目录，下一步写入依赖配置并安装。');
      if (round1Calls === 3) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'r1', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (round1Calls === 4)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (round1Calls === 5) return toolResponse('read', { path: 'package.json' });
      return textResponse('受控包源未开启，无法完成依赖安装。');
    });
    const round1Res = await adapter.execute(
      makeWorkerSpec(round1Run.id, 'Round1 post-block read', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: round1Gateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(round1Res.status).toBe('failed');
    expect(round1Res.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(round1Calls).toBe(6);

    // (c) Rule 7 plan bookkeeping after block: write('package.json') -> package_install(blocked)
    // -> update_plan(s1=done, s2=blocked) -> honest prose stays capability-blocked.
    const planRun = spawnWorkerRun(h.store, 'cap:post-plan-blocked');
    let planCalls = 0;
    const planGateway = createMockGateway(h, async () => {
      planCalls += 1;
      if (planCalls === 1) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'plan-block', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (planCalls === 2)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (planCalls === 3) {
        return toolResponse('update_plan', {
          steps: [
            { id: 's1', title: 'Write manifest', status: 'done' },
            { id: 's2', title: 'Install Three.js', status: 'blocked' },
          ],
        });
      }
      return textResponse('已将安装步骤标记为阻塞：受控包源未开启。');
    });
    const planRes = await adapter.execute(
      makeWorkerSpec(planRun.id, 'Post-block plan update', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: planGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(planRes.status).toBe('failed');
    expect(planRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(planCalls).toBe(4);

    // (d) Repeating write -> package_install(blocked) -> read with no prose across rounds
    // must NOT reset capabilityBlockedRounds and must stop on Round 1 (2 blocked rounds).
    const spinRun = spawnWorkerRun(h.store, 'cap:anti-spin-write-block-read');
    let spinCalls = 0;
    const spinGateway = createMockGateway(h, async () => {
      spinCalls += 1;
      const stepInRound = (spinCalls - 1) % 6;
      if (stepInRound === 0) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: `spin-${spinCalls}`, packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (stepInRound === 1)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      return toolResponse('read', { path: 'package.json' });
    });
    const spinRes = await adapter.execute(
      { ...makeWorkerSpec(spinRun.id, 'Anti-spin blocked loop', 'Install deps'), maxRounds: 5 },
      {
        db: h.db,
        dataDir: h.dir,
        gateway: spinGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(spinRes.status).toBe('failed');
    expect(spinRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(spinCalls).toBe(24); // Exactly 2 rounds * maxSteps(12), stopped before Round 2..4.

    // (e) Exhausting maxRounds=1 while capabilityBlockedRounds > 0 (no prose) fails honestly
    // with ERR_WORKER_CAPABILITY_BLOCKED instead of falling through to complete().
    for (const isAppMode of [false, true]) {
      const exhaustRun = spawnWorkerRun(
        h.store,
        `cap:maxrounds-exhaust:${isAppMode ? 'app' : 'gen'}`,
      );
      const exhaustGateway = createMockGateway(h, async () =>
        toolResponse('shell', { command: 'npm install three', timeout_sec: 15 }),
      );
      const spec = {
        ...makeWorkerSpec(exhaustRun.id, 'MaxRounds blocked exhaust', 'Install deps'),
        maxRounds: 1,
        ...(isAppMode ? { metadata: { task_kind: 'app', artifact_kind: 'app_bundle' } } : {}),
      };
      const exhaustRes = await adapter.execute(spec, {
        db: h.db,
        dataDir: h.dir,
        gateway: exhaustGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(exhaustRes.status).toBe('failed');
      expect(exhaustRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    }

    // (f) Cross-round update_plan(s1=done, s2=blocked) after a prior blocked round must NOT
    // clear capabilityBlockedRounds or falsely complete in round >= 1.
    const crossPlanRun = spawnWorkerRun(h.store, 'cap:cross-round-plan-blocked');
    let crossPlanCalls = 0;
    const crossPlanGateway = createMockGateway(h, async () => {
      crossPlanCalls += 1;
      if (crossPlanCalls === 1) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'cross-plan', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (crossPlanCalls === 2)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (crossPlanCalls <= 6) return toolResponse('read', { path: 'package.json' }); // exhaust maxSteps=6
      if (crossPlanCalls === 7) {
        return toolResponse('update_plan', {
          steps: [
            { id: 's1', title: 'Write manifest', status: 'done' },
            { id: 's2', title: 'Install Three.js', status: 'blocked' },
          ],
        });
      }
      return textResponse('受控包源未开启，依赖安装步骤已标记为阻塞。');
    });
    const crossPlanRes = await adapter.execute(
      makeWorkerSpec(crossPlanRun.id, 'Cross-round plan update after block', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: crossPlanGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(crossPlanRes.status).toBe('failed');
    expect(crossPlanRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(crossPlanCalls).toBe(8);

    // (g) Same-round update_plan(s1=done, s2=skipped) in round >= 1 also never clears the block.
    const skippedPlanRun = spawnWorkerRun(h.store, 'cap:same-round-plan-skipped');
    let skippedPlanCalls = 0;
    const skippedPlanGateway = createMockGateway(h, async () => {
      skippedPlanCalls += 1;
      if (skippedPlanCalls === 1) {
        return toolResponse('write', { path: 'init.txt', content: 'init\n' });
      }
      if (skippedPlanCalls === 2) return textResponse('准备写入依赖配置。');
      if (skippedPlanCalls === 3) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'skipped-plan', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (skippedPlanCalls === 4)
        return toolResponse('shell', { command: 'npm install three', timeout_sec: 15 });
      if (skippedPlanCalls === 5) {
        return toolResponse('update_plan', {
          steps: [
            { id: 's1', title: 'Write manifest', status: 'done' },
            { id: 's2', title: 'Install Three.js', status: 'skipped' },
          ],
        });
      }
      return textResponse('当前部署未开启受控包源，无法安装 Three.js。');
    });
    const skippedPlanRes = await adapter.execute(
      makeWorkerSpec(skippedPlanRun.id, 'Same-round plan skipped after block', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: skippedPlanGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(skippedPlanRes.status).toBe('failed');
    expect(skippedPlanRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(skippedPlanCalls).toBe(6);

    // (h) Step 6 of round >= 1 emitting assistant narration + a blocked tool call
    // (`carried.at(-1).role === 'tool'`, non-empty `gen.text`) must NEVER fall through into
    // natural-prose completion; it proceeds and terminates with ERR_WORKER_CAPABILITY_BLOCKED.
    const narratedRun = spawnWorkerRun(h.store, 'cap:narrated-step6-tool');
    let narratedCalls = 0;
    const narratedGateway = createMockGateway(h, async () => {
      narratedCalls += 1;
      if (narratedCalls === 1) {
        return toolResponse('write', {
          path: 'package.json',
          content: JSON.stringify({ name: 'narrated', packageManager: 'pnpm@9.0.0' }),
        });
      }
      if (narratedCalls === 2) return textResponse('已写入 package.json，下一步安装依赖。');
      if (narratedCalls <= 7) return toolResponse('read', { path: 'package.json' }); // steps 1..5 of round 1
      if (narratedCalls === 8) {
        // step 6 of round 1: narration + blocked package_install -> carried ends with 'tool'
        return narratedToolResponse('正在安装 Three.js 依赖…', 'shell', {
          command: 'npm install three',
          timeout_sec: 15,
        });
      }
      return textResponse('当前环境未开启受控包源，无法自动安装 Three.js。');
    });
    const narratedRes = await adapter.execute(
      makeWorkerSpec(narratedRun.id, 'Narrated step 6 blocked tool', 'Install Three.js'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: narratedGateway,
        approvalGate: h.approvalGate,
        sandboxClient: createBlockedBuildSandboxClient(h),
        sandboxAvailable: true,
        packageProfileAvailable: true,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(narratedRes.status).toBe('failed');
    expect(narratedRes.errorCode).toBe('ERR_WORKER_CAPABILITY_BLOCKED');
    expect(narratedRes.summary).toContain('未开启受控包源');
    expect(narratedCalls).toBe(9);
  });

  it('keeps late repair attempts under an independent phase budget, denies non-running plan reopen, and shares egress hostname eligibility', () => {
    const h = createHarness();
    const startMs = Date.parse('2026-12-25T00:00:00.000Z');
    const run = spawnWorkerRun(h.store, 'lifecycle:repair:budget', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    h.store.transitionRun(run.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T02:00:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    // Worker timeout (created_at + 60s) has already elapsed, but a legitimate repair attempt
    // restarted its own 60s worker loop at 00:01:50 and gets its own phase budget.
    setRunRepairPhase(h.db, run.id, run.timeout_ms, startMs + 110_000);
    const duringRepair = inspectActiveRunsReadOnly(h.db, startMs + 150_000);
    expect(
      duringRepair.some(
        (finding) => finding.runId === run.id && finding.reason === 'timeout_exceeded',
      ),
    ).toBe(false);
    const afterRepairBudget = inspectActiveRunsReadOnly(h.db, startMs + 230_001);
    const repairTimeout = afterRepairBudget.find(
      (finding) => finding.runId === run.id && finding.reason === 'timeout_exceeded',
    );
    expect(repairTimeout?.detail).toContain('repair');
    clearRunAcceptancePhase(h.db, run.id);

    // Paused/awaiting runs are not live workers: acceptance must never reopen a plan step.
    applyWorkerPlanUpdate(h.db, {
      runId: run.id,
      input: { steps: [{ title: '修复并重试' }] },
      nowIso: '2026-12-25T00:00:02.000Z',
    });
    const stepId = listRunPlanSteps(h.db, run.id)[0]!.id;
    h.db.prepare("UPDATE run_plan_steps SET status = 'done' WHERE id = ?").run(stepId);
    for (const status of ['paused', 'awaiting_approval', 'awaiting_user', 'queued']) {
      h.db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id);
      reopenLastPlanStepForAcceptance(h.db, run.id, '2026-12-25T00:00:03.000Z');
      expect(listRunPlanSteps(h.db, run.id).some((step) => step.status === 'running')).toBe(false);
    }

    // Shared eligibility helper matches what the egress proxy rejects/accepts.
    expect(isEgressEligibleHostname('registry.npmjs.org')).toBe(true);
    expect(isEgressEligibleHostname('127.0.0.1')).toBe(false);
    expect(isEgressEligibleHostname('mirror.internal')).toBe(false);
    expect(isEgressEligibleHostname('mirror.local')).toBe(false);
    expect(isEgressEligibleHostname('registry.home.arpa')).toBe(false);

    expect(
      combineRunBuildCapability(false, {
        available: true,
        enabled: true,
        cache_configured: true,
      }),
    ).toEqual({
      buildProfileAvailable: false,
      buildProfileUnavailableCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    });
    expect(
      combineRunBuildCapability(true, {
        available: false,
        enabled: false,
        cache_configured: true,
        unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
      }),
    ).toEqual({
      buildProfileAvailable: false,
      buildProfileUnavailableCode: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
    });
    expect(
      combineRunBuildCapability(true, {
        available: true,
        enabled: true,
        cache_configured: true,
      }),
    ).toEqual({ buildProfileAvailable: true });
    expect(combineRunBuildCapability(true, null)).toEqual({});
    expect(combineRunPackageCapability(true, null)).toEqual({});
  });

  it('recognizes bun.lock as a declared Node lockfile for optional package.json script convenience and handles non-Node workspaces cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-toolchain-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'bun-app', dependencies: { three: '^0.180.0' } }),
      'utf8',
    );
    writeFileSync(join(dir, 'bun.lock'), '{"lockfileVersion":1}\n', 'utf8');
    expect(detectWorkspaceToolchain(dir)).toMatchObject({
      package_manager: 'bun',
      package_manager_declared: true,
      language: 'node',
      lockfile: 'bun.lock',
    });

    const pyDir = mkdtempSync(join(tmpdir(), 'ailora-toolchain-py-'));
    cleanups.push(() => rmSync(pyDir, { recursive: true, force: true }));
    writeFileSync(join(pyDir, 'requirements.txt'), 'requests==2.32.0\n', 'utf8');
    expect(detectWorkspaceToolchain(pyDir)).toMatchObject({
      package_manager: null,
      package_manager_declared: false,
      language: 'unknown',
    });
  });

  it('surfaces failed_workers in snapshot, seeds workspace + node_modules on steer_worker(redo) and delegate_worker(retry_of_run_id), and isolates unrelated or cross-thread tasks (ADR-0088)', async () => {
    const h = createHarness();
    const failedRun = spawnWorkerRun(h.store, 'retry:seed:failed:1');
    h.store.transitionRun(failedRun.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T01:00:00.000Z',
    });
    h.store.transitionRun(failedRun.id, 'failed', { reason: 'ERR_LLM_TIMEOUT' });

    const failedWs = join(h.dir, 'tasks', failedRun.id);
    mkdirSync(join(failedWs, 'node_modules', 'three'), { recursive: true });
    writeFileSync(
      join(failedWs, 'package.json'),
      '{"name":"solar","dependencies":{"three":"0.170.0"}}',
    );
    writeFileSync(join(failedWs, 'node_modules', 'three', 'index.js'), 'export const OK = 1;\n');

    // 1. Live workspace snapshot surfaces failed_workers so main can redo or pass retry_of_run_id.
    const snapshot = buildLiveWorkspaceSnapshot(h.db, makeSandboxStatus());
    expect(snapshot).toContain('failed_workers');
    expect(snapshot).toContain(failedRun.id);

    const tools = createInteractionAgentTools({
      db: h.db,
      runStore: h.store,
      threadId: 'thread_main',
      traceId: 'tr_retry_seed',
      dataDir: h.dir,
      flushEvents: () => undefined,
    });
    const execDelegate = tools['delegate_worker']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const execSteer = tools['steer_worker']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    // 2. delegate_worker(retry_of_run_id) seeds node_modules into the new run workspace and marks redone_as_run_id.
    const delegatedRetry = await execDelegate(
      {
        goal: '继续完成太阳系 3D 应用打包，复用已安装的 Three.js 依赖',
        retry_of_run_id: failedRun.id,
      },
      { toolCallId: 'tc_del_retry', messages: [] },
    );
    expect(delegatedRetry['ok']).toBe(true);
    expect(delegatedRetry['workspace_seeded']).toBe(true);
    const retryRunId = String(delegatedRetry['run_id']);
    expect(
      readFileSync(join(h.dir, 'tasks', retryRunId, 'node_modules', 'three', 'index.js'), 'utf8'),
    ).toContain('OK = 1');

    // Already-retried failedRun is no longer advertised as an un-retried failed_workers candidate,
    // and cross-thread failed runs are excluded when threadId is passed to buildLiveWorkspaceSnapshot.
    h.db
      .prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thread_side_branch', 'branch', '支线', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
      )
      .run();
    const otherThreadFailed = spawnWorkerRun(h.store, 'idem_other_thread_failed', {
      threadId: 'thread_side_branch',
    });
    h.store.transitionRun(otherThreadFailed.id, 'running');
    h.store.transitionRun(otherThreadFailed.id, 'failed', { reason: 'ERR_LLM_NETWORK' });

    const threadScopedSnapshot = buildLiveWorkspaceSnapshot(
      h.db,
      makeSandboxStatus(),
      'thread_main',
    );
    expect(threadScopedSnapshot).not.toContain(failedRun.id);
    expect(threadScopedSnapshot).not.toContain(otherThreadFailed.id);

    // 3. Unrelated delegate_worker in the SAME thread without retry_of_run_id starts clean (zero leakage).
    const unrelated = await execDelegate(
      { goal: '写一篇关于冬至的短文' },
      { toolCallId: 'tc_del_unrelated', messages: [] },
    );
    expect(unrelated['ok']).toBe(true);
    const unrelatedRunId = String(unrelated['run_id']);
    expect(readFileSync(join(h.dir, 'tasks', failedRun.id, 'package.json'), 'utf8')).toContain(
      'three',
    );
    expect(() =>
      readFileSync(join(h.dir, 'tasks', unrelatedRunId, 'package.json'), 'utf8'),
    ).toThrow();

    // 4. steer_worker(action="redo", run_id=failedRun.id) also seeds workspace + node_modules.
    const steeredRedo = await execSteer(
      { action: 'redo', run_id: failedRun.id, instruction: '直接完成构建' },
      { toolCallId: 'tc_steer_redo', messages: [] },
    );
    expect(steeredRedo['ok']).toBe(true);
    const redoneRunId = String(steeredRedo['run_id']);
    expect(
      readFileSync(join(h.dir, 'tasks', redoneRunId, 'node_modules', 'three', 'index.js'), 'utf8'),
    ).toContain('OK = 1');

    // 5. Cross-thread retry_of_run_id is rejected fail-closed with ERR_NOT_FOUND.
    const otherThreadTools = createInteractionAgentTools({
      db: h.db,
      runStore: h.store,
      threadId: 'thread_side_branch',
      traceId: 'tr_cross_thread',
      dataDir: h.dir,
      flushEvents: () => undefined,
    });
    const execOtherDelegate = otherThreadTools['delegate_worker']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const crossThreadRes = await execOtherDelegate(
      { goal: '尝试跨线程复用', retry_of_run_id: failedRun.id },
      { toolCallId: 'tc_cross', messages: [] },
    );
    expect(crossThreadRes['ok']).toBe(false);
    expect(crossThreadRes['error_code']).toBe('ERR_NOT_FOUND');

    // 6. Built-in worker run_build forwards ctx.abortSignal into withBuildExecSlot so cancelling a queued
    // worker immediately evicts it without dispatching a container after the active build finishes.
    let releaseFirst!: () => void;
    let dispatchedCount = 0;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sharedClient = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      approvalGate: h.approvalGate,
      fetchFn: async (_input, init) => {
        dispatchedCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { job_id: string };
        await gateFirst;
        return new Response(
          JSON.stringify({
            job_id: body.job_id,
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: 'ok\n',
            stderr: '',
            truncated: false,
            duration_ms: 5,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const workerA = createBuiltinWorkerTools(makeWorkerSpec(retryRunId, 'Build A', 'Build A'), {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: sharedClient,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    const abortB = new AbortController();
    const workerB = createBuiltinWorkerTools(makeWorkerSpec(unrelatedRunId, 'Build B', 'Build B'), {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: sharedClient,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: abortB.signal,
      drainSteers: () => [],
    });
    const execBuildA = workerA.tools['run_build']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const execBuildB = workerB.tools['run_build']!.execute as unknown as (
      args: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const pA = execBuildA(
      { command: 'echo build-a', timeout_sec: 30 },
      { toolCallId: 'tc_ba', messages: [] },
    );
    await new Promise((r) => setTimeout(r, 25));
    const pB = execBuildB(
      { command: 'echo build-b', timeout_sec: 30 },
      { toolCallId: 'tc_bb', messages: [] },
    );
    abortB.abort(new Error('worker_b_cancelled'));
    const resB = await pB;
    expect(resB['ok']).toBe(false);
    releaseFirst();
    const resA = await pA;
    expect(resA['ok']).toBe(true);
    expect(dispatchedCount).toBe(1);
  });

  it('keeps later build waiters behind the active slot when a middle waiter aborts', async () => {
    const gates = new Map<string, () => void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const client = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { job_id: string };
        started.push(body.job_id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise<void>((resolve) => gates.set(body.job_id, resolve));
          return new Response(
            JSON.stringify({
              job_id: body.job_id,
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: 'ok\n',
              stderr: '',
              truncated: false,
              duration_ms: 1,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        } finally {
          active -= 1;
        }
      },
    });
    const runBuild = (jobId: string, abortController?: AbortController) =>
      client.execJobWithReceipt(
        {
          job_id: jobId,
          run_id: 'run_queue_test',
          image: 'ghcr.io/ebonyhtx/ailora-sandbox:latest',
          command: ['true'],
          env_safe: {},
          memory_mb: 512,
          cpus: 1,
          pids_limit: 64,
          timeout_ms: 1000,
          workspace_subdir: 'tasks/run_queue_test',
          sandbox_profile: 'build',
          network_profile: 'build',
        },
        {
          approval_id: 'auto:own_workspace:worker_build_run:run_queue_test',
          use_case: 'worker_build_run',
          destination: 'tasks/run_queue_test',
          run_id: 'run_queue_test',
        },
        abortController?.signal,
      );

    const pA = runBuild('job_build_a');
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual(['job_build_a']);
    const abortB = new AbortController();
    const pB = runBuild('job_build_b', abortB);
    await new Promise((r) => setTimeout(r, 10));
    const pC = runBuild('job_build_c');
    await new Promise((r) => setTimeout(r, 10));
    abortB.abort(new Error('cancelled'));
    await expect(pB).rejects.toThrow('cancelled');
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(['job_build_a']);
    expect(active).toBe(1);

    gates.get('job_build_a')!();
    await pA;
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(['job_build_a', 'job_build_c']);
    expect(active).toBe(1);
    gates.get('job_build_c')!();
    await pC;
    expect(maxActive).toBe(1);
  });

  it('keeps custom skill containment sticky across read_skill activation and restore, terminating active jobs on narrowing (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'build:scope:sticky');
    const rig = createFakeSandboxClient(h);
    const nowIso = '2026-12-25T00:00:00.000Z';
    h.db
      .prepare(
        `INSERT INTO sandbox_jobs (
           id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
           approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
           started_at, last_polled_at, ended_at, expires_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
      )
      .run(
        'sbj_scope_kill',
        run.id,
        'thread_main',
        'sj_scope_kill',
        JSON.stringify(['sh']),
        `tasks/${run.id}`,
        'apr_scope_kill',
        nowIso,
        nowIso,
        '2026-12-25T00:10:00.000Z',
      );
    const spec = makeWorkerSpec(run.id, 'Sticky custom scope', 'Keep containment');
    const toolset = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    toolset.state.activeSkillScope = {
      slug: 'custom-wide',
      name: 'Custom Wide',
      allowed_tools: ['shell', 'web_fetch', 'finish'],
      egress_domains: ['api.example.com'],
      verified: true,
      custom: true,
    };
    type Exec = (input: unknown) => Promise<Record<string, unknown>>;
    const execTool = (name: string, input: unknown) =>
      (toolset.tools[name as keyof typeof toolset.tools] as unknown as { execute: Exec }).execute(
        input,
      );

    const loaded = await execTool('read_skill', { slug: 'interactive-app' });
    expect(loaded['ok']).toBe(true);
    expect(loaded['activated']).toBe(true);
    expect(loaded['terminated_jobs']).toBe(1);
    expect(rig.killRequests).toEqual(['sj_scope_kill']);
    const killedRow = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_scope_kill') as { status: string };
    expect(killedRow.status).toBe('killed');
    expect(toolset.state.activeSkillScope).toMatchObject({
      allowed_tools: ['shell', 'finish'],
      egress_domains: [],
      verified: true,
      custom: true,
    });

    // Narrowed custom scope keeps shell offline even though the deployment build network is on.
    const shellRes = await execTool('shell', { command: 'echo narrowed', timeout_sec: 15 });
    expect(shellRes['ok']).toBe(true);
    expect(rig.execRequests.at(-1)?.network_profile).toBe('none');

    // A new tool session for the same run (pause/checkpoint resume) restores the persisted scope.
    const resumed = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    expect(resumed.state.activeSkillScope).toMatchObject({
      allowed_tools: ['shell', 'finish'],
      egress_domains: [],
      verified: true,
      custom: true,
    });
  });

  it('serializes read_skill against concurrent sandbox tool calls so a job cannot start under a stale wider scope (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'build:scope:race');
    const rig = createFakeSandboxClient(h);
    const spec = makeWorkerSpec(run.id, 'Concurrent scope race', 'No wider egress job');
    const toolset = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    toolset.state.activeSkillScope = {
      slug: 'custom-wide',
      name: 'Custom Wide',
      allowed_tools: ['shell', 'shell_job_start', 'finish'],
      egress_domains: ['api.example.com'],
      verified: true,
      custom: true,
    };
    type Exec = (input: unknown) => Promise<Record<string, unknown>>;
    const execTool = (name: string, input: unknown) =>
      (toolset.tools[name as keyof typeof toolset.tools] as unknown as { execute: Exec }).execute(
        input,
      );

    // Same-step parallel calls: shell_job_start was invoked first and would otherwise capture the
    // wider custom scope before read_skill narrows and cleans up.
    const startPromise = execTool('shell_job_start', {
      command: 'python3 -m http.server 8000',
      ttl_sec: 60,
    });
    const readPromise = execTool('read_skill', { slug: 'interactive-app' });
    const [startRes, readRes] = await Promise.all([startPromise, readPromise]);
    expect(startRes['ok']).toBe(true);
    expect(readRes['ok']).toBe(true);
    expect(readRes['terminated_jobs']).toBe(1);
    expect(rig.startRequests).toHaveLength(1);
    expect(rig.startRequests[0]?.['network_profile']).toBe('build');
    expect(rig.startRequests[0]?.['egress_allowlist']).toEqual(
      expect.arrayContaining(['api.example.com', '*.api.example.com']),
    );
    expect(rig.killRequests).toHaveLength(1);
    const row = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get(String(startRes['job_id'])) as { status: string };
    expect(row.status).toBe('killed');
  });

  it('fails closed when scope narrowing cannot stop old jobs and rejects jobs whose stored scope no longer matches (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'build:scope:cleanup-fail');
    let failKill = true;
    const rig = createFakeSandboxClient(h, { onKill: () => (failKill ? 503 : undefined) });
    const nowIso = '2026-12-25T00:00:00.000Z';
    h.db
      .prepare(
        `INSERT INTO sandbox_jobs (
           id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
           approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
           started_at, last_polled_at, ended_at, expires_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
      )
      .run(
        'sbj_scope_stuck',
        run.id,
        'thread_main',
        'sj_scope_stuck',
        JSON.stringify(['sh']),
        `tasks/${run.id}`,
        'apr_scope_stuck',
        nowIso,
        nowIso,
        '2026-12-25T00:10:00.000Z',
      );
    const spec = makeWorkerSpec(run.id, 'Scope cleanup failure', 'Fail closed on stuck jobs');
    const toolset = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    toolset.state.activeSkillScope = {
      slug: 'custom-wide',
      name: 'Custom Wide',
      allowed_tools: [
        'shell',
        'shell_job_start',
        'shell_job_poll',
        'shell_job_write',
        'shell_job_kill',
        'finish',
      ],
      egress_domains: ['api.example.com'],
      verified: true,
      custom: true,
    };
    type Exec = (input: unknown) => Promise<Record<string, unknown>>;
    const execTool = (name: string, input: unknown) =>
      (toolset.tools[name as keyof typeof toolset.tools] as unknown as { execute: Exec }).execute(
        input,
      );

    const loaded = await execTool('read_skill', { slug: 'interactive-app' });
    expect(loaded['ok']).toBe(false);
    expect(loaded['skill_scope_cleanup_failed']).toBe(true);
    expect(toolset.state.sandboxScopeCleanupFailed).toBe(true);
    const stuck = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_scope_stuck') as { status: string };
    expect(stuck.status).toBe('running');

    const blocked = await execTool('shell', { command: 'echo blocked', timeout_sec: 15 });
    expect(blocked).toMatchObject({ ok: false, skill_scope_cleanup_failed: true });

    // Once the operator/model confirms the kill, the latch clears and sandbox tools resume.
    failKill = false;
    const killed = await execTool('shell_job_kill', { job_id: 'sbj_scope_stuck' });
    expect(killed['ok']).toBe(true);
    expect(toolset.state.sandboxScopeCleanupFailed).toBe(false);
    const allowedAgain = await execTool('shell', { command: 'echo allowed', timeout_sec: 15 });
    expect(allowedAgain['ok']).toBe(true);

    // A job started under another scope fingerprint cannot be polled/written after narrowing.
    const started = await execTool('shell_job_start', { command: 'sleep 30', ttl_sec: 60 });
    expect(started['ok']).toBe(true);
    const jobId = String(started['job_id']);
    const pollOk = await execTool('shell_job_poll', { job_id: jobId, tail_chars: 200 });
    expect(pollOk['ok']).toBe(true);
    toolset.state.activeSkillScope = {
      ...toolset.state.activeSkillScope!,
      egress_domains: ['narrow.example.com'],
    };
    const pollDenied = await execTool('shell_job_poll', { job_id: jobId, tail_chars: 200 });
    expect(pollDenied).toMatchObject({ ok: false, skill_scope_changed: true });
    const writeDenied = await execTool('shell_job_write', {
      job_id: jobId,
      input_text: 'exit\n',
    });
    expect(writeDenied).toMatchObject({ ok: false, skill_scope_changed: true });
    await execTool('shell_job_kill', { job_id: jobId });
    toolset.state.activeSkillScope = {
      ...toolset.state.activeSkillScope!,
      egress_domains: [],
    };
    const writeEnded = await execTool('shell_job_write', {
      job_id: jobId,
      input_text: 'exit\n',
    });
    expect(writeEnded).toMatchObject({ ok: false, job_not_running: true });
  });

  it('fails closed when a legacy run only persisted a skill slug that no longer resolves (ADR-0088)', () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'build:scope:legacy-missing');
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'active_skill_slug', ?, ?)`,
      )
      .run(run.id, JSON.stringify({ slug: 'deleted-custom-skill' }), '2026-12-25T00:00:00.000Z');
    const spec = makeWorkerSpec(run.id, 'Legacy missing skill', 'Deny all tools');
    const toolset = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    expect(toolset.state.activeSkillScope).toMatchObject({
      allowed_tools: [],
      egress_domains: [],
      verified: true,
      custom: true,
    });
    expect(toolset.state.activeSkillScope?.name).toContain('Unavailable skill');
  });

  it('keeps persistent sandbox jobs alive for user-paused runs but quiesces terminal cancellations (ADR-0088)', async () => {
    const h = createHarness();
    const runPaused = spawnWorkerRun(h.store, 'build:pause:keep');
    const runCancelled = spawnWorkerRun(h.store, 'build:pause:cancel');
    h.db.prepare("UPDATE runs SET status = 'paused' WHERE id = ?").run(runPaused.id);
    h.db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(runCancelled.id);
    const nowIso = '2026-12-25T00:00:00.000Z';
    const insertJob = (id: string, runId: string, brokerId: string) => {
      h.db
        .prepare(
          `INSERT INTO sandbox_jobs (
             id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
             approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
             started_at, last_polled_at, ended_at, expires_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
        )
        .run(
          id,
          runId,
          'thread_main',
          brokerId,
          JSON.stringify(['sh']),
          `tasks/${runId}`,
          `apr_${id}`,
          nowIso,
          nowIso,
          '2026-12-25T00:10:00.000Z',
        );
    };
    insertJob('sbj_paused_keep', runPaused.id, 'sj_paused_keep');
    insertJob('sbj_cancelled_kill', runCancelled.id, 'sj_cancelled_kill');
    const rig = createFakeSandboxClient(h);
    const adapter = new BuiltinGeneralWorkerAdapter();
    const pausedAbort = new AbortController();
    pausedAbort.abort();
    const pausedResult = await adapter.execute(
      makeWorkerSpec(runPaused.id, 'Paused run', 'Keep jobs'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        abortSignal: pausedAbort.signal,
        drainSteers: () => [],
      },
    );
    expect(pausedResult.status).toBe('cancelled');
    expect(rig.killRequests).toEqual([]);
    const kept = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_paused_keep') as { status: string };
    expect(kept.status).toBe('running');

    const cancelledAbort = new AbortController();
    cancelledAbort.abort();
    const cancelledResult = await adapter.execute(
      makeWorkerSpec(runCancelled.id, 'Cancelled run', 'Quiesce jobs'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
        abortSignal: cancelledAbort.signal,
        drainSteers: () => [],
      },
    );
    expect(cancelledResult.status).toBe('cancelled');
    expect(rig.killRequests).toEqual(['sj_cancelled_kill']);
    const killed = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_cancelled_kill') as { status: string };
    expect(killed.status).toBe('killed');
  });

  it('keeps persistent jobs when user pause aborts an in-flight model call, including pause→resume race (ADR-0088)', async () => {
    const h = createHarness();
    const rig = createFakeSandboxClient(h);
    const runScenario = async (
      key: string,
      jobId: string,
      resumeImmediately: boolean,
    ): Promise<{ readonly runId: string; readonly jobId: string }> => {
      const run = spawnWorkerRun(h.store, key);
      insertActiveSandboxJob(h, run.id, jobId);
      let markStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const gateway = createMockGateway(h, async () => {
        markStarted();
        await gate;
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      });
      const worker = new RunWorker(h.db, h.store, gateway, undefined, {
        dataDir: h.dir,
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
      });
      const drain = worker.drainQueuedRuns(1);
      await startedPromise;
      worker.getPool().interruptRun(run.id, 'user_paused');
      if (resumeImmediately) {
        worker.getPool().resumeRun(run.id, 'resumed');
      }
      release();
      await drain;
      return { runId: run.id, jobId };
    };

    const paused = await runScenario('pause:inflight:abort', 'sbj_pause_inflight', false);
    expect(h.store.requireRun(paused.runId).status).toBe('paused');
    const pausedJob = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get(paused.jobId) as { status: string };
    expect(pausedJob.status).toBe('running');

    const resumed = await runScenario('pause:resume:race', 'sbj_pause_resume', true);
    expect(h.store.requireRun(resumed.runId).status).toBe('running');
    const resumedJob = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get(resumed.jobId) as { status: string };
    expect(resumedJob.status).toBe('running');
    expect(rig.killRequests).toEqual([]);
  });

  it('quiesces retained persistent jobs when a suspended run is explicitly cancelled (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'suspend:explicit-cancel');
    h.db.prepare("UPDATE runs SET status = 'awaiting_approval' WHERE id = ?").run(run.id);
    insertActiveSandboxJob(h, run.id, 'sbj_suspended_cancel', 'sj_suspended_cancel');
    const rig = createFakeSandboxClient(h);
    const worker = new RunWorker(
      h.db,
      h.store,
      createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      undefined,
      {
        dataDir: h.dir,
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
      },
    );
    const stopped = h.store.requestExplicitStop(run.id, '2026-12-25T00:00:00.000Z');
    expect(stopped.status).toBe('cancelled');
    await worker.quiesceRunSandboxJobs(run.id);
    expect(rig.killRequests).toEqual(['sj_suspended_cancel']);
    const row = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_suspended_cancel') as { status: string };
    expect(row.status).toBe('killed');
  });

  it('quiesces retained persistent jobs when watchdog escalates a suspended run (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'watchdog:suspended-quiesce', {
      createdAt: '2026-12-25T00:00:00.000Z',
      timeoutMs: 60_000,
    });
    h.store.transitionRun(run.id, 'running', {
      leaseOwner: 'worker-1',
      leaseExpiresAt: '2026-12-25T00:10:00.000Z',
      nowIso: '2026-12-25T00:00:01.000Z',
    });
    h.store.transitionRun(run.id, 'awaiting_approval', {
      reason: 'approval_required',
      nowIso: '2026-12-25T00:00:02.000Z',
    });
    insertActiveSandboxJob(h, run.id, 'sbj_watchdog_suspend', 'sj_watchdog_suspend');
    const rig = createFakeSandboxClient(h);
    const worker = new RunWorker(
      h.db,
      h.store,
      createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      undefined,
      {
        dataDir: h.dir,
        approvalGate: h.approvalGate,
        sandboxClient: rig.client,
      },
    );
    const nowIso = '2026-12-25T00:05:00.000Z';
    // Approvals own their expiry/reissue lifecycle, so awaiting_approval is exempt from timeout_exceeded;
    // trigger escalation via a valid non-timeout watchdog finding (cost_budget_exceeded over positive cap).
    expect(
      inspectActiveRunsReadOnly(h.db, Date.parse(nowIso)).some(
        (item) => item.runId === run.id && item.reason === 'timeout_exceeded',
      ),
    ).toBe(false);
    h.db
      .prepare(
        `INSERT INTO model_usage (
           id, run_id, plane, provider, model, input_tokens, output_tokens, latency_ms, cost_usd, created_at
         ) VALUES ('mu_watchdog_suspend', ?, 'orchestrator', 'openai', 'gpt-4o-mini', 1000, 500, 100, ?, ?)`,
      )
      .run(run.id, run.max_cost_usd + 0.5, '2026-12-25T00:00:01.500Z');
    const finding = inspectActiveRunsReadOnly(h.db, Date.parse(nowIso)).find(
      (item) => item.runId === run.id && item.reason === 'cost_budget_exceeded',
    );
    expect(finding).toBeDefined();
    const transitioned = enforceWatchdogFindings(h.store, [finding!], nowIso, {
      onRunTransitioned: (event) => {
        worker.notifyWatchdogFailure({
          run: event.run,
          failureSummary: event.failureSummary,
          nowIso: event.nowIso,
        });
      },
    });
    expect(transitioned).toBe(1);
    expect(h.store.requireRun(run.id).status).toBe('escalated');
    for (let attempt = 0; attempt < 100 && rig.killRequests.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(rig.killRequests).toEqual(['sj_watchdog_suspend']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasActiveSandboxJobsForRun(h.db, run.id)).toBe(false);
    const row = h.db
      .prepare('SELECT status FROM sandbox_jobs WHERE id = ?')
      .get('sbj_watchdog_suspend') as { status: string };
    expect(row.status).toBe('killed');
  });

  it('reconciles broker-confirmed missing jobs as terminal instead of blocking cleanup and seeding forever (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'jobs:not-found:reconcile');
    insertActiveSandboxJob(h, run.id, 'sbj_gone_poll', 'sj_gone_poll');
    const rig = createFakeSandboxClient(h, {
      onPoll: () => ({ status: 404, code: 'ERR_NOT_FOUND' }),
      onKill: () => ({ status: 404, code: 'ERR_NOT_FOUND' }),
    });
    const spec = makeWorkerSpec(run.id, 'Missing broker job', 'Reconcile absence');
    const toolset = createBuiltinWorkerTools(spec, {
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    type Exec = (input: unknown) => Promise<Record<string, unknown>>;
    const execTool = (name: string, input: unknown) =>
      (toolset.tools[name as keyof typeof toolset.tools] as unknown as { execute: Exec }).execute(
        input,
      );
    const polled = await execTool('shell_job_poll', {
      job_id: 'sbj_gone_poll',
      tail_chars: 200,
    });
    expect(polled).toMatchObject({ ok: false, job_missing: true, status: 'exited' });
    expect(hasActiveSandboxJobsForRun(h.db, run.id)).toBe(false);

    insertActiveSandboxJob(h, run.id, 'sbj_gone_kill', 'sj_gone_kill');
    toolset.state.sandboxScopeCleanupFailed = true;
    const killed = await execTool('shell_job_kill', { job_id: 'sbj_gone_kill' });
    expect(killed).toMatchObject({
      ok: true,
      reconciled: true,
      killed: false,
      status: 'exited',
    });
    expect(toolset.state.sandboxScopeCleanupFailed).toBe(false);

    insertActiveSandboxJob(h, run.id, 'sbj_gone_cleanup', 'sj_gone_cleanup');
    const cleanup = await terminateActiveSandboxJobsForRun({
      db: h.db,
      runId: run.id,
      sandboxClient: rig.client,
    });
    expect(cleanup).toMatchObject({ killed: 0, reconciled: 1, failed: 0, remaining: 0 });
    expect(hasActiveSandboxJobsForRun(h.db, run.id)).toBe(false);
  });

  it('persists the cleanup latch across sessions and tracks partial-start jobs before broker contact (ADR-0088)', async () => {
    const h = createHarness();
    const run = spawnWorkerRun(h.store, 'scope:durable-latch');
    const scope = {
      slug: 'custom-wide',
      name: 'Custom Wide',
      allowed_tools: ['shell', 'shell_job_start', 'finish'],
      egress_domains: ['api.example.com'],
      verified: true,
      custom: true,
    };
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'active_skill_scope', ?, ?)`,
      )
      .run(run.id, JSON.stringify(scope), '2026-12-25T00:00:00.000Z');
    const sessionRef: { current?: ReturnType<typeof createBuiltinWorkerTools> } = {};
    let failKill = true;
    const rig = createFakeSandboxClient(h, {
      onStart: () => {
        const current = sessionRef.current;
        if (current?.state.activeSkillScope) {
          current.state.activeSkillScope = {
            ...current.state.activeSkillScope,
            egress_domains: ['narrow.example.com'],
          };
        }
      },
      onKill: () => (failKill ? 503 : { status: 404, code: 'ERR_NOT_FOUND' }),
    });
    const spec = makeWorkerSpec(run.id, 'Partial start cleanup', 'Track pre-start row');
    const makeCtx = () => ({
      db: h.db,
      dataDir: h.dir,
      gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
      approvalGate: h.approvalGate,
      sandboxClient: rig.client,
      sandboxAvailable: true,
      buildProfileAvailable: true,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    });
    type Exec = (input: unknown) => Promise<Record<string, unknown>>;
    const execToolFor = (
      session: ReturnType<typeof createBuiltinWorkerTools>,
      name: string,
      input: unknown,
    ) =>
      (session.tools[name as keyof typeof session.tools] as unknown as { execute: Exec }).execute(
        input,
      );

    const toolset = createBuiltinWorkerTools(spec, makeCtx());
    sessionRef.current = toolset;
    const startRes = await execToolFor(toolset, 'shell_job_start', {
      command: 'sleep 30',
      ttl_sec: 60,
    });
    expect(startRes).toMatchObject({
      ok: false,
      skill_scope_changed: true,
      skill_scope_cleanup_failed: true,
    });
    expect(toolset.state.sandboxScopeCleanupFailed).toBe(true);
    const rows = h.db
      .prepare('SELECT id, status FROM sandbox_jobs WHERE run_id = ?')
      .all(run.id) as Array<{ id: string; status: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('starting');
    expect(hasActiveSandboxJobsForRun(h.db, run.id)).toBe(true);

    const resumed = createBuiltinWorkerTools(spec, makeCtx());
    expect(resumed.state.sandboxScopeCleanupFailed).toBe(true);
    failKill = false;
    const loaded = await execToolFor(resumed, 'read_skill', { slug: 'interactive-app' });
    expect(loaded['ok']).toBe(true);
    expect(loaded['terminated_jobs']).toBe(1);
    expect(resumed.state.sandboxScopeCleanupFailed).toBe(false);
    expect(hasActiveSandboxJobsForRun(h.db, run.id)).toBe(false);
    const marker = h.db
      .prepare(
        "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'sandbox_scope_cleanup_latch'",
      )
      .get(run.id) as { value_json: string } | undefined;
    expect(marker).toBeUndefined();
  });

  it('fails closed on malformed legacy skill context while keeping legacy system playbooks non-restrictive (ADR-0088)', () => {
    const h = createHarness();
    const badLegacyValues = ['{}', '[]', 'null', '{"slug":42}', '{"slug":""}', '{broken'];
    for (const [index, value] of badLegacyValues.entries()) {
      const run = spawnWorkerRun(h.store, `legacy:bad:${index}`);
      h.db
        .prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, 'active_skill_slug', ?, ?)`,
        )
        .run(run.id, value, '2026-12-25T00:00:00.000Z');
      const toolset = createBuiltinWorkerTools(makeWorkerSpec(run.id, 'Bad legacy', 'Deny'), {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(toolset.state.activeSkillScope).toMatchObject({
        allowed_tools: [],
        egress_domains: [],
        custom: true,
      });
    }

    const corruptScopeRun = spawnWorkerRun(h.store, 'legacy:corrupt-scope');
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'active_skill_scope', ?, ?)`,
      )
      .run(corruptScopeRun.id, '{"slug":1}', '2026-12-25T00:00:00.000Z');
    const corruptTools = createBuiltinWorkerTools(
      makeWorkerSpec(corruptScopeRun.id, 'Corrupt scope', 'Deny'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(corruptTools.state.activeSkillScope?.allowed_tools).toEqual([]);

    const systemRun = spawnWorkerRun(h.store, 'legacy:system-skill');
    h.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'active_skill_slug', ?, ?)`,
      )
      .run(systemRun.id, JSON.stringify({ slug: 'interactive-app' }), '2026-12-25T00:00:00.000Z');
    const systemTools = createBuiltinWorkerTools(
      makeWorkerSpec(systemRun.id, 'Legacy system skill', 'Keep accessible'),
      {
        db: h.db,
        dataDir: h.dir,
        gateway: createMockGateway(h, async () => toolResponse('finish', { summary: 'ok' })),
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    expect(systemTools.state.activeSkillScope).toBeNull();
  });

  it('releases the build slot when an active request aborts and keeps a later waiter FIFO (ADR-0088)', async () => {
    const h = createHarness();
    const started: string[] = [];
    const gates = new Map<string, () => void>();
    let active = 0;
    let maxActive = 0;
    const client = new SandboxBrokerClient({
      baseUrl: 'http://sandbox-broker.test:9001',
      brokerSecret: BROKER_SECRET,
      approvalGate: h.approvalGate,
      fetchFn: async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as BrokerExecRequest;
        started.push(req.job_id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          const gate = new Promise<void>((resolve) => {
            gates.set(req.job_id, resolve);
          });
          const signal = init?.signal;
          await new Promise<void>((resolve, reject) => {
            const onAbort = (): void => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            void gate.then(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
          return new Response(
            JSON.stringify({
              job_id: req.job_id,
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              duration_ms: 1,
              stdout: req.job_id,
              stderr: '',
              truncated: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        } finally {
          active -= 1;
        }
      },
    });
    const runBuild = (jobId: string, signal?: AbortSignal) =>
      client.execJob(
        {
          job_id: jobId,
          run_id: 'run_active_abort',
          image: 'ghcr.io/ebonyhtx/ailora-sandbox:latest',
          command: ['/bin/sh', '-lc', 'echo hi'],
          env_safe: {},
          timeout_ms: 30_000,
          sandbox_profile: 'build',
          workspace_subdir: 'tasks/run_active_abort',
        },
        { use_case: 'worker_build_run' },
        signal,
      );
    const abortActive = new AbortController();
    const pActive = runBuild('job_active_abort', abortActive.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual(['job_active_abort']);
    const pNext = runBuild('job_after_active_abort');
    await new Promise((r) => setTimeout(r, 10));
    abortActive.abort(new Error('cancel active'));
    await expect(pActive).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(['job_active_abort', 'job_after_active_abort']);
    expect(maxActive).toBe(1);
    gates.get('job_after_active_abort')!();
    await expect(pNext).resolves.toMatchObject({ stdout: 'job_after_active_abort' });
    expect(maxActive).toBe(1);
  });
});
