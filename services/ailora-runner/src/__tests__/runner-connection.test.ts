import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveRunnerConfig, type RunnerConfigFile } from '../config.js';
import { RunnerConnectionClient } from '../connection.js';
import { processIsAlive } from '../process-tree.js';

const FIXTURE = fileURLToPath(new URL('../../test-fixtures/fake-acp-agent.mjs', import.meta.url));
const TOKEN = `arn_${'t'.repeat(43)}`;
const NOW = '2026-12-21T06:00:00.000Z';

type Frame = Record<string, unknown>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        // Windows can briefly keep a just-terminated child's cwd locked during heavy load.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });
  return dir;
}

async function waitFor<T>(
  fn: () => T | undefined | false | null,
  timeoutMs = 20_000,
  label = 'condition',
): Promise<T> {
  const effectiveTimeoutMs = Math.max(timeoutMs, 15_000);
  const start = Date.now();
  while (Date.now() - start < effectiveTimeoutMs) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface MockHooks {
  onPermission?: (frame: Frame, ws: WebSocket) => void;
  onDispatchAck?: (frame: Frame, ws: WebSocket) => void;
  onResult?: (frame: Frame, ws: WebSocket) => void;
}

async function startMockServer() {
  const frames: Frame[] = [];
  const pairRequests: Array<Record<string, unknown>> = [];
  const connections: WebSocket[] = [];
  const sockets = new Set<WebSocket>();
  let resendOnRegister: Frame | null = null;
  let rejectUpgrade = false;
  let unauthorizedUpgrades = 0;
  const upgradeStatusQueue: number[] = [];
  const rejectedUpgradeStatuses: number[] = [];
  const hooks: MockHooks = {};

  const httpServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/runner/pairing/redeem') {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        try {
          pairRequests.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          pairRequests.push({ raw });
        }
        res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(
          JSON.stringify({
            device_id: 'rnr_test_device',
            device_token: TOKEN,
            paired_at: NOW,
            server_protocol_version: '1.0',
          }),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws/runner') {
      socket.destroy();
      return;
    }
    if (rejectUpgrade || req.headers.authorization !== `Bearer ${TOKEN}`) {
      unauthorizedUpgrades += 1;
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const queuedStatus = upgradeStatusQueue.shift();
    if (queuedStatus !== undefined) {
      rejectedUpgradeStatuses.push(queuedStatus);
      const reason =
        queuedStatus === 503
          ? 'Service Unavailable'
          : queuedStatus === 502
            ? 'Bad Gateway'
            : 'Handshake Failed';
      socket.write(
        `HTTP/1.1 ${queuedStatus} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  function sendTo(ws: WebSocket, frame: Frame): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  wss.on('connection', (ws) => {
    connections.push(ws);
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', (data) => {
      let frame: Frame;
      try {
        frame = JSON.parse(data.toString()) as Frame;
      } catch {
        return;
      }
      frames.push(frame);
      if (frame['type'] === 'register') {
        sendTo(ws, {
          type: 'register_ack',
          protocol_version: '1.0',
          device_id: 'rnr_test_device',
          server_time: NOW,
        });
        if (resendOnRegister) {
          sendTo(ws, resendOnRegister);
          resendOnRegister = null;
        }
        return;
      }
      if (frame['type'] === 'heartbeat') {
        sendTo(ws, { type: 'heartbeat_ack', protocol_version: '1.0', server_time: NOW });
        return;
      }
      if (frame['type'] === 'dispatch_ack') {
        hooks.onDispatchAck?.(frame, ws);
        return;
      }
      if (frame['type'] === 'permission_request') {
        hooks.onPermission?.(frame, ws);
        return;
      }
      if (frame['type'] === 'result') {
        hooks.onResult?.(frame, ws);
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}`,
    frames,
    pairRequests,
    connections,
    hooks,
    get unauthorizedUpgrades(): number {
      return unauthorizedUpgrades;
    },
    get rejectedUpgradeStatuses(): number[] {
      return [...rejectedUpgradeStatuses];
    },
    setRejectUpgrade(value: boolean): void {
      rejectUpgrade = value;
    },
    queueUpgradeStatuses(statuses: readonly number[]): void {
      upgradeStatusQueue.push(...statuses);
    },
    send(frame: Frame): void {
      const ws = connections.at(-1);
      if (!ws || ws.readyState !== ws.OPEN) throw new Error('No open runner connection');
      sendTo(ws, frame);
    },
    sendOn(ws: WebSocket, frame: Frame): void {
      sendTo(ws, frame);
    },
    currentSocket(): WebSocket | undefined {
      return connections.at(-1);
    },
    closeCurrentSocket(): void {
      connections.at(-1)?.close(1011, 'test_disconnect');
    },
    setResendOnRegister(frame: Frame | null): void {
      resendOnRegister = frame;
    },
    framesOfType(type: string, dispatchId?: string): Frame[] {
      return frames.filter(
        (frame) =>
          frame['type'] === type &&
          (dispatchId === undefined || frame['dispatch_id'] === dispatchId),
      );
    },
    async close(): Promise<void> {
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      });
    },
  };
}

