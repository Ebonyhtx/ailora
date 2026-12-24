import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfileCard, RunnerPermissionContext } from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  buildApprovalAutonomyOffers,
} from '../approval/index.js';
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

function setup(
  options: {
    online?: boolean;
    profile?: AgentProfileCard;
    allowedWorkspaces?: string[];
    deviceName?: string;
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ailora-p5-acp-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const profile = options.profile ?? PROFILE;
  const allowedWorkspaces = options.allowedWorkspaces ?? ['D:\\work'];
  const code = createRunnerPairingCode(db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
  const paired = redeemRunnerPairingCode(db, {
    pairingCode: code.pairing_code,
    displayName: options.deviceName ?? 'ACP Runner',
    profiles: [profile],
    allowedWorkspaces,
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
        allowed_workspaces_hint: allowedWorkspaces,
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

function runnerPermissionFrame(
  dispatchId: string,
  requestId: string,
  context: RunnerPermissionContext,
  overrides: Record<string, unknown> = {},
): Frame {
  const riskTier =
    context.capability === 'payment' ||
    context.capability === 'hard_delete' ||
    context.capability === 'external_send' ||
    context.capability === 'credential'
      ? 'high'
      : context.capability === 'file_read'
        ? 'low'
        : 'medium';
  return {
    type: 'permission_request',
    protocol_version: '1.0',
    dispatch_id: dispatchId,
    request: {
      request_id: requestId,
      dispatch_id: dispatchId,
      title: '外部代理请求执行操作',
      prompt: '外部代理请求权限',
      tool_kind:
        context.capability === 'file_read'
          ? 'read'
          : context.capability === 'file_write'
            ? 'edit'
            : 'execute',
      risk_tier: riskTier,
      red_line: riskTier === 'high',
      red_line_reasons: riskTier === 'high' ? [context.capability] : [],
      context,
      options: [{ option_id: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      ...overrides,
    },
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

  it('fails closed when a structured runner approval resumes after its live dispatch is gone', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-stale-approval-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: 'Owner Runner' });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_stale_approval');
    const sinkA = h.sink!;
    let dispatchId = '';
    sinkA.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      dispatchId = String(frame['dispatch_id']);
      sinkA.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sinkA.fromRunner(
        runnerPermissionFrame(dispatchId, 'perm_p3_stale_approval', {
          workspace_path: workspace,
          capability: 'file_write',
          target_summary: '写入 src/a.ts',
          paths: ['src/a.ts'],
          outside_workspace: false,
        }),
      );
    };
    const spec = makeSpec('run_p3_stale_approval');
    const first = await h.backend.execute(spec, makeCtx(h.db, h.dataDir, { approvalGate: gate }));
    expect(first.status).toBe('interrupted');
    if (first.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    const req = first.interruption.approval_request;
    expect(req.detail).toMatchObject({
      runner_device_id: h.deviceId,
      runner_profile_id: 'fake-coder',
      runner_dispatch_id: dispatchId,
      runner_permission_request_id: 'perm_p3_stale_approval',
      workspace_path: workspace,
    });

    const approvalNow = Date.now();
    h.db
      .prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_p3_stale', 'Test Device', 'web', 'pub', 'hash_dev_p3_stale', ?, ?)`,
      )
      .run(NOW, NOW);
    const pending = gate.createPendingApproval({
      runId: 'run_p3_stale_approval',
      cardMessageId: 'msg_p3_stale_approval',
      connector: req.connector,
      destination: req.destination,
      useCase: req.use_case,
      impactSummary: req.impact_summary,
      riskTier: req.risk_tier,
      scope: 'once',
      ...(req.detail ? { actionContext: { ...req.detail } } : {}),
      nowMs: approvalNow,
    });
    gate.decideApproval(
      pending.id,
      { decision: 'approve', decided_by_device_id: 'dev_p3_stale' },
      { nowMs: approvalNow + 1000 },
    );
    expect(gate.getById(pending.id)?.status).toBe('approved');

    // A fresh registry has no live dispatch. Both the original device and a later eligible
    // device with an active grant are online; neither may receive a fresh dispatch.
    const freshRegistry = new RunnerRegistry({
      db: h.db,
      dataDir: h.dataDir,
      reconnectGraceMs: 5000,
      now: () => Date.parse(NOW),
    });
    cleanups.push(() => freshRegistry.shutdown());
    const sinkA2 = new ScriptedRunnerSink();
    const handleA2 = freshRegistry.attachConnection(h.deviceId, sinkA2);
    sinkA2.handle = handleA2;
    handleA2.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [profile],
        allowed_workspaces_hint: [workspace],
        capabilities: {},
      }),
    );
    const code = createRunnerPairingCode(h.db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
    const pairedB = redeemRunnerPairingCode(h.db, {
      pairingCode: code.pairing_code,
      displayName: 'Other Runner',
      profiles: [profile],
      allowedWorkspaces: [workspace],
      capabilities: {},
      nowMs: Date.parse(NOW),
    });
    const deviceB = 'rnr_0';
    h.db.prepare('UPDATE runner_devices SET id = ? WHERE id = ?').run(deviceB, pairedB.deviceId);
    const sinkB = new ScriptedRunnerSink();
    const handleB = freshRegistry.attachConnection(deviceB, sinkB);
    sinkB.handle = handleB;
    handleB.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [profile],
        allowed_workspaces_hint: [workspace],
        capabilities: {},
      }),
    );
    sinkB.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        const id = String(frame['dispatch_id']);
        sinkB.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: id,
          accepted: true,
        });
        sinkB.fromRunner(
          runnerPermissionFrame(id, 'perm_p3_stale_b', {
            workspace_path: workspace,
            capability: 'file_write',
            target_summary: '写入 src/a.ts',
            paths: ['src/a.ts'],
            outside_workspace: false,
          }),
        );
      } else if (frame['type'] === 'permission_decision') {
        sinkB.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: String(frame['dispatch_id']),
          status: 'completed',
          summary: 'after permission',
          artifacts: [],
        });
      }
    };
    const grantB = new AutonomyGrantStore(h.db).createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: deviceB,
          workspace_path: workspace,
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_stale_b',
      nowMs: approvalNow + 1500,
    }).grant;

    const freshBackend = new AcpWorkerBackend({ registry: freshRegistry });
    const resumed = await freshBackend.execute(spec, {
      ...makeCtx(h.db, h.dataDir, { approvalGate: gate }),
      resumedApprovals: [
        {
          connector: req.connector,
          destination: req.destination,
          use_case: req.use_case,
          scope: 'once',
        },
      ],
    });
    expect(resumed.status).toBe('failed');
    expect(resumed.errorCode).toBe('ERR_RUNNER_DISPATCH_MISSING');
    expect(sinkA2.ofType('dispatch')).toHaveLength(0);
    expect(sinkB.ofType('dispatch')).toHaveLength(0);
    expect(sinkB.ofType('permission_decision')).toHaveLength(0);
    expect(new AutonomyGrantStore(h.db).getById(grantB.id)?.used_count).toBe(0);
    expect(gate.getById(pending.id)?.consumed_at).toBeNull();
  });

  it('binds structured runner approvals to the exact runner permission request id', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-approval-binding-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: 'Binding Runner' });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_approval_binding');
    const sink = h.sink!;
    let dispatchId = '';
    sink.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        dispatchId = String(frame['dispatch_id']);
        sink.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        sink.fromRunner(
          runnerPermissionFrame(dispatchId, 'perm_p3_binding_current', {
            workspace_path: workspace,
            capability: 'file_write',
            target_summary: '写入 src/a.ts',
            paths: ['src/a.ts'],
            outside_workspace: false,
          }),
        );
      } else if (frame['type'] === 'permission_decision') {
        sink.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: String(frame['dispatch_id']),
          status: frame['decision'] === 'approved' ? 'completed' : 'cancelled',
          summary: 'after permission',
          artifacts: [],
        });
      }
    };
    const spec = makeSpec('run_p3_approval_binding');
    const first = await h.backend.execute(spec, makeCtx(h.db, h.dataDir, { approvalGate: gate }));
    expect(first.status).toBe('interrupted');
    if (first.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    const req = first.interruption.approval_request;

    const approvalNow = Date.now();
    h.db
      .prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_p3_binding', 'Test Device', 'web', 'pub', 'hash_dev_p3_binding', ?, ?)`,
      )
      .run(NOW, NOW);
    const stale = gate.createPendingApproval({
      runId: 'run_p3_approval_binding',
      cardMessageId: 'msg_p3_approval_binding_stale',
      connector: req.connector,
      destination: req.destination,
      useCase: req.use_case,
      impactSummary: req.impact_summary,
      riskTier: req.risk_tier,
      scope: 'once',
      actionContext: {
        ...(req.detail ?? {}),
        runner_permission_request_id: 'perm_p3_binding_other',
        relative_path: 'src/b.ts',
        required_paths: ['src/b.ts'],
      },
      nowMs: approvalNow,
    });
    gate.decideApproval(
      stale.id,
      { decision: 'approve', decided_by_device_id: 'dev_p3_binding' },
      { nowMs: approvalNow + 1000 },
    );
    expect(gate.getById(stale.id)?.status).toBe('approved');

    const second = await h.backend.execute(spec, {
      ...makeCtx(h.db, h.dataDir, { approvalGate: gate }),
      resumedApprovals: [
        {
          connector: req.connector,
          destination: req.destination,
          use_case: req.use_case,
          scope: 'once',
        },
      ],
    });
    expect(second.status).toBe('interrupted');
    expect(second.interruption?.awaiting).toBe('approval');
    expect(gate.getById(stale.id)?.consumed_at).toBeNull();
    expect(sink.ofType('permission_decision')).toHaveLength(0);
  });

  it('cancels a pre-aborted pending permission resume without consuming a grant or auto-approval audit', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-preabort-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: 'Owner Runner' });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_preabort');
    const sinkA = h.sink!;
    let dispatchId = '';
    sinkA.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      dispatchId = String(frame['dispatch_id']);
      sinkA.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sinkA.fromRunner(
        runnerPermissionFrame(dispatchId, 'perm_p3_preabort', {
          workspace_path: workspace,
          capability: 'file_write',
          target_summary: '写入 src/a.ts',
          paths: ['src/a.ts'],
          outside_workspace: false,
        }),
      );
    };
    const spec = makeSpec('run_p3_preabort', {
      runner_device_id: h.deviceId,
      runner_profile_id: 'fake-coder',
    });
    const first = await h.backend.execute(spec, makeCtx(h.db, h.dataDir, { approvalGate: gate }));
    expect(first.status).toBe('interrupted');
    expect(first.interruption?.awaiting).toBe('approval');
    const store = new AutonomyGrantStore(h.db);
    const grant = store.createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: h.deviceId,
          workspace_path: workspace,
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_preabort',
      nowMs: Date.now(),
    }).grant;
    const controller = new AbortController();
    controller.abort();
    const resumed = await h.backend.execute(
      spec,
      makeCtx(h.db, h.dataDir, { approvalGate: gate, abortSignal: controller.signal }),
    );
    expect(resumed.status).toBe('cancelled');
    expect(sinkA.ofType('permission_decision')).toHaveLength(0);
    expect(sinkA.ofType('kill')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dispatch_id: dispatchId,
          reason: 'run_cancelled',
        }),
      ]),
    );
    expect(store.getById(grant.id)?.used_count).toBe(0);
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'runner.permission.auto_approved' AND target_ref = ?",
        )
        .get('run_p3_preabort'),
    ).toEqual({ cnt: 0 });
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

    // Dispatch workspace hints must be exact canonical allowed roots (never subdirectories or
    // paths outside the device allowlist), and rejected selections emit no dispatch frame.
    for (const badWorkspace of ['D:\\work\\parts', 'D:\\other', 'D:\\work\\']) {
      const rejectedWorkspace = await first.backend.execute(
        makeSpec('run_acp_ambig', {
          runner_device_id: first.deviceId,
          runner_profile_id: 'fake-coder',
          runner_workspace: badWorkspace,
        }),
        makeCtx(first.db, first.dataDir),
      );
      expect(rejectedWorkspace.status, badWorkspace).toBe('failed');
      expect(rejectedWorkspace.errorCode, badWorkspace).toBe('ERR_RUNNER_WORKSPACE_UNSAFE');
    }
    expect(first.sink!.ofType('dispatch')).toHaveLength(1);
    expect(secondSink.ofType('dispatch')).toHaveLength(0);
  });

  it('uses a canonical workspace_hint as the selected workspace and rejects unsafe hints', async () => {
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: ['D:\\work', 'D:\\work-two'],
      default_workspace: 'D:\\work',
    };
    const h = setup({
      profile,
      allowedWorkspaces: ['D:\\work', 'D:\\work-two'],
      deviceName: 'Hint Runner',
    });
    const sink = h.sink!;
    sink.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const id = String(frame['dispatch_id']);
      sink.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: id,
        accepted: true,
      });
      sink.fromRunner({
        type: 'result',
        protocol_version: '1.0',
        dispatch_id: id,
        status: 'completed',
        summary: 'done',
        artifacts: [],
      });
    };
    seedRun(h.db, 'run_p3_hint');
    for (const badHint of ['D:\\work\\parts', 'D:\\work\\', 'relative/work', 'D:\\other']) {
      const rejected = await h.backend.execute(
        makeSpec('run_p3_hint', { workspace_hint: badHint }),
        makeCtx(h.db, h.dataDir),
      );
      expect(rejected.status, badHint).toBe('failed');
      expect(rejected.errorCode, badHint).toBe('ERR_RUNNER_WORKSPACE_UNSAFE');
    }
    expect(sink.ofType('dispatch')).toHaveLength(0);

    const pinnedWithBadHint = await h.backend.execute(
      makeSpec('run_p3_hint', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
        workspace_hint: 'D:\\work\\parts',
      }),
      makeCtx(h.db, h.dataDir),
    );
    expect(pinnedWithBadHint.status).toBe('failed');
    expect(pinnedWithBadHint.errorCode).toBe('ERR_RUNNER_WORKSPACE_UNSAFE');
    const conflictingHints = await h.backend.execute(
      makeSpec('run_p3_hint', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
        runner_workspace: 'D:\\work',
        workspace_hint: 'D:\\work-two',
      }),
      makeCtx(h.db, h.dataDir),
    );
    expect(conflictingHints.status).toBe('failed');
    expect(conflictingHints.errorCode).toBe('ERR_CONFLICT');
    expect(sink.ofType('dispatch')).toHaveLength(0);

    seedRun(h.db, 'run_p3_hint_pinned');
    const pinnedWithHint = await h.backend.execute(
      makeSpec('run_p3_hint_pinned', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
        workspace_hint: 'D:\\work-two',
      }),
      makeCtx(h.db, h.dataDir),
    );
    expect(pinnedWithHint.status).toBe('completed');
    expect(sink.ofType('dispatch')[0]).toMatchObject({ workspace: 'D:\\work-two' });

    sink.frames.length = 0;
    seedRun(h.db, 'run_p3_hint_auto');
    const selected = await h.backend.execute(
      makeSpec('run_p3_hint_auto', { workspace_hint: 'D:\\work-two' }),
      makeCtx(h.db, h.dataDir),
    );
    expect(selected.status).toBe('completed');
    expect(sink.ofType('dispatch')[0]).toMatchObject({ workspace: 'D:\\work-two' });
  });

  it('auto-approves structured runner project requests with a matching grant, audits, and falls back after revoke', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-grant-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const workspaceLeaf = workspace.split(/[\\/]/).filter(Boolean).at(-1)!;
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: '书房笔记本' });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_grant');
    const store = new AutonomyGrantStore(h.db);
    const grant = store.createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: h.deviceId,
          workspace_path: workspace,
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_grant',
      nowMs: Date.parse(NOW),
    }).grant;
    const sink = h.sink!;
    let permissionSeq = 0;
    sink.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        const dispatchId = String(frame['dispatch_id']);
        sink.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        permissionSeq += 1;
        sink.fromRunner(
          runnerPermissionFrame(dispatchId, `perm_p3_grant_${permissionSeq}`, {
            workspace_path: workspace,
            capability: 'file_write',
            target_summary: '写入 src/a.ts',
            paths: ['src/a.ts'],
            outside_workspace: false,
          }),
        );
        return;
      }
      if (frame['type'] === 'permission_decision') {
        sink.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: String(frame['dispatch_id']),
          status: frame['decision'] === 'approved' ? 'completed' : 'cancelled',
          summary: 'after permission',
          artifacts: [],
        });
      }
    };
    const result = await h.backend.execute(
      makeSpec('run_p3_grant', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(result.status).toBe('completed');
    expect(sink.ofType('permission_decision')[0]).toMatchObject({
      decision: 'approved',
      decision_source: 'grant',
    });
    expect(store.getById(grant.id)?.used_count).toBe(1);
    const autoApprovedRow = h.db
      .prepare(
        "SELECT metadata_json FROM audit_logs WHERE action = 'runner.permission.auto_approved' AND target_ref = 'run_p3_grant'",
      )
      .get() as { metadata_json: string } | undefined;
    expect(autoApprovedRow).toBeTruthy();
    expect(JSON.parse(autoApprovedRow!.metadata_json)).toMatchObject({
      backend: 'acp',
      run_id: 'run_p3_grant',
      device_id: h.deviceId,
      workspace_path: workspace,
      capability: 'file_write',
      use_case: 'runner_file_write',
      paths: ['src/a.ts'],
      grant_id: grant.id,
    });
    const autoAllowedRow = h.db
      .prepare(
        "SELECT metadata_json FROM audit_logs WHERE action = 'permission.auto_allowed' AND target_ref = ?",
      )
      .get(grant.id) as { metadata_json: string };
    expect(JSON.parse(autoAllowedRow.metadata_json)).toMatchObject({
      grant_id: grant.id,
      run_id: 'run_p3_grant',
      use_case: 'runner_file_write',
    });

    // Revoking the grant makes later structured requests fall back to the approval path.
    h.db
      .prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_p3', 'Test Device', 'web', 'pub', 'hash_dev_p3', ?, ?)`,
      )
      .run(NOW, NOW);
    store.revoke(grant.id, 'dev_p3', Date.parse(NOW) + 1000);
    seedRun(h.db, 'run_p3_revoked');
    sink.frames.length = 0;
    const revoked = await h.backend.execute(
      makeSpec('run_p3_revoked', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(revoked.status).toBe('interrupted');
    expect(revoked.interruption?.awaiting).toBe('approval');
    if (revoked.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    expect(revoked.interruption.approval_request.impact_summary).toContain(
      `项目：${workspaceLeaf}（设备 书房笔记本）`,
    );
    expect(revoked.interruption.approval_request.detail).toMatchObject({
      runner_device_id: h.deviceId,
      workspace_path: workspace,
      relative_path: 'src/a.ts',
      required_paths: ['src/a.ts'],
    });
    expect(sink.ofType('permission_decision')).toHaveLength(0);
  });

  it('binds a pending runner permission to the dispatch-owning device even when another eligible device appears', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-owner-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({
      profile,
      allowedWorkspaces: [workspace],
      deviceName: 'Owner Runner',
    });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_owner_bind');
    const sinkA = h.sink!;
    sinkA.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const dispatchId = String(frame['dispatch_id']);
      sinkA.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sinkA.fromRunner(
        runnerPermissionFrame(dispatchId, 'perm_p3_owner_bind', {
          workspace_path: workspace,
          capability: 'file_write',
          target_summary: '写入 src/a.ts',
          paths: ['src/a.ts'],
          outside_workspace: false,
        }),
      );
    };
    const spec = makeSpec('run_p3_owner_bind');
    const first = await h.backend.execute(spec, makeCtx(h.db, h.dataDir, { approvalGate: gate }));
    expect(first.status).toBe('interrupted');
    expect(first.interruption?.awaiting).toBe('approval');
    expect(sinkA.ofType('dispatch')).toHaveLength(1);

    // A second eligible device appears later with a lexicographically earlier device id and an
    // active grant for the same workspace. It must not authorize or receive the pending request.
    const code = createRunnerPairingCode(h.db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
    const pairedB = redeemRunnerPairingCode(h.db, {
      pairingCode: code.pairing_code,
      displayName: 'Other Runner',
      profiles: [profile],
      allowedWorkspaces: [workspace],
      capabilities: {},
      nowMs: Date.parse(NOW),
    });
    const deviceB = 'rnr_0';
    h.db.prepare('UPDATE runner_devices SET id = ? WHERE id = ?').run(deviceB, pairedB.deviceId);
    const sinkB = new ScriptedRunnerSink();
    const handleB = h.registry.attachConnection(deviceB, sinkB);
    sinkB.handle = handleB;
    handleB.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [profile],
        allowed_workspaces_hint: [workspace],
        capabilities: {},
      }),
    );
    const store = new AutonomyGrantStore(h.db);
    const grantB = store.createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: deviceB,
          workspace_path: workspace,
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_owner_bind_b',
      nowMs: Date.parse(NOW),
    }).grant;

    const resumed = await h.backend.execute(spec, makeCtx(h.db, h.dataDir, { approvalGate: gate }));
    expect(resumed.status).toBe('interrupted');
    expect(resumed.interruption?.awaiting).toBe('approval');
    if (resumed.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    expect(resumed.interruption.approval_request.detail).toMatchObject({
      runner_device_id: h.deviceId,
      workspace_path: workspace,
      relative_path: 'src/a.ts',
    });
    expect(store.getById(grantB.id)?.used_count).toBe(0);
    expect(sinkA.ofType('permission_decision')).toHaveLength(0);
    expect(sinkB.ofType('dispatch')).toHaveLength(0);
    expect(sinkB.ofType('permission_decision')).toHaveLength(0);

    // Explicit metadata that contradicts the dispatch owner also fails closed without deciding.
    const pinnedMismatch = await h.backend.execute(
      makeSpec('run_p3_owner_bind', {
        runner_device_id: deviceB,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(pinnedMismatch.status).toBe('failed');
    expect(pinnedMismatch.errorCode).toBe('ERR_CONFLICT');
    expect(store.getById(grantB.id)?.used_count).toBe(0);
    expect(sinkA.ofType('permission_decision')).toHaveLength(0);
  });

  it('asks with an offer for a different allowlisted runner workspace instead of denying across grants', async () => {
    const workspaceA = mkdtempSync(join(tmpdir(), 'ailora-p3-ws-a-'));
    const workspaceB = mkdtempSync(join(tmpdir(), 'ailora-p3-ws-b-'));
    cleanups.push(() => rmSync(workspaceA, { recursive: true, force: true }));
    cleanups.push(() => rmSync(workspaceB, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspaceA, workspaceB],
      default_workspace: workspaceA,
    };
    const h = setup({
      profile,
      allowedWorkspaces: [workspaceA, workspaceB],
      deviceName: '书房笔记本',
    });
    const gate = new ApprovalGate(h.db);
    seedRun(h.db, 'run_p3_other_ws');
    const store = new AutonomyGrantStore(h.db);
    const grant = store.createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: h.deviceId,
          workspace_path: workspaceA,
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_other_ws_grant',
      nowMs: Date.parse(NOW),
    }).grant;
    const sink = h.sink!;
    sink.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const dispatchId = String(frame['dispatch_id']);
      sink.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      sink.fromRunner(
        runnerPermissionFrame(dispatchId, 'perm_p3_other_ws', {
          workspace_path: workspaceB,
          capability: 'file_write',
          target_summary: '写入 src/a.ts',
          paths: ['src/a.ts'],
          outside_workspace: false,
        }),
      );
    };
    const result = await h.backend.execute(
      makeSpec('run_p3_other_ws', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
        runner_workspace: workspaceB,
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(result.status).toBe('interrupted');
    expect(result.interruption?.awaiting).toBe('approval');
    if (result.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    const req = result.interruption.approval_request;
    expect(req.detail).toMatchObject({
      runner_device_id: h.deviceId,
      workspace_path: workspaceB,
      relative_path: 'src/a.ts',
      required_paths: ['src/a.ts'],
    });
    const offers = buildApprovalAutonomyOffers(h.db, {
      connector: req.connector,
      destination: req.destination,
      use_case: req.use_case,
      risk_tier: req.risk_tier,
      run_id: 'run_p3_other_ws',
      ...(req.detail ? { detail: req.detail } : {}),
    });
    expect(offers).toHaveLength(1);
    expect(offers[0]?.grant.kind).toBe('project');
    if (offers[0]?.grant.kind === 'project') {
      expect(offers[0].grant.scope).toMatchObject({
        target_kind: 'runner_workspace',
        runner_device_id: h.deviceId,
        workspace_path: workspaceB,
      });
    }
    expect(store.getById(grant.id)?.used_count).toBe(0);
    expect(sink.ofType('permission_decision')).toHaveLength(0);
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_other_ws'",
        )
        .get(),
    ).toEqual({ cnt: 0 });
  });

  it('uses server approval cards and runner project offers for structured requests without a grant', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-offer-ws-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const workspaceLeaf = workspace.split(/[\\/]/).filter(Boolean).at(-1)!;
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: '书房笔记本' });
    const gate = new ApprovalGate(h.db);
    h.db
      .prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_p3', 'Test Device', 'web', 'pub', 'hash_dev_p3', ?, ?)`,
      )
      .run(NOW, NOW);
    const sink = h.sink!;
    const approvalNow = Date.now();
    let permissionSeq = 0;
    sink.onServerFrame = (frame) => {
      if (frame['type'] === 'dispatch') {
        const dispatchId = String(frame['dispatch_id']);
        sink.fromRunner({
          type: 'dispatch_ack',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          accepted: true,
        });
        permissionSeq += 1;
        sink.fromRunner(
          runnerPermissionFrame(dispatchId, `perm_p3_offer_${permissionSeq}`, {
            workspace_path: workspace,
            capability: 'file_write',
            target_summary: '写入 src/a.ts',
            paths: ['src/a.ts'],
            outside_workspace: false,
          }),
        );
        return;
      }
      if (frame['type'] === 'permission_decision') {
        sink.fromRunner({
          type: 'result',
          protocol_version: '1.0',
          dispatch_id: String(frame['dispatch_id']),
          status: frame['decision'] === 'approved' ? 'completed' : 'cancelled',
          summary: 'after permission',
          artifacts: [],
        });
      }
    };

    // 1) Explicit once approval consumes the approval and resumes the runner as a user decision.
    seedRun(h.db, 'run_p3_once');
    const specOnce = makeSpec('run_p3_once', {
      runner_device_id: h.deviceId,
      runner_profile_id: 'fake-coder',
    });
    const firstOnce = await h.backend.execute(
      specOnce,
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(firstOnce.status).toBe('interrupted');
    if (firstOnce.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    const reqOnce = firstOnce.interruption.approval_request;
    expect(reqOnce.impact_summary).toContain(`项目：${workspaceLeaf}（设备 书房笔记本）`);
    expect(reqOnce.connector).toBe('sandbox');
    expect(reqOnce.use_case).toBe('runner_file_write');
    expect(reqOnce.destination).toMatch(/^runner:/);
    expect(reqOnce.destination.length).toBeLessThanOrEqual(256);
    const offers = buildApprovalAutonomyOffers(h.db, {
      connector: reqOnce.connector,
      destination: reqOnce.destination,
      use_case: reqOnce.use_case,
      risk_tier: reqOnce.risk_tier,
      run_id: 'run_p3_once',
      ...(reqOnce.detail ? { detail: reqOnce.detail } : {}),
    });
    expect(offers).toHaveLength(1);
    const offer = offers[0]!;
    expect(offer.kind).toBe('project');
    expect(offer.grant.kind).toBe('project');
    if (offer.grant.kind === 'project') {
      expect(offer.grant.scope).toEqual({
        target_kind: 'runner_workspace',
        runner_device_id: h.deviceId,
        workspace_path: workspace,
      });
    }
    expect((offer.details_zh ?? []).join(' ')).toContain(
      `项目：${workspaceLeaf}（设备 书房笔记本）`,
    );
    expect(
      [
        offer.title_zh,
        offer.title_en,
        offer.description_zh,
        offer.description_en,
        ...(offer.details_zh ?? []),
        ...(offer.details_en ?? []),
        ...(offer.risk_note_zh ? [offer.risk_note_zh] : []),
        ...(offer.risk_note_en ? [offer.risk_note_en] : []),
      ].join(' '),
    ).not.toContain(h.deviceId);
    const pendingOnce = gate.createPendingApproval({
      runId: 'run_p3_once',
      cardMessageId: 'msg_p3_once',
      connector: reqOnce.connector,
      destination: reqOnce.destination,
      useCase: reqOnce.use_case,
      impactSummary: reqOnce.impact_summary,
      riskTier: reqOnce.risk_tier,
      scope: 'once',
      autonomyOffers: offers,
      ...(reqOnce.detail ? { actionContext: { ...reqOnce.detail } } : {}),
      nowMs: approvalNow,
    });
    gate.decideApproval(
      pendingOnce.id,
      { decision: 'approve', decided_by_device_id: 'dev_p3' },
      { nowMs: approvalNow + 1000 },
    );
    const resumedOnce = await h.backend.execute(specOnce, {
      ...makeCtx(h.db, h.dataDir, { approvalGate: gate }),
      resumedApprovals: [
        {
          connector: reqOnce.connector,
          destination: reqOnce.destination,
          use_case: reqOnce.use_case,
          scope: 'once',
        },
      ],
    });
    expect(resumedOnce.status).toBe('completed');
    const userDecisionFrame = sink.ofType('permission_decision').at(-1);
    expect(userDecisionFrame).toMatchObject({ decision: 'approved' });
    expect(userDecisionFrame).not.toHaveProperty('decision_source');
    expect(
      (
        h.db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(pendingOnce.id) as {
          consumed_at: string | null;
        }
      ).consumed_at,
    ).toBeTruthy();
    expect(h.db.prepare('SELECT COUNT(*) AS cnt FROM autonomy_grants').get()).toEqual({ cnt: 0 });

    // 2) Choosing the offer creates the runner-workspace grant and resumes as a grant decision.
    seedRun(h.db, 'run_p3_offer');
    sink.frames.length = 0;
    const specOffer = makeSpec('run_p3_offer', {
      runner_device_id: h.deviceId,
      runner_profile_id: 'fake-coder',
    });
    const firstOffer = await h.backend.execute(
      specOffer,
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(firstOffer.status).toBe('interrupted');
    if (firstOffer.interruption?.awaiting !== 'approval') throw new Error('expected approval');
    const reqOffer = firstOffer.interruption.approval_request;
    const offerList = buildApprovalAutonomyOffers(h.db, {
      connector: reqOffer.connector,
      destination: reqOffer.destination,
      use_case: reqOffer.use_case,
      risk_tier: reqOffer.risk_tier,
      run_id: 'run_p3_offer',
      ...(reqOffer.detail ? { detail: reqOffer.detail } : {}),
    });
    const pendingOffer = gate.createPendingApproval({
      runId: 'run_p3_offer',
      cardMessageId: 'msg_p3_offer',
      connector: reqOffer.connector,
      destination: reqOffer.destination,
      useCase: reqOffer.use_case,
      impactSummary: reqOffer.impact_summary,
      riskTier: reqOffer.risk_tier,
      scope: 'once',
      autonomyOffers: offerList,
      ...(reqOffer.detail ? { actionContext: { ...reqOffer.detail } } : {}),
      nowMs: approvalNow,
    });
    gate.decideApproval(
      pendingOffer.id,
      {
        decision: 'approve',
        decided_by_device_id: 'dev_p3',
        remember_offer_id: offerList[0]!.offer_id,
      },
      { nowMs: approvalNow + 1000 },
    );
    const resumedOffer = await h.backend.execute(specOffer, {
      ...makeCtx(h.db, h.dataDir, { approvalGate: gate }),
      resumedApprovals: [
        {
          connector: reqOffer.connector,
          destination: reqOffer.destination,
          use_case: reqOffer.use_case,
          scope: 'once',
        },
      ],
    });
    expect(resumedOffer.status).toBe('completed');
    expect(sink.ofType('permission_decision').at(-1)).toMatchObject({
      decision: 'approved',
      decision_source: 'grant',
    });
    const grants = new AutonomyGrantStore(h.db).listActive(approvalNow + 2000);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      kind: 'project',
      scope: {
        target_kind: 'runner_workspace',
        runner_device_id: h.deviceId,
        workspace_path: workspace,
      },
      used_count: 1,
    });
  });

  it('deterministically denies out-of-scope/mismatched structured requests and checkpoints protected or ask-mode requests', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ailora-p3-deny-ws-'));
    const forbiddenWorkspace = mkdtempSync(join(tmpdir(), 'ailora-p3-forbidden-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    cleanups.push(() => rmSync(forbiddenWorkspace, { recursive: true, force: true }));
    const profile: AgentProfileCard = {
      ...PROFILE,
      allowed_workspaces: [workspace],
      default_workspace: workspace,
    };
    const h = setup({ profile, allowedWorkspaces: [workspace], deviceName: '书房笔记本' });
    const gate = new ApprovalGate(h.db);
    const store = new AutonomyGrantStore(h.db);
    const grant = store.createGrant({
      spec: {
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: h.deviceId,
          workspace_path: workspace,
        },
        constraints: { allowed_subpaths: ['src'] },
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_p3_subpath',
      nowMs: Date.parse(NOW),
    }).grant;
    const sink = h.sink!;
    let seq = 0;
    const runDenied = async (
      runId: string,
      context: RunnerPermissionContext,
      afterRejectStatus: 'cancelled' | 'failed' = 'cancelled',
    ) => {
      seedRun(h.db, runId);
      sink.frames.length = 0;
      sink.onServerFrame = (frame) => {
        if (frame['type'] === 'dispatch') {
          const dispatchId = String(frame['dispatch_id']);
          sink.fromRunner({
            type: 'dispatch_ack',
            protocol_version: '1.0',
            dispatch_id: dispatchId,
            accepted: true,
          });
          seq += 1;
          sink.fromRunner(runnerPermissionFrame(dispatchId, `perm_p3_${runId}_${seq}`, context));
          return;
        }
        if (frame['type'] === 'permission_decision') {
          sink.fromRunner({
            type: 'result',
            protocol_version: '1.0',
            dispatch_id: String(frame['dispatch_id']),
            status: frame['decision'] === 'approved' ? 'completed' : afterRejectStatus,
            summary: 'after permission',
            artifacts: [],
          });
        }
      };
      const result = await h.backend.execute(
        makeSpec(runId, {
          runner_device_id: h.deviceId,
          runner_profile_id: 'fake-coder',
        }),
        makeCtx(h.db, h.dataDir, { approvalGate: gate }),
      );
      return { result, decisions: sink.ofType('permission_decision') };
    };

    const pathDenied = await runDenied(
      'run_p3_deny_path',
      {
        workspace_path: workspace,
        capability: 'file_write',
        target_summary: '写入 docs/a.md',
        paths: ['docs/a.md'],
        outside_workspace: false,
      },
      'failed',
    );
    expect(pathDenied.result).toMatchObject({
      status: 'failed',
      errorCode: 'ERR_POLICY_DENIED',
    });
    expect(pathDenied.decisions[0]).toMatchObject({ decision: 'rejected' });
    expect(store.getById(grant.id)?.used_count).toBe(0);
    const pathAudit = h.db
      .prepare(
        "SELECT metadata_json FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_deny_path'",
      )
      .get() as { metadata_json: string } | undefined;
    expect(pathAudit).toBeTruthy();
    expect(JSON.parse(pathAudit!.metadata_json)).toMatchObject({
      reason_code: 'project_path_out_of_scope',
      policy: 'autonomy_grant_scope',
      grant_id: grant.id,
      backend: 'acp',
      device_id: h.deviceId,
      profile_id: 'fake-coder',
      capability: 'file_write',
      use_case: 'runner_file_write',
      paths: ['docs/a.md'],
    });
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_deny_path'",
        )
        .get(),
    ).toEqual({ cnt: 1 });
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'runner.permission.denied' AND target_ref = 'run_p3_deny_path'",
        )
        .get(),
    ).toEqual({ cnt: 0 });

    // 32 paths where one escapes the granted subpath must deny the whole request once.
    const multiPathContext: RunnerPermissionContext = {
      workspace_path: workspace,
      capability: 'file_write',
      target_summary: '写入多个文件',
      paths: [...Array.from({ length: 31 }, (_, idx) => `src/f${idx}.ts`), 'docs/escape.md'],
      outside_workspace: false,
    };
    const multiPathDenied = await runDenied('run_p3_deny_multi', multiPathContext);
    expect(multiPathDenied.result).toMatchObject({
      status: 'failed',
      errorCode: 'ERR_POLICY_DENIED',
    });
    expect(multiPathDenied.decisions[0]).toMatchObject({ decision: 'rejected' });
    expect(store.getById(grant.id)?.used_count).toBe(0);
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_deny_multi'",
        )
        .get(),
    ).toEqual({ cnt: 1 });

    // Structured read/write requests without concrete paths are checkpoint-only at validation.
    const emptyRead = await runDenied('run_p3_empty_read', {
      workspace_path: workspace,
      capability: 'file_read',
      target_summary: '读取未知路径',
      paths: [],
      outside_workspace: false,
    });
    expect(emptyRead.result.status).toBe('interrupted');
    expect(emptyRead.result.interruption?.awaiting).toBe('checkpoint');
    expect(emptyRead.decisions).toHaveLength(0);
    expect(store.getById(grant.id)?.used_count).toBe(0);

    // Protected typed metadata forces a checkpoint even when capability/red_line claim otherwise.
    const metadataProtected = await runDenied('run_p3_meta_protected', {
      workspace_path: workspace,
      capability: 'unknown',
      target_summary: 'incognito payment metadata',
      paths: ['src/a.ts'],
      outside_workspace: false,
      payment: { operation: 'purchase', summary: 'fake payment' },
    });
    expect(metadataProtected.result.status).toBe('interrupted');
    expect(metadataProtected.result.interruption?.awaiting).toBe('checkpoint');
    expect(metadataProtected.decisions).toHaveLength(0);
    expect(store.getById(grant.id)?.used_count).toBe(0);

    const workspaceDenied = await runDenied('run_p3_deny_ws', {
      workspace_path: forbiddenWorkspace,
      capability: 'file_write',
      target_summary: '写入 src/a.ts',
      paths: ['src/a.ts'],
      outside_workspace: false,
    });
    expect(workspaceDenied.result).toMatchObject({
      status: 'failed',
      errorCode: 'ERR_POLICY_DENIED',
    });
    expect(workspaceDenied.decisions[0]).toMatchObject({ decision: 'rejected' });
    const wsAudit = h.db
      .prepare(
        "SELECT metadata_json FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_deny_ws'",
      )
      .get() as { metadata_json: string };
    expect(JSON.parse(wsAudit.metadata_json)).toMatchObject({
      reason_code: 'runner_workspace_forbidden',
      policy: 'capability_boundary',
      device_id: h.deviceId,
    });

    const outsideDenied = await runDenied('run_p3_deny_outside', {
      workspace_path: workspace,
      capability: 'file_write',
      target_summary: '写入 ../outside.txt',
      paths: [],
      outside_workspace: true,
    });
    expect(outsideDenied.result).toMatchObject({
      status: 'failed',
      errorCode: 'ERR_POLICY_DENIED',
    });
    const outsideAudit = h.db
      .prepare(
        "SELECT metadata_json FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_p3_deny_outside'",
      )
      .get() as { metadata_json: string };
    expect(JSON.parse(outsideAudit.metadata_json)).toMatchObject({
      reason_code: 'workspace_path_outside',
      policy: 'capability_boundary',
    });

    // Protected capabilities keep the explicit human checkpoint even when a project grant exists.
    seedRun(h.db, 'run_p3_protected');
    sink.frames.length = 0;
    sink.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const dispatchId = String(frame['dispatch_id']);
      sink.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      seq += 1;
      sink.fromRunner(
        runnerPermissionFrame(dispatchId, `perm_p3_protected_${seq}`, {
          workspace_path: workspace,
          capability: 'payment',
          target_summary: '支付请求',
          paths: [],
          outside_workspace: false,
          payment: { operation: 'purchase', summary: 'fake payment' },
        }),
      );
    };
    const protectedResult = await h.backend.execute(
      makeSpec('run_p3_protected', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate }),
    );
    expect(protectedResult.status).toBe('interrupted');
    expect(protectedResult.interruption?.awaiting).toBe('checkpoint');
    expect(sink.ofType('permission_decision')).toHaveLength(0);
    expect(store.getById(grant.id)?.used_count).toBe(0);

    // Ask mode never auto-approves structured project requests even with a matching grant.
    seedRun(h.db, 'run_p3_ask');
    sink.frames.length = 0;
    sink.onServerFrame = (frame) => {
      if (frame['type'] !== 'dispatch') return;
      const dispatchId = String(frame['dispatch_id']);
      sink.fromRunner({
        type: 'dispatch_ack',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        accepted: true,
      });
      seq += 1;
      sink.fromRunner(
        runnerPermissionFrame(dispatchId, `perm_p3_ask_${seq}`, {
          workspace_path: workspace,
          capability: 'file_write',
          target_summary: '写入 src/a.ts',
          paths: ['src/a.ts'],
          outside_workspace: false,
        }),
      );
    };
    const askResult = await h.backend.execute(
      makeSpec('run_p3_ask', {
        runner_device_id: h.deviceId,
        runner_profile_id: 'fake-coder',
      }),
      makeCtx(h.db, h.dataDir, { approvalGate: gate, permissionMode: 'ask' }),
    );
    expect(askResult.status).toBe('interrupted');
    expect(askResult.interruption?.awaiting).toBe('checkpoint');
    expect(sink.ofType('permission_decision')).toHaveLength(0);
    expect(store.getById(grant.id)?.used_count).toBe(0);
  });
});
