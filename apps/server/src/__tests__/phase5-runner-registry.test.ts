import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentProfileCard } from '@ailora/protocol';
import {
  createRunnerPairingCode,
  openAiloraDatabase,
  redeemRunnerPairingCode,
  runMigrations,
} from '../db/index.js';
import {
  RunnerRegistry,
  type RunnerConnectionHandle,
  type RunnerConnectionSink,
} from '../orchestrator/runner-registry.js';

const NOW = '2026-12-21T03:00:00.000Z';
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

class RecordingSink implements RunnerConnectionSink {
  readonly frames: Array<Record<string, unknown>> = [];
  closed: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closed = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  ofType(type: string): Array<Record<string, unknown>> {
    return this.frames.filter((frame) => frame['type'] === type);
  }
}

function setupRegistry(
  options: { reconnectGraceMs?: number; now?: () => number; heartbeatTimeoutMs?: number } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ailora-p5-reg-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const code = createRunnerPairingCode(db, { ttlSeconds: 300, nowMs: Date.parse(NOW) });
  const paired = redeemRunnerPairingCode(db, {
    pairingCode: code.pairing_code,
    displayName: 'Registry Test Runner',
    profiles: [PROFILE],
    allowedWorkspaces: ['D:\\work'],
    capabilities: {},
    nowMs: Date.parse(NOW),
  });
  const registry = new RunnerRegistry({
    db,
    dataDir,
    reconnectGraceMs: options.reconnectGraceMs ?? 50,
    ...(options.heartbeatTimeoutMs !== undefined
      ? { heartbeatTimeoutMs: options.heartbeatTimeoutMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  cleanups.push(() => {
    registry.shutdown();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, db, deviceId: paired.deviceId, deviceToken: paired.deviceToken, registry };
}

function seedRun(db: DatabaseSync, id: string, adapter = 'a2a'): void {
  if (db.prepare('SELECT 1 FROM runs WHERE id = ?').get(id)) return;
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
       created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, 'Runner task', 'react', 'running', ?, ?, ?)`,
  ).run(id, `idem_${id}`, `tr_${id}`, adapter, NOW, NOW);
}

function registerRunner(
  registry: RunnerRegistry,
  deviceId: string,
  sink: RecordingSink,
  profiles: readonly AgentProfileCard[] = [PROFILE],
): RunnerConnectionHandle {
  const handle = registry.attachConnection(deviceId, sink);
  handle.handleMessage(
    JSON.stringify({
      type: 'register',
      protocol_version: '1.0',
      runner_version: '0.1.0',
      profiles,
      allowed_workspaces_hint: ['D:\\work'],
      capabilities: {},
    }),
  );
  return handle;
}

function fromRunner(handle: RunnerConnectionHandle, message: Record<string, unknown>): void {
  handle.handleMessage(JSON.stringify(message));
}

function baseDispatch(runId: string) {
  return {
    runId,
    profileId: PROFILE.id,
    title: '写一份文档',
    intent: '请生成 result.md',
    acceptanceCriteria: ['result.md exists'],
    timeoutMs: 5000,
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

describe('ADR-0071 RunnerRegistry protocol and artifacts', () => {
  it('registers, dispatches idempotently, streams events and stages verified artifacts', async () => {
    const { dataDir, db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_art');
    const sink = new RecordingSink();
    const events: unknown[] = [];
    const handle = registerRunner(registry, deviceId, sink);
    expect(sink.ofType('register_ack')).toHaveLength(1);
    expect(registry.isOnline(deviceId)).toBe(true);
    expect(registry.onlineDeviceIds()).toEqual([deviceId]);
    expect(registry.listProfiles()[0]).toMatchObject({
      id: 'fake-coder',
      runtime_kind: 'acp',
      online: true,
      health: 'online',
      allowed_workspaces: ['D:\\work'],
    });

    const outcomePromise = registry.dispatch(deviceId, baseDispatch('run_art'), {
      onEvent: (event) => events.push(event),
    });
    const dispatchFrame = sink.ofType('dispatch')[0]!;
    const dispatchId = String(dispatchFrame['dispatch_id']);
    expect(dispatchId).toMatch(/^dsp_[a-f0-9]{20}$/);
    expect(dispatchFrame).toMatchObject({
      run_id: 'run_art',
      profile_id: 'fake-coder',
      timeout_ms: 5000,
    });
    expect('workspace' in dispatchFrame).toBe(false);
    expect((dispatchFrame['acceptance_criteria'] as string[])[0]).toBe('result.md exists');

    // Duplicate dispatch call before completion joins the same in-flight outcome.
    const duplicatePromise = registry.dispatch(deviceId, baseDispatch('run_art'), {});
    expect(sink.ofType('dispatch')).toHaveLength(1);

    fromRunner(handle, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    expect(
      (
        db.prepare("SELECT runner_device_id FROM runs WHERE id = 'run_art'").get() as {
          runner_device_id: string | null;
        }
      ).runner_device_id,
    ).toBe(deviceId);

    fromRunner(handle, {
      type: 'event',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      event: { kind: 'progress', state: 'working', message: 'working' },
    });
    expect(events).toEqual([{ kind: 'progress', state: 'working', message: 'working' }]);

    const artifact = artifactPayload('out/result.md', '# 完成\n');
    const uploadFrame = {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      artifact,
    };
    fromRunner(handle, uploadFrame);
    // Idempotent replay after reconnect is accepted without duplicating bytes.
    fromRunner(handle, uploadFrame);

    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'done',
      artifacts: [manifestOf(artifact)],
    });
    const outcome = await outcomePromise;
    expect(outcome).toMatchObject({ kind: 'completed', dispatchId, summary: 'done' });
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(outcome.artifacts).toHaveLength(1);
    const staged = outcome.artifacts[0]!;
    expect(staged.stagingRelPath).toBe(`tasks/run_art/incoming/${dispatchId}/out/result.md`);
    expect(readFileSync(staged.absolutePath, 'utf8')).toBe('# 完成\n');
    expect(staged.absolutePath.startsWith(join(dataDir, 'tasks', 'run_art', 'incoming'))).toBe(
      true,
    );
    // Never writes into the Goal workspace area.
    expect(existsSync(join(dataDir, 'goals'))).toBe(false);

    expect(await duplicatePromise).toMatchObject({ kind: 'completed', dispatchId });
    // Cached dispatch replay does not send a fresh dispatch frame to the runner.
    const replay = await registry.dispatch(deviceId, baseDispatch('run_art'), {});
    expect(replay).toMatchObject({ kind: 'completed', dispatchId });
    expect(sink.ofType('dispatch')).toHaveLength(1);
  });

  it('rejects traversal, bad hash, mismatched, duplicate and undeclared artifacts with kill', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_bad_1');
    seedRun(db, 'run_bad_2');
    seedRun(db, 'run_bad_3');
    seedRun(db, 'run_bad_4');
    seedRun(db, 'run_bad_5');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);

    // Traversal path -> security rejection.
    const p1 = registry.dispatch(deviceId, baseDispatch('run_bad_1'), {});
    const id1 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id1,
      artifact: artifactPayload('../escape.md', 'x'),
    });
    const o1 = await p1;
    expect(o1).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_PATH' });
    expect(sink.ofType('kill').length).toBeGreaterThanOrEqual(1);
    expect(
      db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'runner.artifact.rejected'")
        .get(),
    ).toEqual({ cnt: 1 });

    // Bad SHA-256.
    const p2 = registry.dispatch(deviceId, baseDispatch('run_bad_2'), {});
    const id2 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    const bad = { ...artifactPayload('a.md', 'hello'), sha256: 'a'.repeat(64) };
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id2,
      artifact: bad,
    });
    expect(await p2).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_INVALID' });

    // Result manifest mismatched.
    const p3 = registry.dispatch(deviceId, baseDispatch('run_bad_3'), {});
    const id3 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    const a3 = artifactPayload('b.md', 'content');
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id3,
      artifact: a3,
    });
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: id3,
      status: 'completed',
      summary: 'done',
      artifacts: [{ ...manifestOf(a3), sha256: 'b'.repeat(64), size: 1 }],
    });
    expect(await p3).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_MISMATCH' });

    // Undeclared upload.
    const p4 = registry.dispatch(deviceId, baseDispatch('run_bad_4'), {});
    const id4 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    const a4 = artifactPayload('c.md', 'content');
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id4,
      artifact: a4,
    });
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: id4,
      status: 'completed',
      summary: 'done',
      artifacts: [],
    });
    expect(await p4).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_UNDECLARED' });

    // Duplicate path with differing content.
    const p5 = registry.dispatch(deviceId, baseDispatch('run_bad_5'), {});
    const id5 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id5,
      artifact: artifactPayload('d.md', 'first'),
    });
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: id5,
      artifact: artifactPayload('d.md', 'second'),
    });
    expect(await p5).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_DUPLICATE' });
  });

  it('rejects staging through pre-existing symlink chains', async () => {
    const { dataDir, db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_sym');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_sym'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    const outside = mkdtempSync(join(tmpdir(), 'ailora-p5-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    mkdirSync(join(dataDir, 'tasks', 'run_sym', 'incoming'), { recursive: true });
    symlinkSync(
      outside,
      join(dataDir, 'tasks', 'run_sym', 'incoming', dispatchId),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      artifact: artifactPayload('escape.md', 'should-not-write'),
    });
    const outcome = await p;
    expect(outcome).toMatchObject({ kind: 'failed', code: 'ERR_RUNNER_ARTIFACT_PATH' });
    expect(existsSync(join(outside, 'escape.md'))).toBe(false);
  });

  it('accepts idempotent artifact replay at the artifact count limit without rejecting', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_art_replay');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const outcomePromise = registry.dispatch(deviceId, baseDispatch('run_art_replay'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    const artifacts = Array.from({ length: 32 }, (_, index) =>
      artifactPayload(`f${index}.md`, `# ${index}\n`),
    );
    for (const artifact of artifacts) {
      fromRunner(handle, {
        type: 'artifact_upload',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        artifact,
      });
    }
    // Reconnect replays the first upload after the 32-artifact cap is already reached.
    fromRunner(handle, {
      type: 'artifact_upload',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      artifact: artifacts[0]!,
    });
    expect(sink.ofType('kill')).toHaveLength(0);
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: '32 artifacts staged',
      artifacts: artifacts.map(manifestOf),
    });
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(outcome.artifacts).toHaveLength(32);
  });
});