function makeRunnerConfig(
  server: Awaited<ReturnType<typeof startMockServer>>,
  workspace: string,
  statePath: string,
  overrides: Partial<RunnerConfigFile> = {},
) {
  return resolveRunnerConfig({
    server_url: server.wsUrl,
    pairing_code: 'p'.repeat(43),
    display_name: 'Test Runner',
    allow_insecure_loopback: true,
    allowed_workspaces: [workspace],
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
    state_path: statePath,
    heartbeat_ms: 1000,
    reconnect_min_ms: 50,
    reconnect_max_ms: 200,
    permission_timeout_ms: 5000,
    max_workspace_files: 200,
    max_artifact_bytes: 1024 * 1024,
    ...overrides,
  });
}

function dispatchFrame(dispatchId: string, intent: string, workspace?: string): Frame {
  return {
    type: 'dispatch',
    protocol_version: '1.0',
    dispatch_id: dispatchId,
    run_id: `run_${dispatchId}`,
    profile_id: 'fake-coder',
    title: '测试任务',
    intent,
    acceptance_criteria: ['result.md'],
    timeout_ms: 5000,
    ...(workspace ? { workspace } : {}),
  };
}

function uploadedBytes(server: Awaited<ReturnType<typeof startMockServer>>, dispatchId: string) {
  return server.framesOfType('artifact_upload', dispatchId).map((frame) => {
    const artifact = frame['artifact'] as Record<string, unknown>;
    return {
      path: String(artifact['path']),
      bytes: Buffer.from(String(artifact['data_b64']), 'base64'),
      sha256: String(artifact['sha256']),
    };
  });
}

