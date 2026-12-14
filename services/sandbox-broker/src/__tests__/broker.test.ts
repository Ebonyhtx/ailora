import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrokerExecRequest } from '@ailora/protocol';
import {
  DEFAULT_SANDBOX_IMAGE,
  SandboxBrokerRuntime,
  buildHardenedDockerArgs,
  createBrokerHttpServer,
  verifyBrokerToken,
  type SandboxProcessRunner,
} from '../index.js';

const validReq: BrokerExecRequest = {
  job_id: 'job_001',
  run_id: 'run_001',
  image: DEFAULT_SANDBOX_IMAGE,
  command: ['node', 'script.js'],
  env_safe: { LANG: 'C.UTF-8' },
  timeout_ms: 5000,
  memory_mb: 256,
  cpus: 1.0,
  pids_limit: 64,
  workspace_subdir: 'tasks/run_001',
};

describe('@ailora/sandbox-broker policy & runtime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces immutable Docker security flags and rejects path traversal or secret env injection', () => {
    const built = buildHardenedDockerArgs(validReq, {
      dataHostDir: '/var/lib/ailora',
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
    });
    expect(built.dockerArgs).toContain('--network=none');
    expect(built.dockerArgs).toContain('--read-only');
    expect(built.dockerArgs).toContain('--cap-drop=ALL');
    expect(built.dockerArgs).toContain('--security-opt=no-new-privileges:true');
    expect(built.dockerArgs).toContain('--user=10001:10001');
    expect(built.dockerArgs).toContain('/var/lib/ailora/tasks/run_001:/workspace:rw');
    expect(built.dockerArgs.at(-1)).toBe('script.js');
    expect(built.dockerArgs).toContain(DEFAULT_SANDBOX_IMAGE);
    expect(DEFAULT_SANDBOX_IMAGE).toBe('ghcr.io/ebonyhtx/ailora-sandbox:latest');

    // The retired alpine image is never allowed by the default allowlist.
    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, image: 'alpine:3.20' },
        { dataHostDir: '/var/lib/ailora', allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, workspace_subdir: 'tasks/../vault' },
        { dataHostDir: '/var/lib/ailora', allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, env_safe: { AILORA_MASTER_KEY: 'leak' } },
        { dataHostDir: '/var/lib/ailora', allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, image: 'evil/untrusted:latest' },
        { dataHostDir: '/var/lib/ailora', allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();
  });

  it('verifies X-Ailora-Broker-Token in constant time and serves authenticated RPC routes', async () => {
    const secret = 'broker_shared_secret_32_bytes_min';
    expect(verifyBrokerToken(secret, secret)).toBe(true);
    expect(verifyBrokerToken('wrong', secret)).toBe(false);
    expect(verifyBrokerToken(undefined, secret)).toBe(false);

    const capturedArgs: string[][] = [];
    const runner: SandboxProcessRunner = {
      async runContainer(input) {
        capturedArgs.push([...input.dockerArgs]);
        return {
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          stdout: 'ok',
          stderr: '',
          truncated: false,
        };
      },
      async killContainer() {},
    };

    const runtime = new SandboxBrokerRuntime({
      dataHostDir: '/var/lib/ailora',
      runner,
    });
    const server = createBrokerHttpServer({ runtime, brokerSecret: secret });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const base = `http://127.0.0.1:${addr.port}`;

      const unauth = await fetch(`${base}/v1/health`);
      expect(unauth.status).toBe(401);

      const health = await fetch(`${base}/v1/health`, {
        headers: { 'x-ailora-broker-token': secret },
      });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: 'ok',
        active_jobs: 0,
        max_concurrent_jobs: 2,
        browser_active: false,
      });

      const execRes = await fetch(`${base}/v1/jobs/exec`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ailora-broker-token': secret,
        },
        body: JSON.stringify(validReq),
      });
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as { stdout: string; exit_code: number };
      expect(execBody.stdout).toBe('ok');
      expect(execBody.exit_code).toBe(0);
      expect(capturedArgs[0]).toContain('--network=none');
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ref-counts lazy browser sidecar and reaps after idle period', async () => {
    vi.useFakeTimers();
    let starts = 0;
    let stops = 0;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: '/var/lib/ailora',
      browserIdleReapMs: 5 * 60 * 1000,
      browserDriver: {
        async start() {
          starts += 1;
        },
        async stop() {
          stops += 1;
        },
      },
    });

    await runtime.acquireBrowser('run_1');
    await runtime.acquireBrowser('run_2');
    expect(starts).toBe(1);
    expect(runtime.getBrowserState()).toMatchObject({ active: true, refs: 2 });

    await runtime.releaseBrowser('run_1');
    expect(stops).toBe(0);
    await runtime.releaseBrowser('run_2');
    expect(runtime.getBrowserState()).toMatchObject({ active: true, refs: 0 });

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10);
    expect(stops).toBe(1);
    expect(runtime.getBrowserState().active).toBe(false);
  });
});