describe('ADR-0071 RunnerRegistry permission and reconnect flows', () => {
  it('bridges permission requests durably and resumes the same dispatch once', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_perm');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_perm'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    const request = {
      request_id: 'perm_1',
      dispatch_id: dispatchId,
      title: '写入文件',
      prompt: '外部代理请求执行 edit',
      tool_kind: 'edit',
      risk_tier: 'medium' as const,
      red_line: false,
      red_line_reasons: [] as string[],
      options: [],
    };
    const frame = {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request,
    };
    fromRunner(handle, frame);
    const outcome = await p;
    expect(outcome).toMatchObject({ kind: 'permission_request', dispatchId });
    expect(registry.pendingPermissionFor(dispatchId)?.request_id).toBe('perm_1');
    // Duplicate request after reconnect does not re-deliver the same outcome.
    fromRunner(handle, frame);
    expect(registry.pendingPermissionFor(dispatchId)?.request_id).toBe('perm_1');

    const resumed = registry.resumePermission(dispatchId, 'approved', '请继续');
    const decisionFrames = sink.ofType('permission_decision');
    expect(decisionFrames).toHaveLength(1);
    expect(decisionFrames[0]).toMatchObject({
      dispatch_id: dispatchId,
      request_id: 'perm_1',
      decision: 'approved',
      comment: '请继续',
    });
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'done after approval',
      artifacts: [],
    });
    expect(await resumed).toMatchObject({ kind: 'completed', dispatchId });
    await expect(registry.resumePermission(dispatchId, 'approved')).rejects.toThrow(
      /no longer active/i,
    );
  });

  it('queues concurrent permission requests without overwriting the pending decision', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_perm_many');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const pending = registry.dispatch(deviceId, baseDispatch('run_perm_many'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    const requestOf = (id: string) => ({
      request_id: id,
      dispatch_id: dispatchId,
      title: `确认 ${id}`,
      prompt: `请求 ${id}`,
      tool_kind: 'edit',
      risk_tier: 'medium' as const,
      red_line: false,
      red_line_reasons: [] as string[],
      options: [],
    });
    fromRunner(handle, {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: requestOf('perm_first'),
    });
    expect(await pending).toMatchObject({
      kind: 'permission_request',
      dispatchId,
      request: { request_id: 'perm_first' },
    });
    fromRunner(handle, {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: requestOf('perm_second'),
    });
    // The first pending request must remain the visible one while the second is queued.
    expect(registry.pendingPermissionFor(dispatchId)?.request_id).toBe('perm_first');

    const secondOutcome = await registry.resumePermission(dispatchId, 'approved', 'first ok');
    expect(sink.ofType('permission_decision')).toEqual([
      expect.objectContaining({ request_id: 'perm_first', decision: 'approved' }),
    ]);
    expect(secondOutcome).toMatchObject({
      kind: 'permission_request',
      dispatchId,
      request: { request_id: 'perm_second' },
    });
    expect(registry.pendingPermissionFor(dispatchId)?.request_id).toBe('perm_second');

    const resumed = registry.resumePermission(dispatchId, 'changes_requested', 'second no');
    expect(sink.ofType('permission_decision')).toEqual([
      expect.objectContaining({ request_id: 'perm_first' }),
      expect.objectContaining({
        request_id: 'perm_second',
        decision: 'changes_requested',
        comment: 'second no',
      }),
    ]);
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'both handled',
      artifacts: [],
    });
    expect(await resumed).toMatchObject({ kind: 'completed', dispatchId });
  });

  it('aborts a pending permission resume when the caller signal cancels', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_perm_abort');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const pending = registry.dispatch(deviceId, baseDispatch('run_perm_abort'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle, {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: {
        request_id: 'perm_abort',
        dispatch_id: dispatchId,
        title: '确认',
        prompt: '请求 edit',
        tool_kind: 'edit',
        risk_tier: 'medium' as const,
        red_line: false,
        red_line_reasons: [] as string[],
        options: [],
      },
    });
    expect(await pending).toMatchObject({ kind: 'permission_request', dispatchId });

    const controller = new AbortController();
    const resumed = registry.resumePermission(dispatchId, 'approved', 'ok', {
      signal: controller.signal,
    });
    controller.abort();
    expect(await resumed).toMatchObject({
      kind: 'cancelled',
      dispatchId,
      reason: 'run_cancelled',
    });
    expect(sink.ofType('permission_decision')).toHaveLength(1);
    expect(sink.ofType('kill')).toEqual([
      expect.objectContaining({
        dispatch_id: dispatchId,
        reason: 'run_cancelled',
      }),
    ]);
    expect(registry.pendingPermissionFor(dispatchId)).toBeNull();
    expect(registry.getActiveDispatchCount()).toBe(0);
  });

  it('returns cancelled (not a queued permission outcome) for an already-aborted resume', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_perm_preabort');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const pending = registry.dispatch(deviceId, baseDispatch('run_perm_preabort'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    const requestOf = (id: string) => ({
      request_id: id,
      dispatch_id: dispatchId,
      title: `确认 ${id}`,
      prompt: `请求 ${id}`,
      tool_kind: 'edit',
      risk_tier: 'medium' as const,
      red_line: false,
      red_line_reasons: [] as string[],
      options: [],
    });
    fromRunner(handle, {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: requestOf('perm_pre_1'),
    });
    expect(await pending).toMatchObject({
      kind: 'permission_request',
      request: { request_id: 'perm_pre_1' },
    });
    // A second concurrent request queues its outcome while the first is pending.
    fromRunner(handle, {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: requestOf('perm_pre_2'),
    });
    const controller = new AbortController();
    controller.abort();
    const resumed = registry.resumePermission(dispatchId, 'approved', 'ok', {
      signal: controller.signal,
    });
    expect(await resumed).toMatchObject({
      kind: 'cancelled',
      dispatchId,
      reason: 'run_cancelled',
    });
    expect(sink.ofType('permission_decision')).toHaveLength(0);
    expect(registry.getActiveDispatchCount()).toBe(0);
  });

  it('replays the same dispatch id after reconnect inside grace', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 500 });
    seedRun(db, 'run_reconnect');
    const sink1 = new RecordingSink();
    const handle1 = registerRunner(registry, deviceId, sink1);
    const p = registry.dispatch(deviceId, baseDispatch('run_reconnect'), {});
    const dispatchId = String(sink1.ofType('dispatch')[0]!['dispatch_id']);
    handle1.detach();
    expect(registry.isOnline(deviceId)).toBe(false);

    // Reconnect before grace expires: same dispatch is resent byte-for-byte (same id).
    const sink2 = new RecordingSink();
    const handle2 = registerRunner(registry, deviceId, sink2);
    expect(sink2.ofType('dispatch')).toHaveLength(1);
    expect(sink2.ofType('dispatch')[0]).toMatchObject({ dispatch_id: dispatchId });
    fromRunner(handle2, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    fromRunner(handle2, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'reconnected',
      artifacts: [],
    });
    expect(await p).toMatchObject({ kind: 'completed', dispatchId });
  });

  it('fails closed when disconnected beyond grace and replays lost kill on reconnect', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 60 });
    seedRun(db, 'run_grace');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_grace'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    handle.detach();
    const outcome = await p;
    expect(outcome).toMatchObject({
      kind: 'failed',
      dispatchId,
      code: 'ERR_RUNNER_DISCONNECTED',
    });
    const sink2 = new RecordingSink();
    registerRunner(registry, deviceId, sink2);
    expect(sink2.ofType('kill')).toEqual([
      expect.objectContaining({ dispatch_id: dispatchId, reason: 'runner_disconnected' }),
    ]);
  });

  it('revocation sends revoked, closes 4003, cancels active dispatches and rejects new ones', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 1000 });
    seedRun(db, 'run_revoke');
    seedRun(db, 'run_after');
    const sink = new RecordingSink();
    registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_revoke'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    const active = registry.revokeDevice(deviceId);
    expect(active).toBe(true);
    expect(sink.ofType('revoked')).toHaveLength(1);
    expect(sink.closed).toEqual({ code: 4003, reason: 'revoked' });
    expect(await p).toMatchObject({
      kind: 'cancelled',
      dispatchId,
      reason: 'runner_revoked',
    });
    expect(registry.isOnline(deviceId)).toBe(false);
    await expect(registry.dispatch(deviceId, baseDispatch('run_after'), {})).rejects.toThrow(
      /offline|revoked/i,
    );
  });

  it('enforces dispatch timeout and abort cancellation', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 1000 });
    seedRun(db, 'run_timeout');
    seedRun(db, 'run_abort');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, { ...baseDispatch('run_timeout'), timeoutMs: 1000 }, {});
    const timeoutOutcome = await p;
    expect(timeoutOutcome).toMatchObject({ kind: 'failed', code: 'ERR_TIMEOUT' });
    expect(sink.ofType('kill')).toHaveLength(1);

    const controller = new AbortController();
    const p2 = registry.dispatch(deviceId, baseDispatch('run_abort'), {
      signal: controller.signal,
    });
    const dispatchId2 = String(sink.ofType('dispatch').at(-1)!['dispatch_id']);
    fromRunner(handle, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId2,
      accepted: true,
    });
    controller.abort();
    expect(await p2).toMatchObject({ kind: 'cancelled', reason: 'run_cancelled' });
    expect(sink.ofType('kill').length).toBeGreaterThanOrEqual(2);
  });

  it('queues permission decisions while offline and replays them on reconnect', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 5000 });
    seedRun(db, 'run_perm_offline');
    const sink1 = new RecordingSink();
    const handle1 = registerRunner(registry, deviceId, sink1);
    const pending = registry.dispatch(deviceId, baseDispatch('run_perm_offline'), {});
    const dispatchId = String(sink1.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle1, {
      type: 'dispatch_ack',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      accepted: true,
    });
    const permFrame = {
      type: 'permission_request',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      request: {
        request_id: 'perm_offline',
        dispatch_id: dispatchId,
        title: '写入文件',
        prompt: '请求 edit',
        tool_kind: 'edit',
        risk_tier: 'medium' as const,
        red_line: false,
        red_line_reasons: [] as string[],
        options: [],
      },
    };
    fromRunner(handle1, permFrame);
    expect(await pending).toMatchObject({ kind: 'permission_request', dispatchId });
    handle1.detach();
    const resumed = registry.resumePermission(dispatchId, 'approved', 'offline ok');
    // No connection: the decision must stay queued instead of being lost.
    expect(sink1.ofType('permission_decision')).toHaveLength(0);

    const sink2 = new RecordingSink();
    const handle2 = registerRunner(registry, deviceId, sink2);
    expect(sink2.ofType('dispatch')).toHaveLength(1);
    expect(sink2.ofType('permission_decision')).toEqual([
      expect.objectContaining({
        dispatch_id: dispatchId,
        request_id: 'perm_offline',
        decision: 'approved',
        comment: 'offline ok',
      }),
    ]);
    // A replayed permission_request after reconnect must not deadlock behind seenPermissions.
    fromRunner(handle2, permFrame);
    expect(sink2.ofType('permission_decision')).toHaveLength(2);
    fromRunner(handle2, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'completed after offline decision replay',
      artifacts: [],
    });
    expect(await resumed).toMatchObject({ kind: 'completed', dispatchId });
  });

  it('queues kill controls for offline cancel/revoke and revokeAll covers grace-offline devices', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 5000 });
    seedRun(db, 'run_offline_cancel');
    const sink1 = new RecordingSink();
    const handle1 = registerRunner(registry, deviceId, sink1);
    const p1 = registry.dispatch(deviceId, baseDispatch('run_offline_cancel'), {});
    const dispatchId1 = String(sink1.ofType('dispatch')[0]!['dispatch_id']);
    handle1.detach();
    expect(registry.cancelRun('run_offline_cancel', 'user_cancelled')).toBe(true);
    expect(await p1).toMatchObject({ kind: 'cancelled', reason: 'user_cancelled' });
    const sink2 = new RecordingSink();
    const handle2 = registerRunner(registry, deviceId, sink2);
    expect(sink2.ofType('kill')).toEqual([
      expect.objectContaining({ dispatch_id: dispatchId1, reason: 'user_cancelled' }),
    ]);

    // Create a second active dispatch, detach again and revoke while the socket is offline.
    seedRun(db, 'run_offline_revoke');
    const p2 = registry.dispatch(deviceId, baseDispatch('run_offline_revoke'), {});
    const dispatchId2 = String(sink2.ofType('dispatch').at(-1)!['dispatch_id']);
    handle2.detach();
    expect(registry.revokeDevice(deviceId)).toBe(false);
    expect(await p2).toMatchObject({ kind: 'cancelled', reason: 'runner_revoked' });
    const pendingForDevice = (
      registry as unknown as { pendingControlFrames: Map<string, Array<Record<string, unknown>>> }
    ).pendingControlFrames.get(deviceId);
    expect(pendingForDevice).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'kill',
          dispatch_id: dispatchId2,
          reason: 'runner_revoked',
        }),
      ]),
    );

    // A second paired device that is grace-offline with an active dispatch is revoked by restore.
    const code = createRunnerPairingCode(db, {
      ttlSeconds: 300,
      nowMs: Date.parse(NOW),
    });
    const other = redeemRunnerPairingCode(db, {
      pairingCode: code.pairing_code,
      displayName: 'Second Runner',
      profiles: [PROFILE],
      allowedWorkspaces: ['D:\\work'],
      capabilities: {},
      nowMs: Date.parse(NOW),
    });
    seedRun(db, 'run_other_offline');
    const sinkOther = new RecordingSink();
    const handleOther = registerRunner(registry, other.deviceId, sinkOther);
    const pOther = registry.dispatch(other.deviceId, baseDispatch('run_other_offline'), {});
    handleOther.detach();
    expect(registry.revokeAllOnlineDevices()).toBeGreaterThanOrEqual(2);
    expect(await pOther).toMatchObject({ kind: 'cancelled', reason: 'runner_revoked' });
    expect(registry.getActiveDispatchCount()).toBe(0);
  });

  it('expires silent runner connections by heartbeat timeout and kills their dispatches', async () => {
    const { db, deviceId, registry } = setupRegistry({
      reconnectGraceMs: 5000,
      heartbeatTimeoutMs: 100,
    });
    seedRun(db, 'run_hb_timeout');
    const sink = new RecordingSink();
    registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_hb_timeout'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    const deadline = Date.now() + 3000;
    while (sink.closed === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(sink.closed).toEqual({ code: 4408, reason: 'heartbeat_timeout' });
    expect(registry.isOnline(deviceId)).toBe(false);
    expect(await p).toMatchObject({
      kind: 'failed',
      dispatchId,
      code: 'ERR_RUNNER_DISCONNECTED',
    });
    const pendingForDevice = (
      registry as unknown as { pendingControlFrames: Map<string, Array<Record<string, unknown>>> }
    ).pendingControlFrames.get(deviceId);
    expect(pendingForDevice).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'kill',
          dispatch_id: dispatchId,
          reason: 'heartbeat_timeout',
        }),
      ]),
    );
  });

  it('reconciles runner-reported orphan active dispatches with queued kill', () => {
    const { deviceId, registry } = setupRegistry();
    const sink = new RecordingSink();
    const handle = registry.attachConnection(deviceId, sink);
    handle.handleMessage(
      JSON.stringify({
        type: 'register',
        protocol_version: '1.0',
        runner_version: '0.1.0',
        profiles: [PROFILE],
        allowed_workspaces_hint: ['D:\\work'],
        capabilities: {},
        active_dispatches: ['dsp_orphan_1'],
      }),
    );
    expect(sink.ofType('kill')).toEqual([
      expect.objectContaining({
        dispatch_id: 'dsp_orphan_1',
        reason: 'unknown_dispatch',
      }),
    ]);
  });

  it('shutdown kills active dispatches before closing sockets and fails them closed', async () => {
    const { db, deviceId, registry } = setupRegistry({ reconnectGraceMs: 5000 });
    seedRun(db, 'run_shutdown');
    const sink = new RecordingSink();
    registerRunner(registry, deviceId, sink);
    const p = registry.dispatch(deviceId, baseDispatch('run_shutdown'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    const stopping = registry.shutdown(120);
    expect(sink.ofType('kill')).toEqual([
      expect.objectContaining({
        dispatch_id: dispatchId,
        reason: 'server_shutdown',
      }),
    ]);
    expect(sink.closed).toBeNull();
    await stopping;
    expect(sink.closed).toEqual({ code: 1001, reason: 'server_shutdown' });
    expect(await p).toMatchObject({
      kind: 'failed',
      dispatchId,
      code: 'ERR_RUNNER_DISCONNECTED',
    });
    expect(registry.getActiveDispatchCount()).toBe(0);
  });

  it('does not cache cancelled/failed outcomes so pause/resume can redispatch', async () => {
    const { db, deviceId, registry } = setupRegistry();
    seedRun(db, 'run_redispatch');
    const sink = new RecordingSink();
    const handle = registerRunner(registry, deviceId, sink);
    const first = registry.dispatch(deviceId, baseDispatch('run_redispatch'), {});
    const dispatchId = String(sink.ofType('dispatch')[0]!['dispatch_id']);
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'cancelled',
      summary: 'paused',
      artifacts: [],
    });
    expect(await first).toMatchObject({ kind: 'cancelled', dispatchId });
    const second = registry.dispatch(deviceId, baseDispatch('run_redispatch'), {});
    expect(sink.ofType('dispatch')).toHaveLength(2);
    expect(sink.ofType('dispatch')[1]).toMatchObject({ dispatch_id: dispatchId });
    fromRunner(handle, {
      type: 'result',
      protocol_version: '1.0',
      dispatch_id: dispatchId,
      status: 'completed',
      summary: 'resumed',
      artifacts: [],
    });
    expect(await second).toMatchObject({ kind: 'completed', dispatchId });
    // Completed outcome is replayable and cached without another dispatch frame.
    const third = await registry.dispatch(deviceId, baseDispatch('run_redispatch'), {});
    expect(third).toMatchObject({ kind: 'completed', dispatchId });
    expect(sink.ofType('dispatch')).toHaveLength(2);
  });
});