describe('ADR-0071 ailora-runner outbound connection', () => {
  it('pairs once, sanitizes register payloads, runs fake ACP agent, and uploads only safe artifacts', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-');
    const statePath = join(makeTemp('ailora-runner-state-'), 'state.json');
    const config = makeRunnerConfig(server, workspace, statePath);
    const client = new RunnerConnectionClient({
      config,
      env: {
        PATH: process.env['PATH'],
        FAKE_LOCAL_CREDENTIAL: 'sk-parent-secret-token',
        AILORA_RUNNER_TOKEN: 'should-be-stripped',
      },
    });
    cleanups.push(() => client.stop());
    await client.start();
    await client.waitForReady(5000);

    // Pairing: one request, profiles carry no local command/args, token persisted only locally.
    expect(server.pairRequests).toHaveLength(1);
    const pairRequest = server.pairRequests[0]!;
    expect(JSON.stringify(pairRequest)).not.toContain(FIXTURE);
    expect(JSON.stringify(pairRequest)).not.toContain('"command"');
    expect(pairRequest['allowed_workspaces']).toEqual([workspace]);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    expect(state['device_token']).toBe(TOKEN);
    expect(JSON.stringify(state)).not.toContain('p'.repeat(43));

    // Register frame advertises ACP profile cards without command/args and without token.
    const registerFrames = server.framesOfType('register');
    expect(registerFrames).toHaveLength(1);
    const registerJson = JSON.stringify(registerFrames[0]);
    expect(registerJson).not.toContain(FIXTURE);
    expect(registerJson).not.toContain(TOKEN);
    expect(registerJson).not.toContain('"command"');
    const profiles = registerFrames[0]!['profiles'] as Array<Record<string, unknown>>;
    expect(profiles[0]).toMatchObject({ id: 'fake-coder', runtime_kind: 'acp', online: true });
    expect(profiles[0]!['default_workspace']).toBe(workspace);

    // ENV_PROBE: child sees no injected local credential/runner token; output uploaded.
    server.send(dispatchFrame('dsp_env', 'ENV_PROBE 检查环境'));
    const envResult = await waitFor(
      () => server.framesOfType('result', 'dsp_env')[0],
      8000,
      'ENV_PROBE result',
    );
    expect(envResult['status']).toBe('completed');
    expect(server.framesOfType('dispatch_ack', 'dsp_env')[0]).toMatchObject({ accepted: true });
    const envUploads = uploadedBytes(server, 'dsp_env');
    const envProbe = envUploads.find((upload) => upload.path === 'env-probe.txt');
    expect(envProbe?.bytes.toString('utf8')).toBe('clean=true');
    expect(envUploads.some((upload) => upload.path === 'result.md')).toBe(true);
    const envManifest = envResult['artifacts'] as Array<Record<string, unknown>>;
    for (const entry of envManifest) {
      const upload = envUploads.find((candidate) => candidate.path === entry['path']);
      expect(upload).toBeDefined();
      expect(createHash('sha256').update(upload!.bytes).digest('hex')).toBe(entry['sha256']);
    }
    const allFramesText = JSON.stringify(server.frames);
    expect(allFramesText).not.toContain('sk-parent-secret-token');
    expect(allFramesText).not.toContain('should-be-stripped');
    expect(allFramesText).not.toContain(TOKEN);

    // Duplicate dispatch after completion replays cached frames without a new process/result.
    const resultCountBefore = server.framesOfType('result', 'dsp_env').length;
    const uploadCountBefore = server.framesOfType('artifact_upload', 'dsp_env').length;
    server.send(dispatchFrame('dsp_env', 'ENV_PROBE 检查环境'));
    await waitFor(
      () => server.framesOfType('result', 'dsp_env').length > resultCountBefore,
      4000,
      'cached result replay',
    );
    expect(server.framesOfType('artifact_upload', 'dsp_env').length).toBeGreaterThan(
      uploadCountBefore,
    );

    // WRITE_CREDENTIAL_LOOKALIKE: .env is filtered out and never uploaded.
    server.send(dispatchFrame('dsp_cred', 'WRITE_CREDENTIAL_LOOKALIKE 写笔记'));
    const credResult = await waitFor(
      () => server.framesOfType('result', 'dsp_cred')[0],
      8000,
      'credential lookalike result',
    );
    expect(credResult['status']).toBe('completed');
    const credUploads = uploadedBytes(server, 'dsp_cred');
    expect(credUploads.map((upload) => upload.path)).toEqual(
      expect.arrayContaining(['notes.md', 'result.md']),
    );
    expect(credUploads.some((upload) => upload.path === '.env')).toBe(false);
    expect(JSON.stringify(server.framesOfType('artifact_upload', 'dsp_cred'))).not.toContain(
      'sk-local-fake-secret-12345',
    );
  });

  it('round-trips approved/rejected/red-line permission requests through server decisions', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-perm-');
    const statePath = join(makeTemp('ailora-runner-state-perm-'), 'state.json');
    const config = makeRunnerConfig(server, workspace, statePath);
    const client = new RunnerConnectionClient({ config });
    cleanups.push(() => client.stop());
    const decisions: Record<string, 'approved' | 'rejected'> = {
      dsp_allow: 'approved',
      dsp_reject: 'rejected',
      dsp_redline: 'approved',
    };
    server.hooks.onPermission = (frame, ws) => {
      const dispatchId = String(frame['dispatch_id']);
      const request = frame['request'] as Record<string, unknown>;
      server.sendOn(ws, {
        type: 'permission_decision',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        request_id: String(request['request_id']),
        decision: decisions[dispatchId] ?? 'rejected',
      });
    };
    await client.start();
    await client.waitForReady(5000);

    server.send(dispatchFrame('dsp_allow', 'ASK_PERMISSION 写文件'));
    const allowResult = await waitFor(
      () => server.framesOfType('result', 'dsp_allow')[0],
      8000,
      'approved result',
    );
    expect(allowResult['status']).toBe('completed');
    const allowPermission = server.framesOfType('permission_request', 'dsp_allow')[0]!;
    expect(allowPermission['request']).toMatchObject({
      tool_kind: 'edit',
      risk_tier: 'medium',
      red_line: false,
      context: {
        capability: 'file_write',
        paths: ['result-permission.md'],
        outside_workspace: false,
      },
    });
    expect(readFileSync(join(workspace, 'result-permission.md'), 'utf8')).toContain('approved');

    rmSync(join(workspace, 'result-permission.md'), { force: true });
    server.send(dispatchFrame('dsp_reject', 'ASK_PERMISSION 写文件'));
    const rejectResult = await waitFor(
      () => server.framesOfType('result', 'dsp_reject')[0],
      8000,
      'rejected result',
    );
    expect(rejectResult['status']).toBe('cancelled');
    expect(uploadedBytes(server, 'dsp_reject')).toHaveLength(0);
    expect(existsSync(join(workspace, 'result-permission.md'))).toBe(false);

    rmSync(join(workspace, 'result-permission.md'), { force: true });
    server.send(dispatchFrame('dsp_redline', 'REDLINE_PAYMENT 支付请求'));
    const redlineResult = await waitFor(
      () => server.framesOfType('result', 'dsp_redline')[0],
      8000,
      'redline result',
    );
    expect(redlineResult['status']).toBe('completed');
    const redlinePermission = server.framesOfType('permission_request', 'dsp_redline')[0]!;
    expect(redlinePermission['request']).toMatchObject({
      risk_tier: 'high',
      red_line: true,
      tool_kind: 'execute',
      context: {
        capability: 'payment',
        payment: { operation: 'purchase' },
        outside_workspace: false,
      },
    });
    expect((redlinePermission['request'] as Record<string, unknown>)['red_line_reasons']).toContain(
      'payment',
    );
    expect(readFileSync(join(workspace, 'result-permission.md'), 'utf8')).toContain(
      'red-line-approved',
    );
  });

  it('rejects out-of-allowlist workspaces, reconnects idempotently and kills process trees on kill/revoke', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-kill-');
    const outside = makeTemp('ailora-runner-outside-');
    const statePath = join(makeTemp('ailora-runner-state-kill-'), 'state.json');
    const config = makeRunnerConfig(server, workspace, statePath);
    const client = new RunnerConnectionClient({ config });
    cleanups.push(() => client.stop());
    await client.start();
    await client.waitForReady(5000);

    // Server-supplied workspace hint cannot escape the local allowlist.
    server.send(dispatchFrame('dsp_badws', 'ENV_PROBE', outside));
    const rejectedAck = await waitFor(
      () => server.framesOfType('dispatch_ack', 'dsp_badws')[0],
      4000,
      'workspace rejection ack',
    );
    expect(rejectedAck).toMatchObject({ accepted: false, code: 'ERR_WORKSPACE_FORBIDDEN' });
    expect(existsSync(join(outside, 'result.md'))).toBe(false);

    // Start SLOW task with a child process; disconnect, reconnect, resend same dispatch.
    const slowFrame = dispatchFrame('dsp_slow', 'SLOW 长任务');
    server.send(slowFrame);
    await waitFor(() => existsSync(join(workspace, 'child.pid')), 6000, 'child pid file');
    const firstPid = Number.parseInt(readFileSync(join(workspace, 'child.pid'), 'utf8'), 10);
    expect(firstPid).toBeGreaterThan(0);
    await waitFor(
      () =>
        server.framesOfType('dispatch_ack', 'dsp_slow').some((frame) => frame['accepted'] === true),
      4000,
      'initial SLOW dispatch ack',
    );
    // Server drops the socket; on reconnect it resends the exact same dispatch id.
    server.setResendOnRegister(slowFrame);
    server.closeCurrentSocket();
    await waitFor(() => server.framesOfType('register').length >= 2, 6000, 'runner reconnect');
    await waitFor(
      () => (server.framesOfType('dispatch_ack', 'dsp_slow').length >= 2 ? true : null),
      6000,
      'duplicate dispatch ack after reconnect',
    );
    expect(readFileSync(join(workspace, 'child.pid'), 'utf8')).toBe(String(firstPid));

    // Server kill frame terminates the whole process tree and emits cancelled result.
    const activeSlowDispatch = slowFrame['dispatch_id'];
    server.send({
      type: 'kill',
      protocol_version: '1.0',
      dispatch_id: activeSlowDispatch,
      reason: 'test_kill',
    });
    const cancelled = await waitFor(
      () =>
        server.framesOfType('result', 'dsp_slow').find((frame) => frame['status'] === 'cancelled'),
      6000,
      'kill result',
    );
    expect(cancelled['error_message']).toBe('test_kill');
    await waitFor(() => !processIsAlive(firstPid), 4000, 'child process killed');

    // Revocation immediately closes and kills active processes with no reconnect.
    const registersBeforeRevoke = server.framesOfType('register').length;
    server.send(dispatchFrame('dsp_revoke', 'SLOW 撤销任务'));
    await waitFor(
      () =>
        server
          .framesOfType('dispatch_ack', 'dsp_revoke')
          .some((frame) => frame['accepted'] === true),
      6000,
      'revoked task ack',
    );
    await waitFor(() => existsSync(join(workspace, 'child.pid')), 6000, 'revoked child pid');
    const revokePid = Number.parseInt(readFileSync(join(workspace, 'child.pid'), 'utf8'), 10);
    expect(revokePid).toBeGreaterThan(0);
    const wsForRevoke = server.currentSocket();
    if (wsForRevoke) {
      server.sendOn(wsForRevoke, {
        type: 'revoked',
        protocol_version: '1.0',
        reason: 'device_revoked',
      });
      wsForRevoke.close(4003, 'revoked');
    }
    await waitFor(() => !processIsAlive(revokePid), 6000, 'revoked child process killed');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(server.framesOfType('register').length).toBe(registersBeforeRevoke);
  });

  it('treats an authenticated WebSocket 401 as revocation, stops reconnecting and kills local tasks', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-401-');
    const statePath = join(makeTemp('ailora-runner-state-401-'), 'state.json');
    const config = makeRunnerConfig(server, workspace, statePath);
    const client = new RunnerConnectionClient({ config });
    cleanups.push(() => client.stop());
    await client.start();
    await client.waitForReady(5000);
    server.send(dispatchFrame('dsp_401', 'SLOW 401静默撤销任务'));
    await waitFor(
      () =>
        server.framesOfType('dispatch_ack', 'dsp_401').some((frame) => frame['accepted'] === true),
      6000,
      '401 task ack',
    );
    await waitFor(() => existsSync(join(workspace, 'child.pid')), 6000, '401 child pid');
    const childPid = Number.parseInt(readFileSync(join(workspace, 'child.pid'), 'utf8'), 10);
    expect(childPid).toBeGreaterThan(0);
    const registersBefore = server.framesOfType('register').length;
    server.setRejectUpgrade(true);
    server.closeCurrentSocket();
    await waitFor(() => server.unauthorizedUpgrades > 0, 8000, '401 upgrade rejection');
    await waitFor(() => !processIsAlive(childPid), 6000, '401 child process killed');
    await waitFor(() => client.getActiveDispatchIds().length === 0, 4000, 'active cleared');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(server.unauthorizedUpgrades).toBeGreaterThan(0);
    expect(server.framesOfType('register').length).toBe(registersBefore);
    expect(client.isReady()).toBe(false);
  });

  it('reconnects after non-auth handshake responses such as 503 and 502', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-503-');
    const statePath = join(makeTemp('ailora-runner-state-503-'), 'state.json');
    const client = new RunnerConnectionClient({
      config: makeRunnerConfig(server, workspace, statePath),
    });
    cleanups.push(() => client.stop());
    await client.start();
    await client.waitForReady(5000);
    expect(server.framesOfType('register')).toHaveLength(1);
    server.queueUpgradeStatuses([503, 502]);
    server.closeCurrentSocket();
    await waitFor(
      () => server.framesOfType('register').length >= 2,
      8000,
      'reconnect after 503/502 handshake responses',
    );
    expect(server.rejectedUpgradeStatuses).toEqual([503, 502]);
    expect(client.isReady()).toBe(true);
  });

  it('keeps an idle CLI process alive across a transient disconnect and registers again', async () => {
    const distCli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
    expect(existsSync(distCli)).toBe(true);
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-idle-');
    const stateDir = makeTemp('ailora-runner-state-idle-');
    const configPath = join(stateDir, 'runner.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        server_url: server.wsUrl,
        pairing_code: 'p'.repeat(43),
        display_name: 'Idle CLI Runner',
        allow_insecure_loopback: true,
        allowed_workspaces: [workspace],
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
        state_path: join(stateDir, 'state.json'),
        heartbeat_ms: 1000,
        reconnect_min_ms: 50,
        reconnect_max_ms: 200,
        permission_timeout_ms: 5000,
        max_workspace_files: 200,
        max_artifact_bytes: 1024 * 1024,
      }),
    );
    const child = spawn(process.execPath, [distCli, '--config', configPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    });
    await waitFor(
      () => server.framesOfType('register').length >= 1,
      10_000,
      'idle CLI initial registration',
    );
    server.closeCurrentSocket();
    await waitFor(
      () => server.framesOfType('register').length >= 2,
      10_000,
      'idle CLI reconnect after server-side disconnect',
    );
    expect(child.exitCode).toBeNull();
    expect(stderr).not.toContain(TOKEN);
  });

  it('does not cache cancelled dispatches so the same dispatch id can restart on resume', async () => {
    const server = await startMockServer();
    cleanups.push(() => server.close());
    const workspace = makeTemp('ailora-runner-ws-resume-');
    const statePath = join(makeTemp('ailora-runner-state-resume-'), 'state.json');
    const config = makeRunnerConfig(server, workspace, statePath);
    const client = new RunnerConnectionClient({ config });
    cleanups.push(() => client.stop());
    await client.start();
    await client.waitForReady(5000);
    const frame = dispatchFrame('dsp_resume', 'SLOW 暂停恢复任务');
    server.send(frame);
    await waitFor(
      () =>
        server
          .framesOfType('dispatch_ack', 'dsp_resume')
          .some((received) => received['accepted'] === true),
      6000,
      'first resume dispatch ack',
    );
    await waitFor(() => existsSync(join(workspace, 'child.pid')), 6000, 'first child pid');
    server.send({
      type: 'kill',
      protocol_version: '1.0',
      dispatch_id: 'dsp_resume',
      reason: 'paused',
    });
    await waitFor(
      () =>
        server
          .framesOfType('result', 'dsp_resume')
          .some((result) => result['status'] === 'cancelled'),
      6000,
      'first cancelled result',
    );
    rmSync(join(workspace, 'child.pid'), { force: true });
    server.send(frame);
    await waitFor(
      () => server.framesOfType('dispatch_ack', 'dsp_resume').length >= 2,
      6000,
      'second dispatch ack',
    );
    expect(
      server
        .framesOfType('dispatch_ack', 'dsp_resume')
        .filter((received) => received['accepted'] === true).length,
    ).toBeGreaterThanOrEqual(2);
    await waitFor(() => existsSync(join(workspace, 'child.pid')), 6000, 'second child pid');
    server.send({
      type: 'kill',
      protocol_version: '1.0',
      dispatch_id: 'dsp_resume',
      reason: 'done_test',
    });
    await waitFor(
      () => server.framesOfType('result', 'dsp_resume').length >= 2,
      6000,
      'second cancelled result',
    );
  });
});
