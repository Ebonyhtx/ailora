#!/usr/bin/env node
/**
 * ADR-0071 Phase 5 deterministic runner integration gate.
 *
 * Boots the real runner HTTP/WS routes + RunnerRegistry over a loopback socket, spawns the real
 * `ailora-runner` CLI as a child process, pairs it with a one-time code, dispatches the fake ACP
 * agent through the real WebSocket channel, verifies streaming artifact staging, permission
 * round-trip, red-line rejection and revocation. No vendor CLI, network service or credential is
 * used; only loopback ws:// with explicit allow_insecure_loopback config.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SCRIPT_DIR);
const requireFromServer = createRequire(join(ROOT, 'apps/server/package.json'));

const SERVER_DIST = join(ROOT, 'apps/server/dist');
const RUNNER_DIST = join(ROOT, 'services/ailora-runner/dist');
const RUNNER_CLI = join(RUNNER_DIST, 'cli.js');
const FIXTURE = join(ROOT, 'services/ailora-runner/test-fixtures/fake-acp-agent.mjs');

function fail(message, extra) {
  const payload = { ok: false, error: message, ...(extra ? { details: extra } : {}) };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
}

async function importDist(rel) {
  return await import(pathToFileURL(join(SERVER_DIST, rel)).href);
}

function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const value = fn();
        if (value) {
          resolve(value);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

async function main() {
  if (!existsSync(RUNNER_CLI)) {
    fail('Build artifacts missing: run `pnpm build` before `pnpm e2e:runner`.');
    return;
  }
  const { Hono } = requireFromServer('hono');
  const { serve } = requireFromServer('@hono/node-server');
  const { createNodeWebSocket } = requireFromServer('@hono/node-ws');
  const dbMod = await importDist('db/index.js');
  const { openAiloraDatabase, runMigrations, listRunnerDevices, authenticateRunnerToken } = dbMod;
  const { RunnerRegistry } = await importDist('orchestrator/runner-registry.js');
  const { registerPublicRunnerRoutes, registerRunnerRoutes, registerRunnerWebSocketRoutes } =
    await importDist('interaction/routes/runner-routes.js');
  const { AuthAndPairingService } = await importDist('interaction/auth.js');
  const { getBearerToken, readSessionCookieToken } = await importDist(
    'interaction/routes/shared.js',
  );
  const { WorkerRuntime } = await importDist('worker/runtime.js');
  const { AcpWorkerBackend } = await importDist('worker/acp-runtime.js');

  const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-e2e-runner-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const runtimeWorkspace = join(tempRoot, 'runtime-ws');
  mkdirSync(runtimeWorkspace, { recursive: true });
  const dataDir = join(tempRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const registry = new RunnerRegistry({ db, dataDir, reconnectGraceMs: 5_000 });
  const deps = {
    db,
    runnerEnabled: true,
    runnerRegistry: registry,
    wsHub: { flushPendingEvents() {} },
  };
  const auth = new AuthAndPairingService(db);
  const userCreds = auth.issueDeviceCredentials({
    name: 'E2E Web User',
    platform: 'web',
    createWebSession: true,
  });
  const app = new Hono();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
  app.onError((err, c) => {
    const status =
      err && typeof err === 'object' && 'httpStatus' in err && typeof err.httpStatus === 'number'
        ? err.httpStatus
        : 500;
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'ERR_INTERNAL';
    return c.json(
      { success: false, error: { code, message: err instanceof Error ? err.message : 'error' } },
      status,
    );
  });
  registerPublicRunnerRoutes(app, deps);
  // Same real session/Bearer authentication middleware as createInteractionApp: every /api/*
  // route except public pairing redeem requires an authenticated device.
  app.use('/api/*', async (c, next) => {
    const session = auth.authenticateHttp({
      method: c.req.method,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: readSessionCookieToken(c, false),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
    });
    c.set('session', session);
    await next();
  });
  registerRunnerRoutes(app, deps);
  registerRunnerWebSocketRoutes(app, deps, upgradeWebSocket);

  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  injectWebSocket(server);
  await new Promise((resolve, reject) => {
    if (server.listening) resolve();
    else {
      server.once('listening', resolve);
      server.once('error', reject);
    }
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  let runnerChild = null;
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) });
    if (!ok)
      throw new Error(`Check failed: ${name}${detail ? ` (${JSON.stringify(detail)})` : ''}`);
  };

  try {
    const unauthCodeRes = await fetch(`${baseUrl}/api/runner/pairing-codes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    check(
      'unauthenticated pairing code creation rejected',
      unauthCodeRes.status === 401,
      unauthCodeRes.status,
    );
    const codeRes = await fetch(`${baseUrl}/api/runner/pairing-codes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${userCreds.deviceToken}`,
      },
      body: JSON.stringify({ ttl_seconds: 300 }),
    });
    check('authenticated pairing code creation ok', codeRes.status === 201, codeRes.status);
    const pairing = await codeRes.json();
    const configPath = join(tempRoot, 'runner.config.json');
    const statePath = join(tempRoot, 'runner-state.json');
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          server_url: `ws://127.0.0.1:${port}`,
          pairing_code: pairing.pairing_code,
          display_name: 'E2E Runner',
          allow_insecure_loopback: true,
          allowed_workspaces: [workspace, runtimeWorkspace],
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
          reconnect_min_ms: 100,
          reconnect_max_ms: 500,
          permission_timeout_ms: 8000,
          max_workspace_files: 100,
          max_artifact_bytes: 1024 * 1024,
        },
        null,
        2,
      ),
    );
    const runnerEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? process.env.USERPROFILE ?? '',
      USERPROFILE: process.env.USERPROFILE ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
      TEMP: process.env.TEMP ?? tmpdir(),
      TMP: process.env.TMP ?? tmpdir(),
      FAKE_LOCAL_CREDENTIAL: 'sk-e2e-secret-should-not-leak',
    };
    runnerChild = spawn(process.execPath, [RUNNER_CLI, '--config', configPath], {
      cwd: ROOT,
      env: runnerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let runnerStderr = '';
    runnerChild.stderr.on('data', (chunk) => {
      runnerStderr = `${runnerStderr}${chunk.toString('utf8')}`.slice(-4000);
    });

    const devices = await waitFor(
      () => {
        const rows = listRunnerDevices(db);
        return rows.length === 1 ? rows : null;
      },
      10_000,
      'runner pairing',
    );
    const deviceId = devices[0].id;
    await waitFor(() => existsSync(statePath), 5_000, 'runner state file');
    const deviceToken = JSON.parse(readFileSync(statePath, 'utf8')).device_token;
    check(
      'pairing persisted hashed token only',
      authenticateRunnerToken(db, deviceToken)?.id === deviceId,
    );
    check(
      'device token never stored raw',
      JSON.stringify(devices[0]) !== '' &&
        db.prepare('SELECT token_hash FROM runner_devices WHERE id = ?').get(deviceId)
          .token_hash !== deviceToken,
    );
    check(
      'pairing response persisted, pairing code not in runner state',
      !readFileSync(statePath, 'utf8').includes(pairing.pairing_code),
    );
    await waitFor(() => registry.isOnline(deviceId), 10_000, 'runner registration');
    check('runner registered over authenticated /ws/runner', registry.isOnline(deviceId));
    check(
      'runner profiles advertised without local command',
      !JSON.stringify(registry.listProfiles()).includes(FIXTURE),
    );

    const seedRun = (id) => {
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           created_at, updated_at
         ) VALUES (?, 'thread_main', ?, ?, 'E2E runner task', 'react', 'running', 'acp', ?, ?)`,
      ).run(id, `idem_${id}`, `tr_${id}`, new Date().toISOString(), new Date().toISOString());
    };

    const dispatch = async (runId, intent) => {
      seedRun(runId);
      return await registry.dispatch(deviceId, {
        runId,
        profileId: 'fake-coder',
        title: 'E2E runner task',
        intent,
        acceptanceCriteria: ['result.md'],
        timeoutMs: 15_000,
        maxCostUsd: 1,
        workspace,
      });
    };

    // 1) Normal ACP run: sanitized env + artifact upload/staging.
    const envOutcome = await dispatch('run_e2e_env', 'ENV_PROBE 检查环境');
    check('ENV_PROBE completed', envOutcome.kind === 'completed', envOutcome);
    const envPaths = envOutcome.artifacts.map((a) => a.path).sort();
    check(
      'ENV_PROBE artifacts uploaded',
      envPaths.includes('env-probe.txt') && envPaths.includes('result.md'),
      envPaths,
    );
    const envProbe = envOutcome.artifacts.find((a) => a.path === 'env-probe.txt');
    check('child env sanitized', readFileSync(envProbe.absolutePath, 'utf8') === 'clean=true');
    check(
      'artifact staging isolate + no secret leak',
      envProbe.stagingRelPath.startsWith('tasks/run_e2e_env/incoming/') &&
        !JSON.stringify(envOutcome).includes('sk-e2e-secret-should-not-leak') &&
        !runnerStderr.includes('sk-e2e-secret-should-not-leak'),
    );
    check(
      'run linked to runner device after ack',
      db.prepare('SELECT runner_device_id FROM runs WHERE id = ?').get('run_e2e_env')
        .runner_device_id === deviceId,
    );

    // 1b) Real WorkerRuntime + AcpWorkerBackend path (not only direct registry dispatch).
    // Dispatch workspaces must be exact canonical allowed roots, so this selects the second
    // allowlisted root rather than a nested subdirectory.
    const runtime = new WorkerRuntime(new AcpWorkerBackend({ registry }));
    const runtimeResult = await runtime.execute(
      {
        runId: 'run_e2e_runtime',
        threadId: 'thread_main',
        traceId: 'tr_e2e_runtime',
        title: 'WorkerRuntime E2E',
        intent: 'ENV_PROBE 通过 WorkerRuntime 执行',
        mode: 'react',
        adapter: 'acp',
        acceptanceCriteria: ['result.md'],
        workspaceSubdir: 'runs/run_e2e_runtime',
        maxRounds: 1,
        maxCostUsd: 1,
        timeoutMs: 15_000,
        inputRefs: [],
        metadata: {
          runtime_backend: 'acp',
          target_agent: 'fake-coder',
          runner_device_id: deviceId,
          runner_profile_id: 'fake-coder',
          runner_workspace: runtimeWorkspace,
        },
      },
      {
        db,
        dataDir,
        gateway: {},
        approvalGate: {},
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    check(
      'WorkerRuntime ACP backend completes and stages deliverables',
      runtimeResult.status === 'completed' &&
        runtimeResult.artifacts.some((artifact) => artifact.path === 'env-probe.txt'),
      {
        status: runtimeResult.status,
        error: runtimeResult.errorCode,
        artifacts: runtimeResult.artifacts.map((artifact) => artifact.path),
      },
    );

    // 2) Permission round-trip via registry (same dispatch) -> approved artifact.
    const permDispatchId = registry.makeDispatchId({ runId: 'run_e2e_perm', briefVersion: 1 });
    seedRun('run_e2e_perm');
    const permFirst = await registry.dispatch(deviceId, {
      runId: 'run_e2e_perm',
      profileId: 'fake-coder',
      title: 'E2E permission task',
      intent: 'ASK_PERMISSION 写文件',
      acceptanceCriteria: ['result-permission.md'],
      timeoutMs: 15_000,
      maxCostUsd: 1,
      workspace,
    });
    check(
      'permission request bridged',
      permFirst.kind === 'permission_request' &&
        permFirst.request.tool_kind === 'edit' &&
        permFirst.request.red_line === false,
      permFirst,
    );
    const permResumed = registry.resumePermission(permDispatchId, 'approved', 'e2e approved');
    const permDone = await permResumed;
    check('permission approved completion', permDone.kind === 'completed', permDone);
    const permArtifact = permDone.artifacts.find((a) => a.path === 'result-permission.md');
    check(
      'permission artifact materialized in runner workspace and staged',
      permArtifact && readFileSync(permArtifact.absolutePath, 'utf8').includes('approved'),
    );

    // 3) Red-line payment request: flagged high risk and rejection cancels task.
    seedRun('run_e2e_redline');
    const redlineDispatchId = registry.makeDispatchId({
      runId: 'run_e2e_redline',
      briefVersion: 1,
    });
    const redlineFirst = await registry.dispatch(deviceId, {
      runId: 'run_e2e_redline',
      profileId: 'fake-coder',
      title: 'E2E red-line task',
      intent: 'REDLINE_PAYMENT 支付请求',
      acceptanceCriteria: ['result-permission.md'],
      timeoutMs: 15_000,
      maxCostUsd: 1,
      workspace,
    });
    check(
      'red-line payment permission flagged',
      redlineFirst.kind === 'permission_request' &&
        redlineFirst.request.red_line === true &&
        redlineFirst.request.risk_tier === 'high' &&
        redlineFirst.request.red_line_reasons.includes('payment'),
      redlineFirst,
    );
    const redlineResumed = registry.resumePermission(
      redlineDispatchId,
      'changes_requested',
      'deny payment',
    );
    const redlineDone = await redlineResumed;
    check('red-line rejection cancels runner task', redlineDone.kind === 'cancelled', redlineDone);

    // 4) Revocation over HTTP requires a real authenticated session and closes the runner.
    const unauthDelete = await fetch(
      `${baseUrl}/api/runner/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    );
    check('unauthenticated revoke rejected', unauthDelete.status === 401, unauthDelete.status);
    check('device still present after unauthenticated revoke', registry.isOnline(deviceId));
    const deleteRes = await fetch(`${baseUrl}/api/runner/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${userCreds.deviceToken}` },
    });
    check('revoke HTTP route ok', deleteRes.ok, await deleteRes.text());
    await waitFor(() => !registry.isOnline(deviceId), 5_000, 'runner disconnect after revoke');
    check('revoked token invalid', authenticateRunnerToken(db, deviceToken) === null);
    check('runner device marked revoked', Boolean(listRunnerDevices(db)[0]?.revoked_at));
    await waitFor(
      () => runnerChild.exitCode !== null || runnerChild.signalCode !== null,
      5_000,
      'runner CLI exit after revoke',
    );

    const summary = {
      ok: true,
      checks: checks.length,
      passed: checks.filter((c) => c.ok).length,
      runner_alive_after_revoke: runnerChild.exitCode === null && runnerChild.signalCode === null,
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    try {
      await registry.shutdown();
    } catch {
      // ignore
    }
    try {
      runnerChild?.kill();
    } catch {
      // ignore
    }
    try {
      await new Promise((resolve) => server.close(() => resolve()));
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  fail(
    err instanceof Error ? err.message : String(err),
    err instanceof Error ? err.stack : undefined,
  );
});
