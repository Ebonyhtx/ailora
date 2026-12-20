import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfileCard } from '@ailora/protocol';
import {
  createRunnerPairingCode,
  openAiloraDatabase,
  redeemRunnerPairingCode,
  runMigrations,
} from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import type {
  AcceptancePresentationCallback,
  AcceptancePresentationRequest,
} from '../orchestrator/acceptance/index.js';
import { RunStore, RunWorker } from '../orchestrator/index.js';
import {
  RunnerRegistry,
  type RunnerConnectionHandle,
  type RunnerConnectionSink,
} from '../orchestrator/runner-registry.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../worker/adapter.js';
import { AcpWorkerBackend } from '../worker/acp-runtime.js';
import { WorkerRuntimeRegistry } from '../worker/index.js';

const NOW = '2026-12-21T05:00:00.000Z';
const PROFILE: AgentProfileCard = {
  id: 'fake-coder',
  display_name: 'Fake Coder',
  runtime_kind: 'acp',
  capabilities: ['documents'],
  tool_families: ['files'],
  workspace_requirements: ['workspace'],
  online: true,
  local_only: true,
  allowed_workspaces: ['D:\\work'],
  health: 'online',
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

type Frame = Record<string, unknown>;

class ScriptedRunnerSink implements RunnerConnectionSink {
  readonly frames: Frame[] = [];
  closed: { code?: number; reason?: string } | null = null;
  handle: RunnerConnectionHandle | null = null;
  onServerFrame?: ((frame: Frame) => void) | undefined;

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    this.frames.push(frame);
    this.onServerFrame?.(frame);
  }

  close(code?: number, reason?: string): void {
    this.closed = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  ofType(type: string): Frame[] {
    return this.frames.filter((frame) => frame['type'] === type);
  }

  fromRunner(message: Frame): void {
    this.handle?.handleMessage(JSON.stringify(message));
  }
}

function setup(options: { online?: boolean; profile?: AgentProfileCard } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ailora-p5-acp-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const profile = options.profile ?? PROFILE;
  const code = createRunnerPairingCode(db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
  const paired = redeemRunnerPairingCode(db, {
    pairingCode: code.pairing_code,
    displayName: 'ACP Runner',
    profiles: [profile],
    allowedWorkspaces: ['D:\\work'],
    capabilities: {},
    nowMs: Date.parse(NOW),
  });
  const registry = new RunnerRegistry({
    db,
    dataDir,
    reconnectGraceMs: 5000,
    now: () => Date.parse(NOW),
  });
  const backend = new AcpWorkerBackend({ registry });
  let sink: ScriptedRunnerSink | null = null;
  if (options.online !== false) {
    sink = new ScriptedRunnerSink();
    const handle = registry.attachConnection(paired.deviceId, sink);
    sink.handle = handle;
    handle.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [profile],
        allowed_workspaces_hint: ['D:\\work'],
        capabilities: {},
      }),
    );
  }
  cleanups.push(() => {
    registry.shutdown();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, db, registry, backend, deviceId: paired.deviceId, sink };
}

function seedRun(db: DatabaseSync, id: string): void {
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
       created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, 'ACP task', 'react', 'running', 'acp', ?, ?)`,
  ).run(id, `idem_${id}`, `tr_${id}`, NOW, NOW);
}

function makeCtx(
  db: DatabaseSync,
  dataDir: string,
  overrides: Partial<WorkerExecutionContext> = {},
): WorkerExecutionContext {
  return {
    db,
    dataDir,
    gateway: {} as WorkerExecutionContext['gateway'],
    approvalGate: {} as WorkerExecutionContext['approvalGate'],
    abortSignal: new AbortController().signal,
    drainSteers: () => [],
    ...overrides,
  };
}

function makeSpec(
  runId: string,
  metadata: Record<string, unknown> = {},
  overrides: Partial<WorkerTaskSpec> = {},
): WorkerTaskSpec {
  return {
    runId,
    threadId: 'thread_main',
    traceId: `tr_${runId}`,
    title: '使用外部代理写文档',
    intent: '请生成 result.md',
    mode: 'react',
    adapter: 'acp',
    acceptanceCriteria: ['result.md exists'],
    workspaceSubdir: `runs/${runId}`,
    maxRounds: 1,
    maxCostUsd: 1,
    timeoutMs: 5000,
    inputRefs: [],
    metadata: { runtime_backend: 'acp', ...metadata },
    ...overrides,
  };
}

function artifactPayload(path: string, content: string) {
  const bytes = Buffer.from(content, 'utf8');
  return {
    path,
    title: path,
    artifact_kind: 'markdown' as const,
    mime_type: 'text/markdown',
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    data_b64: bytes.toString('base64'),
  };
}

function manifestOf(artifact: ReturnType<typeof artifactPayload>) {
  return {
    path: artifact.path,
    title: artifact.title,
    artifact_kind: artifact.artifact_kind,
    mime_type: artifact.mime_type,
    size: artifact.size,
    sha256: artifact.sha256,
  };
}

describe('ADR-0071 ACP worker backend through RunnerRegistry', () => {
  it('runs a full ACP task with progress/update events, untrusted wrapper and materialized artifact', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    seedRun(db, 'run_acp_ok');
    expect(sink).not.toBeNull();
    let dispatchId = '';
    sink!.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      dispatchId = String(frame['dispatch_id']);
      const artifact = artifactPayload('out/result.md', '# ACP 输出\n');
      sink!.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sink!.fromRunner({
        type: 'event',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        event: { kind: 'progress', state: 'working', message: '外部代理开始编码。' },
      });
      sink!.fromRunner({
        type: 'event',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        event: { kind: 'update', message: '正在写入 result.md' },
      });
      sink!.fromRunner({
        type: 'artifact_upload',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        artifact,
      });
      sink!.fromRunner({
        type: 'result',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        status: 'completed',
        summary: '外部代理完成',
        artifacts: [manifestOf(artifact)],
      });
    };
    const runtimeEvents: unknown[] = [];
    const progress: unknown[] = [];
    const steps: unknown[] = [];
    const result = await backend.execute(
      makeSpec('run_acp_ok', {
        runner_device_id: deviceId,
        runner_profile_id: 'fake-coder',
        target_agent: 'Fake Coder',
      }),
      makeCtx(db, dataDir, {
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onProgress: (state, reason) => progress.push({ state, reason }),
        onStepProgress: (step) => steps.push(step),
      }),
    );
    expect(result.status).toBe('completed');
    expect(result.acceptancePassed).toBe(true);
    expect(result.summary).toContain('<external_data');
    expect(result.summary).toContain(`source="runner://fake-coder/${dispatchId}"`);
    expect(result.summary).toContain('trust="untrusted"');
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]).toMatchObject({
      path: 'out/result.md',
      title: 'out/result.md',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
    });
    const materialized = join(dataDir, 'runs', 'run_acp_ok', 'out', 'result.md');
    expect(existsSync(materialized)).toBe(true);
    expect(readFileSync(materialized, 'utf8')).toBe('# ACP 输出\n');
    expect(existsSync(join(dataDir, 'goals'))).toBe(false);

    // Dispatch carries the local-hint workspace only as a routing hint.
    const dispatch = sink!.ofType('dispatch')[0]!;
    expect(dispatch).toMatchObject({
      run_id: 'run_acp_ok',
      profile_id: 'fake-coder',
      workspace: 'D:\\work',
      timeout_ms: 5000,
    });
    expect(runtimeEvents.length).toBe(2);
    expect(progress).toEqual([{ state: 'working', reason: 'runner_progress' }]);
    const stepList = steps as Array<Record<string, unknown>>;
    expect(
      stepList.some(
        (step) =>
          typeof step['detailMd'] === 'string' && step['detailMd'].includes('<external_data'),
      ),
    ).toBe(true);
    expect(
      db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'worker.runtime.selected' ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toMatchObject({
      metadata_json: expect.stringContaining('"backend":"acp"'),
    });
    const meta = JSON.parse(
      (
        db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'worker.runtime.selected' ORDER BY rowid DESC LIMIT 1",
          )
          .get() as { metadata_json: string }
      ).metadata_json,
    ) as Record<string, unknown>;
    expect(meta).toMatchObject({
      backend: 'acp',
      reason: 'user_named',
      device_id: deviceId,
      profile_id: 'fake-coder',
    });
  });

  it('bridges red-line ACP permission requests to checkpoints and resumes the same dispatch once', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    seedRun(db, 'run_acp_perm');
    let dispatchId = '';
    let permissionRequestId = 'perm_redline_1';
    const sendPermission = (): void => {
      sink!.fromRunner({
        type: 'permission_request',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        request: {
          request_id: permissionRequestId,
          dispatch_id: dispatchId,
          title: '支付 $49.99 purchase checkout',
          prompt: '外部代理请求执行 execute (payment.purchase)',
          tool_kind: 'execute',
          tool_name: 'payment.purchase',
          risk_tier: 'high',
          red_line: true,
          red_line_reasons: ['payment'],
          command_preview: 'stripe checkout --pay 49.99',
          options: [{ option_id: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
      });
    };
    sink!.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        dispatchId = String(frame['dispatch_id']);
        sink!.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        sendPermission();
        return;
      }
      if (frame['type'] === 'permission_decision') {
        sink!.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          status: frame['decision'] === 'approved' ? 'completed' : 'cancelled',
          summary: 'after permission',
          artifacts: [],
        });
      }
    };
    const spec = makeSpec('run_acp_perm', {
      runner_device_id: deviceId,
      runner_profile_id: 'fake-coder',
    });
    const first = await backend.execute(spec, makeCtx(db, dataDir));
    expect(first.status).toBe('interrupted');
    if (first.interruption?.awaiting !== 'checkpoint') throw new Error('expected checkpoint');
    const checkpoint = first.interruption.checkpoint_request;
    expect(checkpoint.checkpoint_key).toBe('runner_permission:perm_redline_1');
    expect(checkpoint.title).toContain('外部代理请求确认');
    expect(checkpoint.prompt).toContain('红线');
    expect(checkpoint.prompt).toContain('支付');
    expect(checkpoint.evidence?.[0]?.text).toContain('红线标记：payment');
    expect(sink!.ofType('dispatch')).toHaveLength(1);

    // Re-running without a decision re-surfaces the same checkpoint, no duplicate dispatch.
    const replay = await backend.execute(spec, makeCtx(db, dataDir));
    expect(replay.status).toBe('interrupted');
    if (replay.interruption?.awaiting !== 'checkpoint') throw new Error('expected checkpoint');
    expect(replay.interruption.checkpoint_request.checkpoint_key).toBe(checkpoint.checkpoint_key);
    expect(sink!.ofType('dispatch')).toHaveLength(1);

    const markInjected = vi.fn();
    const resumed = await backend.execute(spec, {
      ...makeCtx(db, dataDir),
      resumedCheckpoints: [
        {
          id: 'cp_perm_1',
          title: checkpoint.title,
          kind: 'custom',
          checkpoint_key: checkpoint.checkpoint_key,
          status: 'approved',
          decision_comment: '仅批准这一次',
          decided_at: NOW,
        },
      ],
      markCheckpointInjected: markInjected,
    });
    expect(resumed.status).toBe('completed');
    expect(markInjected).toHaveBeenCalledWith(['cp_perm_1']);
    const decision = sink!.ofType('permission_decision')[0]!;
    expect(decision).toMatchObject({
      dispatch_id: dispatchId,
      request_id: 'perm_redline_1',
      decision: 'approved',
      comment: '仅批准这一次',
    });

    // changes_requested maps to a non-approval decision that cancels the runner task.
    seedRun(db, 'run_acp_perm2');
    permissionRequestId = 'perm_redline_2';
    const spec2 = makeSpec('run_acp_perm2', {
      runner_device_id: deviceId,
      runner_profile_id: 'fake-coder',
    });
    const first2 = await backend.execute(spec2, makeCtx(db, dataDir));
    expect(first2.status).toBe('interrupted');
    if (first2.interruption?.awaiting !== 'checkpoint') throw new Error('expected checkpoint');
    const cp2 = first2.interruption.checkpoint_request;
    const rejected = await backend.execute(spec2, {
      ...makeCtx(db, dataDir),
      resumedCheckpoints: [
        {
          id: 'cp_perm_2',
          title: cp2.title,
          kind: 'custom',
          checkpoint_key: cp2.checkpoint_key,
          status: 'changes_requested',
          decision_comment: '不要执行支付',
          decided_at: NOW,
        },
      ],
    });
    expect(rejected.status).toBe('cancelled');
    expect(sink!.ofType('permission_decision').at(-1)).toMatchObject({
      decision: 'changes_requested',
      comment: '不要执行支付',
    });
  });

  it('cancels a dispatch when the run aborts while resuming a permission checkpoint', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    const runId = 'run_acp_perm_abort';
    seedRun(db, runId);
    let dispatchId = '';
    sink!.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        dispatchId = String(frame['dispatch_id']);
        sink!.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        sink!.fromRunner({
          type: 'permission_request',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          request: {
            request_id: 'perm_abort_resume',
            dispatch_id: dispatchId,
            title: '确认写入',
            prompt: '请求写入文件',
            tool_kind: 'edit',
            risk_tier: 'medium',
            red_line: false,
            red_line_reasons: [],
            options: [],
          },
        });
      }
    };
    const spec = makeSpec(runId, {
      runner_device_id: deviceId,
      runner_profile_id: 'fake-coder',
    });
    const first = await backend.execute(spec, makeCtx(db, dataDir));
    expect(first.status).toBe('interrupted');
    if (first.interruption?.awaiting !== 'checkpoint') throw new Error('expected checkpoint');
    const checkpoint = first.interruption.checkpoint_request;
    const controller = new AbortController();
    sink!.onServerFrame = (frame) => {
      if (frame['type'] === 'permission_decision') controller.abort();
    };
    const resumed = await backend.execute(spec, {
      ...makeCtx(db, dataDir),
      abortSignal: controller.signal,
      resumedCheckpoints: [
        {
          id: 'cp_abort_resume',
          title: checkpoint.title,
          kind: 'custom',
          checkpoint_key: checkpoint.checkpoint_key,
          status: 'approved',
          decision_comment: 'ok',
          decided_at: NOW,
        },
      ],
    });
    expect(resumed.status).toBe('cancelled');
    expect(sink!.ofType('kill')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dispatch_id: dispatchId,
          reason: 'run_cancelled',
        }),
      ]),
    );
  });

  it('hashes overlong permission request ids into schema-safe checkpoint keys', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    const runId = 'run_acp_long_perm';
    seedRun(db, runId);
    const longRequestId = `perm_${'x'.repeat(115)}`;
    expect(longRequestId.length).toBeGreaterThan(80);
    let dispatchId = '';
    sink!.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        dispatchId = String(frame['dispatch_id']);
        sink!.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        sink!.fromRunner({
          type: 'permission_request',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          request: {
            request_id: longRequestId,
            dispatch_id: dispatchId,
            title: '确认',
            prompt: '请求写入文件',
            tool_kind: 'edit',
            risk_tier: 'medium',
            red_line: false,
            red_line_reasons: [],
            options: [],
          },
        });
      } else if (frame['type'] === 'permission_decision') {
        sink!.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          status: 'completed',
          summary: 'long permission ok',
          artifacts: [],
        });
      }
    };
    const spec = makeSpec(runId, {
      runner_device_id: deviceId,
      runner_profile_id: 'fake-coder',
    });
    const first = await backend.execute(spec, makeCtx(db, dataDir));
    expect(first.status).toBe('interrupted');
    if (first.interruption?.awaiting !== 'checkpoint') throw new Error('expected checkpoint');
    const key = first.interruption.checkpoint_request.checkpoint_key;
    expect(key).toBeDefined();
    expect(key!.length).toBeLessThanOrEqual(80);
    expect(key).toMatch(/^runner_permission:/);
    expect(key).not.toBe(`runner_permission:${longRequestId}`);
    const resumed = await backend.execute(spec, {
      ...makeCtx(db, dataDir),
      resumedCheckpoints: [
        {
          id: 'cp_long_perm',
          title: first.interruption.checkpoint_request.title,
          kind: 'custom',
          checkpoint_key: key,
          status: 'approved',
          decision_comment: null,
          decided_at: NOW,
        },
      ],
    });
    expect(resumed.status).toBe('completed');
    expect(sink!.ofType('permission_decision')).toEqual([
      expect.objectContaining({
        request_id: longRequestId,
        decision: 'approved',
      }),
    ]);
  });

  it('runs the full RunWorker acceptance and presentation path with the real ACP backend', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    const runId = 'run_acp_full';
    seedRun(db, runId);
    db.prepare(
      "UPDATE runs SET status = 'queued', title = '外部代理集成任务', updated_at = ? WHERE id = ?",
    ).run(NOW, runId);
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, 'task_meta', ?, ?)`,
    ).run(
      runId,
      JSON.stringify({
        runtime_backend: 'acp',
        runner_device_id: deviceId,
        runner_profile_id: 'fake-coder',
        intent: '请生成 result.md',
      }),
      NOW,
    );
    let dispatchId = '';
    sink!.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      dispatchId = String(frame['dispatch_id']);
      const artifact = artifactPayload('out/result.md', '# ACP 集成结果\n');
      sink!.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sink!.fromRunner({
        type: 'event',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        event: { kind: 'progress', state: 'working', message: '外部代理开始生成。' },
      });
      sink!.fromRunner({
        type: 'artifact_upload',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        artifact,
      });
      sink!.fromRunner({
        type: 'result',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        status: 'completed',
        summary: 'ACP task done',
        artifacts: [manifestOf(artifact)],
      });
    };
    const runtimeRegistry = new WorkerRuntimeRegistry();
    runtimeRegistry.register(backend);
    const presentations: AcceptancePresentationRequest[] = [];
    const onPresentation: AcceptancePresentationCallback = async (request) => {
      presentations.push(request);
      return {
        deliverToChat: true,
        action: request.runtimeAction,
        safeSummaryKey: request.runtimeSafeSummaryKey,
        presentationText: '外部代理任务已完成。',
        includeDeliverables: request.includeDeliverables,
      };
    };
    const worker = new RunWorker(db, new RunStore(db), {} as ModelGateway, undefined, {
      dataDir,
      workerRuntimeRegistry: runtimeRegistry,
      onPresentation,
    });
    await worker.drainQueuedRuns(5);
    const run = db
      .prepare('SELECT status, acceptance_status FROM runs WHERE id = ?')
      .get(runId) as { status: string; acceptance_status: string | null };
    expect(existsSync(join(dataDir, 'tasks', runId, 'out', 'result.md'))).toBe(true);
    expect(presentations).toHaveLength(1);
    expect(run.status).toBe('completed');
    expect(run.acceptance_status).toBe('surface_only_unverified');
    expect(presentations[0]).toMatchObject({
      runtimeAction: 'deliver',
      runtimeSafeSummaryKey: 'surface_only_unverified',
      includeDeliverables: true,
    });
    expect(presentations[0]!.handoff.artifacts.length).toBeGreaterThan(0);
    const stepRow = db
      .prepare(
        "SELECT name, capability, status FROM run_steps WHERE run_id = ? AND capability = 'external.acp' ORDER BY step_index ASC LIMIT 1",
      )
      .get(runId) as { name: string; capability: string; status: string } | undefined;
    expect(stepRow).toMatchObject({
      capability: 'external.acp',
      status: 'succeeded',
    });
  });

  it('fails closed when a permission checkpoint resumes without a live dispatch', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    seedRun(db, 'run_acp_missing');
    const result = await backend.execute(
      makeSpec('run_acp_missing', {
        runner_device_id: deviceId,
        runner_profile_id: 'fake-coder',
      }),
      {
        ...makeCtx(db, dataDir),
        resumedCheckpoints: [
          {
            id: 'cp_stale',
            title: '旧确认',
            kind: 'custom',
            checkpoint_key: 'runner_permission:perm_gone',
            status: 'approved',
            decision_comment: null,
            decided_at: NOW,
          },
        ],
      },
    );
    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('ERR_RUNNER_DISPATCH_MISSING');
    expect(sink!.ofType('dispatch')).toHaveLength(0);
  });

  it('rejects non-worker roles, mismatched backends, unknown/offline agents and unsafe workspaces', async () => {
    const { dataDir, db, backend, deviceId, sink } = setup();
    seedRun(db, 'run_acp_neg');
    const verifier = await backend.execute(
      makeSpec('run_acp_neg', {}, { agentRole: 'verifier' }),
      makeCtx(db, dataDir),
    );
    expect(verifier).toMatchObject({ status: 'failed', errorCode: 'ERR_AUTH_FORBIDDEN' });
    expect(sink!.ofType('dispatch')).toHaveLength(0);

    const mismatch = await backend.execute(
      makeSpec('run_acp_neg', { runtime_backend: 'a2a' }),
      makeCtx(db, dataDir),
    );
    expect(mismatch).toMatchObject({ status: 'failed', errorCode: 'ERR_RUNTIME_BACKEND_MISMATCH' });

    const unknown = await backend.execute(
      makeSpec('run_acp_neg', { target_agent: 'ghost-agent' }),
      makeCtx(db, dataDir),
    );
    expect(unknown).toMatchObject({ status: 'failed', errorCode: 'ERR_AGENT_NOT_FOUND' });

    const capacity = await backend.execute(
      makeSpec('run_acp_neg', { required_capabilities: ['spreadsheets'] }),
      makeCtx(db, dataDir),
    );
    expect(capacity).toMatchObject({ status: 'failed', errorCode: 'ERR_AGENT_NOT_FOUND' });

    // Offline device: pre-selected fails closed without any dispatch.
    const offline = setup({ online: false });
    seedRun(offline.db, 'run_acp_offline');
    const offlineResult = await offline.backend.execute(
      makeSpec('run_acp_offline', {
        runner_device_id: offline.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(offline.db, offline.dataDir),
    );
    expect(offlineResult).toMatchObject({ status: 'failed', errorCode: 'ERR_RUNNER_UNAVAILABLE' });

    // Unsafe run workspace symlink: artifact materialization fails closed.
    seedRun(db, 'run_acp_symws');
    const outside = mkdtempSync(join(tmpdir(), 'ailora-p5-acp-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    symlinkSync(
      outside,
      join(dataDir, 'runs', 'run_acp_symws'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    sink!.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const id = String(frame['dispatch_id']);
      const artifact = artifactPayload('result.md', 'unsafe');
      sink!.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: id,
        accepted: true,
      });
      sink!.fromRunner({
        type: 'artifact_upload',
        protocol_version: '1.0',
        dispatch_id: id,
        artifact,
      });
      sink!.fromRunner({
        type: 'result',
        protocol_version: '1.0',
        dispatch_id: id,
        status: 'completed',
        summary: 'done',
        artifacts: [manifestOf(artifact)],
      });
    };
    const unsafe = await backend.execute(
      makeSpec('run_acp_symws', {
        runner_device_id: deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(db, dataDir),
    );
    expect(unsafe.status).toBe('failed');
    expect(['ERR_SANDBOX_PATH_VIOLATION', 'ERR_RUNNER_WORKSPACE_UNSAFE']).toContain(
      unsafe.errorCode,
    );
    expect(existsSync(join(outside, 'result.md'))).toBe(false);
  });

  it('rejects ambiguous duplicate profiles across devices and respects pre-selected device id', async () => {
    const first = setup();
    const code = createRunnerPairingCode(first.db, {
      ttlSeconds: 300,
      nowMs: Date.parse(NOW),
    });
    const secondPaired = redeemRunnerPairingCode(first.db, {
      pairingCode: code.pairing_code,
      displayName: 'Second ACP Runner',
      profiles: [PROFILE],
      allowedWorkspaces: ['D:\\work'],
      capabilities: {},
      nowMs: Date.parse(NOW),
    });
    const secondSink = new ScriptedRunnerSink();
    const secondHandle = first.registry.attachConnection(secondPaired.deviceId, secondSink);
    secondSink.handle = secondHandle;
    secondHandle.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [PROFILE],
        allowed_workspaces_hint: ['D:\\work'],
        capabilities: {},
      }),
    );
    const completeOnDispatch = (targetSink: ScriptedRunnerSink) => {
      targetSink.onServerFrame = (frame) => {
        if (frame['type'] !== 'dispatch') return;
        const id = String(frame['dispatch_id']);
        targetSink.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: id,
          accepted: true,
        });
        targetSink.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: id,
          status: 'completed',
          summary: 'done',
          artifacts: [],
        });
      };
    };
    completeOnDispatch(first.sink!);
    completeOnDispatch(secondSink);

    seedRun(first.db, 'run_acp_ambig');
    const ambiguous = await first.backend.execute(
      makeSpec('run_acp_ambig', { target_agent: 'fake-coder' }),
      makeCtx(first.db, first.dataDir),
    );
    expect(ambiguous.status).toBe('failed');
    expect(ambiguous.errorCode).toBe('ERR_AGENT_NOT_FOUND');
    expect(first.sink!.ofType('dispatch')).toHaveLength(0);
    expect(secondSink.ofType('dispatch')).toHaveLength(0);

    // Explicit pre-selected device+profile routes only to that device even with a duplicate id.
    const routed = await first.backend.execute(
      makeSpec('run_acp_ambig', {
        runner_device_id: first.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(first.db, first.dataDir),
    );
    expect(routed.status).toBe('completed');
    expect(first.sink!.ofType('dispatch')).toHaveLength(1);
    expect(secondSink.ofType('dispatch')).toHaveLength(0);
  });
});
