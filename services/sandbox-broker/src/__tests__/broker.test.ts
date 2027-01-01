import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  buildBrokerExecApprovalPayload,
  buildBrokerJobControlApprovalPayload,
  buildBrokerJobStartApprovalPayload,
  type BrokerExecInput,
  type BrokerExecRequest,
  type BrokerJobControlRequest,
  type BrokerJobStartInput,
  type BrokerJobStartRequest,
} from '@ailora/protocol';
import {
  MAX_SANDBOX_OUTPUT_BYTES,
  PERSISTENT_JOB_EXPIRED_RETENTION_MS,
  SANDBOX_GID,
  SANDBOX_UID,
  DockerCliRunner,
  SandboxBrokerRuntime,
  buildHardenedDockerArgs,
  buildHardenedPersistentDockerArgs,
  classifyDockerRunFailure,
  createBrokerHttpServer,
  extractPortsFromOutput,
  resolveSandboxPrimaryGid,
  verifyApprovalEnvelope,
  verifyBrokerApprovalToken,
  verifyBrokerToken,
  type PersistentContainerHandle,
  type PersistentContainerOutput,
  type PersistentSandboxProcessRunner,
  type SandboxProcessRunner,
} from '../index.js';
import { BrokerEnvSchema, resolveBrokerBuildNetworkConfig } from '../env.js';

const BROKER_SECRET = 'broker_shared_secret_32_bytes_min';
const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'ailora-broker-data-'));

afterAll(() => {
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

function captureError(fn: () => unknown): AiloraError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AiloraError);
    return error as AiloraError;
  }
  throw new Error('Expected function to throw AiloraError');
}

async function captureRejection<T>(promise: Promise<T>, code: string): Promise<AiloraError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AiloraError);
    expect((error as AiloraError).code).toBe(code);
    return error as AiloraError;
  }
  throw new Error(`Expected rejection with ${code}`);
}

function expectSandboxUserAndGroup(dockerArgs: readonly string[]): void {
  const brokerGid =
    process.platform !== 'win32' && typeof process.getgid === 'function'
      ? process.getgid()
      : undefined;
  const expectedGid = resolveSandboxPrimaryGid(brokerGid);
  expect(dockerArgs).toContain(`--user=${SANDBOX_UID}:${expectedGid}`);
  const groupAddIndex = dockerArgs.indexOf('--group-add');
  if (expectedGid === SANDBOX_GID) {
    expect(groupAddIndex).toBe(-1);
  } else {
    expect(groupAddIndex).toBeGreaterThan(-1);
    expect(dockerArgs.slice(groupAddIndex, groupAddIndex + 2)).toEqual([
      '--group-add',
      String(SANDBOX_GID),
    ]);
  }
}

const baseExecInput: BrokerExecInput = {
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

function omitApprovalToken<T extends { readonly approval_token?: string }>(
  request: T,
): Omit<T, 'approval_token'> {
  const copy = { ...request };
  delete (copy as { approval_token?: string }).approval_token;
  return copy as Omit<T, 'approval_token'>;
}

function makeExecRequest(
  options: {
    readonly overrides?: Partial<BrokerExecRequest> | undefined;
    readonly secret?: string | undefined;
    readonly expiresAtMs?: number | undefined;
    readonly token?: string | undefined;
  } = {},
): BrokerExecRequest {
  const expiresAtMs = options.expiresAtMs ?? Date.now() + 60_000;
  const merged: BrokerExecRequest = {
    ...baseExecInput,
    use_case: 'worker_shell_exec',
    approval_id: 'apr_test_exec',
    approval_expires_at_ms: expiresAtMs,
    approval_token: '0'.repeat(64),
    ...options.overrides,
  };
  const unsigned = omitApprovalToken(merged);
  const payload = buildBrokerExecApprovalPayload(unsigned);
  const token = options.token ?? sign(options.secret ?? BROKER_SECRET, payload);
  return { ...unsigned, approval_token: token };
}

const baseJobStartInput: BrokerJobStartInput = {
  job_id: 'job_persist_1',
  run_id: 'run_001',
  image: DEFAULT_SANDBOX_IMAGE,
  command: ['sh'],
  env_safe: { TERM: 'dumb' },
  memory_mb: 512,
  cpus: 1.0,
  pids_limit: 128,
  workspace_subdir: 'tasks/run_001',
  ttl_ms: 60_000,
};

function makeJobStartRequest(
  options: {
    readonly overrides?: Partial<BrokerJobStartRequest> | undefined;
    readonly secret?: string | undefined;
    readonly expiresAtMs?: number | undefined;
    readonly token?: string | undefined;
  } = {},
): BrokerJobStartRequest {
  const expiresAtMs = options.expiresAtMs ?? Date.now() + 60_000;
  const merged: BrokerJobStartRequest = {
    ...baseJobStartInput,
    use_case: 'worker_shell_job',
    approval_id: 'apr_test_job_start',
    approval_expires_at_ms: expiresAtMs,
    approval_token: '0'.repeat(64),
    ...options.overrides,
  };
  const unsigned = omitApprovalToken(merged);
  const payload = buildBrokerJobStartApprovalPayload(unsigned);
  const token = options.token ?? sign(options.secret ?? BROKER_SECRET, payload);
  return { ...unsigned, approval_token: token };
}

function makeControlRequest(
  operation: 'job_poll' | 'job_write' | 'job_kill' | 'job_list',
  input: {
    readonly job_id: string;
    readonly run_id: string;
    readonly use_case?: string | undefined;
    readonly approval_id?: string | undefined;
    readonly input_text?: string | undefined;
    readonly timeout_ms?: number | undefined;
  },
  options: {
    readonly secret?: string | undefined;
    readonly expiresAtMs?: number | undefined;
    readonly token?: string | undefined;
  } = {},
): BrokerJobControlRequest {
  const expiresAtMs = options.expiresAtMs ?? Date.now() + 60_000;
  const base = {
    job_id: input.job_id,
    run_id: input.run_id,
    use_case: input.use_case ?? 'worker_shell_job',
    approval_id: input.approval_id ?? 'apr_test_job_control',
    approval_expires_at_ms: expiresAtMs,
    ...(input.input_text !== undefined ? { input_text: input.input_text } : {}),
    ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
  };
  const payload = buildBrokerJobControlApprovalPayload(operation, base);
  return {
    ...base,
    approval_token: options.token ?? sign(options.secret ?? BROKER_SECRET, payload),
  };
}

class FakePersistentHandle implements PersistentContainerHandle {
  output = '';
  exitCode: number | null = null;
  failed = false;
  killed = 0;
  killFailures = 0;
  readonly written: string[] = [];

  constructor(readonly containerName: string) {}

  writeStdin(text: string): void {
    if (this.killed > 0 || this.exitCode !== null) {
      throw new AiloraError('ERR_CONFLICT', 'Fake persistent container is not running');
    }
    this.written.push(text);
  }

  poll(): PersistentContainerOutput {
    return {
      output: this.output,
      outputBytes: Buffer.byteLength(this.output, 'utf8'),
      outputTruncated: false,
      exitCode: this.exitCode,
      ...(this.failed ? { failed: true } : {}),
    };
  }

  async kill(): Promise<void> {
    if (this.killFailures > 0) {
      this.killFailures -= 1;
      throw new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'simulated container kill failure');
    }
    this.killed += 1;
  }
}

class FakePersistentRunner implements PersistentSandboxProcessRunner {
  readonly starts: Array<{
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
  }> = [];
  readonly handles: FakePersistentHandle[] = [];

  async startPersistentContainer(input: {
    readonly containerName: string;
    readonly dockerArgs: readonly string[];
    readonly maxOutputBytes: number;
  }): Promise<PersistentContainerHandle> {
    this.starts.push({
      containerName: input.containerName,
      dockerArgs: [...input.dockerArgs],
    });
    const handle = new FakePersistentHandle(input.containerName);
    this.handles.push(handle);
    return handle;
  }
}

describe('@ailora/sandbox-broker policy & runtime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces plugin data quota at precheck and aborts jobs that exceed it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-plugin-'));
    try {
      mkdirSync(join(dir, 'workspace', 'plugins', 'demo'), { recursive: true });
      writeFileSync(join(dir, 'workspace', 'plugins', 'demo', 'plugin.json'), '{}');
      const dataDir = join(dir, 'workspace', 'plugin-data', 'demo');
      mkdirSync(dataDir, { recursive: true });

      const req = makeExecRequest({
        overrides: {
          plugin_mount: { name: 'demo', data_quota_mb: 1 },
        },
      });

      const built = buildHardenedDockerArgs(req, {
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
      });
      expect(built.dockerArgs.join(' ')).toContain('/plugin-root:ro');
      expect(built.dockerArgs.join(' ')).toContain('/plugin-data:rw');
      expect(built.dockerArgs.join(' ')).toContain('AILORA_PLUGIN_DATA_QUOTA_MB=1');
      expect(built.pluginDataGuard?.quotaBytes).toBe(1024 * 1024);

      // Already-oversized plugin data fails before any container starts.
      writeFileSync(join(dataDir, 'huge.bin'), Buffer.alloc(1024 * 1024 + 16));
      expect(() =>
        buildHardenedDockerArgs(req, {
          dataHostDir: dir,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
        }),
      ).toThrowError(/quota/i);
      rmSync(join(dataDir, 'huge.bin'));

      // A job that grows plugin data past the quota is aborted mid-execution.
      let aborted = false;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        runner: {
          async runContainer(input) {
            writeFileSync(join(dataDir, 'grow.bin'), Buffer.alloc(1024 * 1024 + 32));
            await new Promise<void>((resolve) => {
              if (input.signal.aborted) {
                aborted = true;
                resolve();
                return;
              }
              input.signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return {
              exitCode: 0,
              timedOut: false,
              oomKilled: false,
              stdout: '',
              stderr: '',
              truncated: false,
            };
          },
          async killContainer() {},
        },
      });
      await captureRejection(runtime.execJob(req), 'ERR_SANDBOX_PATH_VIOLATION');
      expect(aborted).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces immutable Docker security flags and rejects path traversal or secret env injection', () => {
    expect(resolveSandboxPrimaryGid(1001)).toBe(1001);
    expect(resolveSandboxPrimaryGid(0)).toBe(SANDBOX_GID);
    expect(resolveSandboxPrimaryGid(-1)).toBe(SANDBOX_GID);
    expect(resolveSandboxPrimaryGid(Number.NaN)).toBe(SANDBOX_GID);
    expect(resolveSandboxPrimaryGid(undefined)).toBe(SANDBOX_GID);
    const validReq = makeExecRequest();
    const built = buildHardenedDockerArgs(validReq, {
      dataHostDir: TEST_DATA_ROOT,
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
    });
    expect(built.dockerArgs).toContain('--pull=never');
    expect(built.dockerArgs).toContain('--network=none');
    expect(built.dockerArgs).toContain('--read-only');
    expect(built.dockerArgs).toContain('--cap-drop=ALL');
    expect(built.dockerArgs).toContain('--security-opt=no-new-privileges:true');
    expectSandboxUserAndGroup(built.dockerArgs);
    expect(built.dockerArgs).toContain(`${join(TEST_DATA_ROOT, 'tasks', 'run_001')}:/workspace:rw`);
    expect(built.dockerArgs.at(-1)).toBe('script.js');
    expect(built.dockerArgs).toContain(DEFAULT_SANDBOX_IMAGE);
    expect(DEFAULT_SANDBOX_IMAGE).toBe('ghcr.io/ebonyhtx/ailora-sandbox:latest');

    // The retired alpine image is never allowed by the default allowlist.
    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, image: 'alpine:3.20' },
        { dataHostDir: TEST_DATA_ROOT, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, workspace_subdir: 'tasks/../vault' },
        { dataHostDir: TEST_DATA_ROOT, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, env_safe: { AILORA_MASTER_KEY: 'leak' } },
        { dataHostDir: TEST_DATA_ROOT, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();

    expect(() =>
      buildHardenedDockerArgs(
        { ...validReq, image: 'evil/untrusted:latest' },
        { dataHostDir: TEST_DATA_ROOT, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      ),
    ).toThrowError();
  });

  it('enforces the opt-in package profile, requires a configured mirror and pins manager registries', () => {
    const validReq = makeExecRequest();
    const packageReq = {
      ...validReq,
      network_profile: 'package' as const,
      package_cache: true,
    };
    expect(
      captureError(() =>
        buildHardenedDockerArgs(packageReq, {
          dataHostDir: TEST_DATA_ROOT,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          packageCacheHostDir: join(TEST_DATA_ROOT, 'cache', 'packages'),
        }),
      ).code,
    ).toBe('ERR_SANDBOX_PACKAGE_NETWORK_DISABLED');
    expect(
      captureError(() =>
        buildHardenedDockerArgs(packageReq, {
          dataHostDir: TEST_DATA_ROOT,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          allowPackageNetwork: true,
        }),
      ).code,
    ).toBe('ERR_SANDBOX_PACKAGE_REGISTRY_MISSING');
    expect(
      captureError(() =>
        buildHardenedDockerArgs(packageReq, {
          dataHostDir: TEST_DATA_ROOT,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          allowPackageNetwork: true,
          packageCacheHostDir: join(TEST_DATA_ROOT, 'cache', 'packages'),
          packageRegistryUrl: 'file:///tmp/not-http',
        }),
      ).code,
    ).toBe('ERR_SANDBOX_PACKAGE_REGISTRY_INVALID');
    expect(
      captureError(() =>
        buildHardenedDockerArgs(
          { ...validReq, package_cache: true },
          {
            dataHostDir: TEST_DATA_ROOT,
            allowedImages: [DEFAULT_SANDBOX_IMAGE],
          },
        ),
      ).code,
    ).toBe('ERR_SANDBOX_PACKAGE_CACHE_MISSING');

    const built = buildHardenedDockerArgs(packageReq, {
      dataHostDir: TEST_DATA_ROOT,
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
      allowPackageNetwork: true,
      packageCacheHostDir: join(TEST_DATA_ROOT, 'cache', 'packages'),
      packageRegistryUrl: 'https://mirror.example.test/npm/',
      egressNetworkName: 'ailora-egress-net',
      egressProxyUrl: 'http://token:x@ailora-egress-proxy:3128',
    });
    expect(built.dockerArgs).toContain('--network=ailora-egress-net');
    expect(built.dockerArgs).toContain('HTTP_PROXY=http://token:x@ailora-egress-proxy:3128');
    expect(built.dockerArgs).toContain('--read-only');
    expect(built.dockerArgs).toContain('--cap-drop=ALL');
    expect(built.dockerArgs).toContain(`${join(TEST_DATA_ROOT, 'cache', 'packages')}:/cache:rw`);
    expect(built.dockerArgs).toContain('NPM_CONFIG_REGISTRY=https://mirror.example.test/npm/');
    expect(built.dockerArgs).toContain('YARN_REGISTRY=https://mirror.example.test/npm/');
    expect(built.dockerArgs.some((arg) => arg.startsWith('PIP_INDEX_URL='))).toBe(false);
    expect(built.dockerArgs).toContain('AILORA_PACKAGE_CACHE=/cache');
  });

  it('maps container-local plugin and package mounts to host paths for the Docker daemon', () => {
    const containerDir = mkdtempSync(join(tmpdir(), 'ailora-broker-container-'));
    const escapeDir = mkdtempSync(join(tmpdir(), 'ailora-plugin-escape-'));
    try {
      mkdirSync(join(containerDir, 'workspace', 'plugins', 'demo'), { recursive: true });
      writeFileSync(join(containerDir, 'workspace', 'plugins', 'demo', 'plugin.json'), '{}');
      const hostDir = '/srv/ailora-data';
      const built = buildHardenedDockerArgs(
        makeExecRequest({ overrides: { plugin_mount: { name: 'demo', data_quota_mb: 8 } } }),
        {
          dataHostDir: hostDir,
          dataContainerDir: containerDir,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
        },
      );
      const joined = built.dockerArgs.join(' ');
      expect(joined).toContain(`${hostDir}/workspace/plugins/demo:/plugin-root:ro`);
      expect(joined).toContain(`${hostDir}/workspace/plugin-data/demo:/plugin-data:rw`);
      expect(joined).toContain(`${hostDir}/tasks/run_001:/workspace:rw`);
      expect(built.dockerArgs).toContain('AILORA_PLUGIN_ROOT=/plugin-root');
      expect(built.dockerArgs).toContain('CLAUDE_PLUGIN_ROOT=/plugin-root');
      expect(joined).not.toContain(containerDir);

      const packageBuilt = buildHardenedDockerArgs(
        makeExecRequest({ overrides: { network_profile: 'package', package_cache: true } }),
        {
          dataHostDir: hostDir,
          dataContainerDir: TEST_DATA_ROOT,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          allowPackageNetwork: true,
          packageCacheHostDir: join(TEST_DATA_ROOT, 'cache', 'packages'),
          packageCacheBindHostDir: `${hostDir}/cache/packages`,
          packageRegistryUrl: 'https://mirror.example.test/npm/',
          egressNetworkName: 'ailora-egress-net',
          egressProxyUrl: 'http://token:x@ailora-egress-proxy:3128',
        },
      );
      expect(packageBuilt.dockerArgs.join(' ')).toContain(`${hostDir}/cache/packages:/cache:rw`);

      // Escape through a symlinked plugin snapshot is rejected even with mapped dirs.
      let symlinkCreated = false;
      try {
        symlinkSync(escapeDir, join(containerDir, 'workspace', 'plugins', 'evil'));
        symlinkCreated = true;
      } catch (err) {
        // Symlink creation can fail on unprivileged Windows; Linux/macOS must create it so the
        // containment assertion below is never silently skipped.
        if (process.platform !== 'win32' || err instanceof AiloraError) throw err;
      }
      if (symlinkCreated) {
        const error = captureError(() =>
          buildHardenedDockerArgs(
            makeExecRequest({ overrides: { plugin_mount: { name: 'evil' } } }),
            {
              dataHostDir: hostDir,
              dataContainerDir: containerDir,
              allowedImages: [DEFAULT_SANDBOX_IMAGE],
            },
          ),
        );
        expect(error.code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      } else {
        expect(process.platform).toBe('win32');
      }
    } finally {
      rmSync(escapeDir, { recursive: true, force: true });
      rmSync(containerDir, { recursive: true, force: true });
    }
  });

  it('binds resolved real plugin paths and rejects escaped plugin-data symlinks', () => {
    const containerDir = mkdtempSync(join(tmpdir(), 'ailora-broker-realpath-'));
    const escapeDir = mkdtempSync(join(tmpdir(), 'ailora-plugin-data-escape-'));
    try {
      mkdirSync(join(containerDir, 'workspace', 'plugins', 'real-demo'), { recursive: true });
      writeFileSync(join(containerDir, 'workspace', 'plugins', 'real-demo', 'plugin.json'), '{}');
      mkdirSync(join(containerDir, 'workspace', 'plugin-data', 'real-data'), { recursive: true });
      let linked = false;
      try {
        symlinkSync('real-demo', join(containerDir, 'workspace', 'plugins', 'demo'));
        symlinkSync('real-data', join(containerDir, 'workspace', 'plugin-data', 'demo'));
        linked = true;
      } catch (err) {
        if (process.platform !== 'win32' || err instanceof AiloraError) throw err;
      }
      if (linked) {
        const hostDir = '/srv/ailora-data';
        const built = buildHardenedDockerArgs(
          makeExecRequest({ overrides: { plugin_mount: { name: 'demo', data_quota_mb: 8 } } }),
          {
            dataHostDir: hostDir,
            dataContainerDir: containerDir,
            allowedImages: [DEFAULT_SANDBOX_IMAGE],
          },
        );
        const joined = built.dockerArgs.join(' ');
        expect(joined).toContain(`${hostDir}/workspace/plugins/real-demo:/plugin-root:ro`);
        expect(joined).toContain(`${hostDir}/workspace/plugin-data/real-data:/plugin-data:rw`);
        expect(joined).not.toContain(`${hostDir}/workspace/plugins/demo:/plugin-root`);
      } else {
        expect(process.platform).toBe('win32');
      }

      mkdirSync(join(containerDir, 'workspace', 'plugins', 'evil'), { recursive: true });
      writeFileSync(join(containerDir, 'workspace', 'plugins', 'evil', 'plugin.json'), '{}');
      let evilLinked = false;
      try {
        symlinkSync(escapeDir, join(containerDir, 'workspace', 'plugin-data', 'evil'));
        evilLinked = true;
      } catch (err) {
        if (process.platform !== 'win32' || err instanceof AiloraError) throw err;
      }
      if (evilLinked) {
        const error = captureError(() =>
          buildHardenedDockerArgs(
            makeExecRequest({ overrides: { plugin_mount: { name: 'evil' } } }),
            {
              dataHostDir: '/srv/ailora-data',
              dataContainerDir: containerDir,
              allowedImages: [DEFAULT_SANDBOX_IMAGE],
            },
          ),
        );
        expect(error.code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      } else {
        expect(process.platform).toBe('win32');
      }
    } finally {
      rmSync(escapeDir, { recursive: true, force: true });
      rmSync(containerDir, { recursive: true, force: true });
    }
  });

  it('preflights Docker/image readiness before spawning jobs and rejects missing images or daemon outages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-preflight-'));
    try {
      let runnerCalls = 0;
      const runner: SandboxProcessRunner = {
        async runContainer() {
          runnerCalls += 1;
          return {
            exitCode: 0,
            timedOut: false,
            oomKilled: false,
            stdout: '',
            stderr: '',
            truncated: false,
          };
        },
        async killContainer() {},
      };
      const fakePersistent = new FakePersistentRunner();
      const altImage = 'ghcr.io/ebonyhtx/ailora-sandbox:alt';
      const probedImages: string[] = [];
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE, altImage],
        runner,
        persistentRunner: fakePersistent,
        dockerHealthProbe: async (image) => {
          probedImages.push(image);
          return image === DEFAULT_SANDBOX_IMAGE
            ? { dockerReady: true, sandboxImagePresent: true }
            : { dockerReady: true, sandboxImagePresent: false };
        },
      });
      const missing = await captureRejection(
        runtime.execJob(makeExecRequest({ overrides: { image: altImage } })),
        'ERR_SANDBOX_IMAGE_MISSING',
      );
      expect(missing.httpStatus).toBe(503);
      expect(runnerCalls).toBe(0);
      expect(probedImages).toEqual([altImage]);
      await captureRejection(
        runtime.startJob(makeJobStartRequest({ overrides: { image: altImage } })),
        'ERR_SANDBOX_IMAGE_MISSING',
      );
      expect(fakePersistent.starts).toHaveLength(0);

      const downRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        runner,
        dockerHealthProbe: async () => ({ dockerReady: false, sandboxImagePresent: false }),
      });
      await captureRejection(
        downRuntime.execJob(makeExecRequest()),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      await captureRejection(
        downRuntime.startJob(makeJobStartRequest()),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      expect(runnerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preflights network_profile=package in strict order before egress token issuance on execJob and startJob (ADR-0086)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-pkg-preflight-'));
    const cacheDir = join(dir, 'cache/packages');
    mkdirSync(cacheDir, { recursive: true });
    const dockerReadyProbe = async () => ({ dockerReady: true, sandboxImagePresent: true });
    let execCalls = 0;
    let lastExecArgs: readonly string[] = [];
    const runner: SandboxProcessRunner = {
      async runContainer(input) {
        execCalls += 1;
        lastExecArgs = input.dockerArgs;
        return {
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          stdout: 'installed ok',
          stderr: '',
          truncated: false,
        };
      },
      async killContainer() {},
    };
    const issuedTokens: Array<{
      readonly jobId: string;
      readonly runId: string;
      readonly allowlist: readonly string[];
      readonly allowedPorts?: readonly number[] | undefined;
    }> = [];
    const revokedTokens: string[] = [];
    const makeTrackingDisabledEgress = () => ({
      enabled: false,
      async ensureReady() {},
      getNetworkName() {
        return '';
      },
      async issueToken(input: {
        readonly jobId: string;
        readonly runId: string;
        readonly allowlist: readonly string[];
        readonly allowedPorts?: readonly number[] | undefined;
        readonly ttlMs: number;
      }) {
        issuedTokens.push(input);
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Egress proxy is not configured on this broker',
        );
      },
      async revokeToken(tokenId: string) {
        revokedTokens.push(tokenId);
      },
      activeTokenCount() {
        return 0;
      },
      async health() {
        return {
          enabled: false,
          network_name: null,
          proxy_container: null,
          proxy_running: false,
          active_tokens: 0,
        };
      },
      async shutdown() {},
    });

    const pkgExecReq = (jobId: string, packageCache = true) =>
      makeExecRequest({
        overrides: {
          job_id: jobId,
          use_case: 'worker_package_install',
          sandbox_profile: 'build',
          network_profile: 'package',
          package_cache: packageCache,
        },
      });
    const pkgStartReq = (jobId: string, packageCache = true) =>
      makeJobStartRequest({
        overrides: {
          job_id: jobId,
          use_case: 'worker_package_install',
          sandbox_profile: 'build',
          network_profile: 'package',
          package_cache: packageCache,
        },
      });

    try {
      // 1. Package network disabled -> ERR_SANDBOX_PACKAGE_NETWORK_DISABLED (never masked by egress/registry)
      const disabledRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowPackageNetwork: false,
        runner,
        persistentRunner: new FakePersistentRunner(),
        egressManager: makeTrackingDisabledEgress(),
        dockerHealthProbe: dockerReadyProbe,
      });
      await captureRejection(
        disabledRuntime.execJob(pkgExecReq('job_pkg_disabled')),
        'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
      );
      await captureRejection(
        disabledRuntime.startJob(pkgStartReq('job_pkg_disabled_start')),
        'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
      );
      expect(issuedTokens).toHaveLength(0);
      expect(execCalls).toBe(0);

      // 2. Enabled but registry missing -> ERR_SANDBOX_PACKAGE_REGISTRY_MISSING (before egress)
      const missingRegistryRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowPackageNetwork: true,
        runner,
        persistentRunner: new FakePersistentRunner(),
        egressManager: makeTrackingDisabledEgress(),
        dockerHealthProbe: dockerReadyProbe,
      });
      await captureRejection(
        missingRegistryRuntime.execJob(pkgExecReq('job_pkg_missing_reg')),
        'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
      );
      await captureRejection(
        missingRegistryRuntime.startJob(pkgStartReq('job_pkg_missing_reg_start')),
        'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
      );
      expect(issuedTokens).toHaveLength(0);

      // 3. Enabled but registry invalid (localhost / malformed / IP literal / internal host /
      // embedded credentials / port 0 / bracketed IPv6) -> ERR_SANDBOX_PACKAGE_REGISTRY_INVALID
      for (const badRegistry of [
        'http://localhost:4873',
        'https://mirror.localhost/npm',
        'ftp://mirror.example.test/npm',
        'https://[::1]:4873/npm',
        'http://127.0.0.1:4873',
        'http://192.168.1.10:4873',
        'https://mirror.internal/npm',
        'https://mirror.local/npm',
        'https://registry.home.arpa/npm',
        'https://user:pass@mirror.example.test/npm',
        'https://mirror.example.test/npm?token=SECRET',
        'https://mirror.example.test/npm#fragment',
        'https://mirror.example.test/npm?',
        'https://mirror.example.test:0/npm',
        'not-a-url',
      ]) {
        const invalidRegistryRuntime = new SandboxBrokerRuntime({
          dataHostDir: dir,
          allowPackageNetwork: true,
          packageRegistryUrl: badRegistry,
          packageCacheHostDir: cacheDir,
          runner,
          persistentRunner: new FakePersistentRunner(),
          egressManager: makeTrackingDisabledEgress(),
          dockerHealthProbe: dockerReadyProbe,
        });
        await captureRejection(
          invalidRegistryRuntime.execJob(pkgExecReq(`job_pkg_bad_${badRegistry.length}`)),
          'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
        );
        await captureRejection(
          invalidRegistryRuntime.startJob(pkgStartReq(`job_pkg_bad_s_${badRegistry.length}`)),
          'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
        );
      }
      expect(issuedTokens).toHaveLength(0);

      // 4. Enabled + valid registry + package_cache=true + missing cache dir -> ERR_SANDBOX_PACKAGE_CACHE_MISSING
      const missingCacheRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowPackageNetwork: true,
        packageRegistryUrl: 'https://mirror.example.test:8443/npm',
        runner,
        persistentRunner: new FakePersistentRunner(),
        egressManager: makeTrackingDisabledEgress(),
        dockerHealthProbe: dockerReadyProbe,
      });
      await captureRejection(
        missingCacheRuntime.execJob(pkgExecReq('job_pkg_no_cache', true)),
        'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
      );
      await captureRejection(
        missingCacheRuntime.startJob(pkgStartReq('job_pkg_no_cache_start', true)),
        'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
      );
      expect(issuedTokens).toHaveLength(0);

      // 5. Enabled + valid registry + cache dir + egress unavailable -> ERR_SANDBOX_BROKER_UNAVAILABLE
      const noEgressRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowPackageNetwork: true,
        packageRegistryUrl: 'https://mirror.example.test:8443/npm',
        packageCacheHostDir: cacheDir,
        runner,
        persistentRunner: new FakePersistentRunner(),
        egressManager: makeTrackingDisabledEgress(),
        dockerHealthProbe: dockerReadyProbe,
      });
      const noEgressHealth = await noEgressRuntime.health();
      expect(noEgressHealth.degraded_reasons).toContain('egress_proxy_unavailable');
      await captureRejection(
        noEgressRuntime.execJob(pkgExecReq('job_pkg_no_egress', true)),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      await captureRejection(
        noEgressRuntime.startJob(pkgStartReq('job_pkg_no_egress_start', true)),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      expect(issuedTokens).toHaveLength(0);
      expect(execCalls).toBe(0);

      // 6. Enabled + valid registry + cache dir + ready egress -> issues token for registry host+port, runs & revokes
      const fakePersistent = new FakePersistentRunner();
      const readyEgress = {
        enabled: true,
        async ensureReady() {},
        getNetworkName() {
          return 'ailora-egress-net';
        },
        async issueToken(input: {
          readonly jobId: string;
          readonly runId: string;
          readonly allowlist: readonly string[];
          readonly allowedPorts?: readonly number[] | undefined;
          readonly ttlMs: number;
        }) {
          issuedTokens.push(input);
          return {
            tokenId: `tok_${input.jobId}`,
            proxyUrl: 'http://jobuser:secretpass@egress-proxy:3128',
            expiresAtMs: Date.now() + input.ttlMs,
          };
        },
        async revokeToken(tokenId: string) {
          revokedTokens.push(tokenId);
        },
        activeTokenCount() {
          return 0;
        },
        async health() {
          return {
            enabled: true,
            network_name: 'ailora-egress-net',
            proxy_container: 'ailora-egress-proxy',
            proxy_running: true,
            active_tokens: 0,
          };
        },
        async shutdown() {},
      };
      const readyRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowPackageNetwork: true,
        packageRegistryUrl: 'https://mirror.example.test:8443/npm',
        packageCacheHostDir: cacheDir,
        runner,
        persistentRunner: fakePersistent,
        egressManager: readyEgress,
        dockerHealthProbe: dockerReadyProbe,
      });
      const health = await readyRuntime.health();
      expect(health.status).toBe('ok');
      expect(health.degraded_reasons).toEqual([]);
      expect(health.package_profile).toEqual({
        enabled: true,
        registry_configured: true,
        cache_dir: cacheDir,
      });
      expect(health.egress_profile).toMatchObject({
        enabled: true,
        proxy_running: true,
      });
      expect(JSON.stringify(health)).not.toContain('mirror.example.test');

      const execResult = await readyRuntime.execJob(pkgExecReq('job_pkg_ready', true));
      expect(execResult.exit_code).toBe(0);
      expect(execCalls).toBe(1);
      expect(issuedTokens).toHaveLength(1);
      expect(issuedTokens[0]).toMatchObject({
        jobId: 'job_pkg_ready',
        allowlist: ['mirror.example.test'],
        allowedPorts: [8443],
      });
      expect(lastExecArgs).toContain('--network=ailora-egress-net');
      expect(lastExecArgs).toContain('NPM_CONFIG_REGISTRY=https://mirror.example.test:8443/npm');
      expect(lastExecArgs).toContain('YARN_REGISTRY=https://mirror.example.test:8443/npm');
      expect(lastExecArgs.some((arg) => arg.startsWith('PIP_INDEX_URL='))).toBe(false);
      expect(lastExecArgs).toContain('HTTPS_PROXY=http://jobuser:secretpass@egress-proxy:3128');
      expect(revokedTokens).toContain('tok_job_pkg_ready');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies Docker exit code 125 failures instead of returning raw output', () => {
    expect(classifyDockerRunFailure(0, '')).toBeNull();
    expect(classifyDockerRunFailure(125, "Unable to find image 'x' locally")).toMatchObject({
      code: 'ERR_SANDBOX_IMAGE_MISSING',
    });
    expect(classifyDockerRunFailure(125, 'Cannot connect to the Docker daemon')).toMatchObject({
      code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    });
  });

  it('reports docker/image readiness and non-secret package profile from /v1/health', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-health-'));
    try {
      let now = 1_000;
      let dockerReady = true;
      let imagePresent = true;
      let probeCalls = 0;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dockerHealthProbe: async () => {
          probeCalls += 1;
          return { dockerReady, sandboxImagePresent: imagePresent };
        },
        healthProbeCacheMs: 5_000,
        now: () => now,
      });
      expect(await runtime.health()).toEqual({
        status: 'ok',
        active_jobs: 0,
        max_concurrent_jobs: 2,
        browser_active: false,
        docker_ready: true,
        sandbox_image_present: true,
        degraded_reasons: [],
        package_profile: { enabled: false, registry_configured: false, cache_dir: null },
        browser_profile: {
          enabled: true,
          active: false,
          refs: 0,
          max_sessions: 1,
          idle_reap_ms: 300000,
        },
        egress_profile: {
          enabled: false,
          network_name: null,
          proxy_container: null,
          proxy_running: false,
          active_tokens: 0,
        },
      });
      expect(probeCalls).toBe(1);
      // Cached within the probe window.
      expect((await runtime.health()).status).toBe('ok');
      expect(probeCalls).toBe(1);

      now += 6_000;
      imagePresent = false;
      expect(await runtime.health()).toMatchObject({
        status: 'degraded',
        docker_ready: true,
        sandbox_image_present: false,
        degraded_reasons: ['sandbox_image_missing'],
      });

      now += 6_000;
      dockerReady = false;
      expect(await runtime.health()).toMatchObject({
        status: 'degraded',
        docker_ready: false,
        sandbox_image_present: false,
        degraded_reasons: ['docker_unavailable'],
      });

      const packageRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        allowPackageNetwork: true,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      });
      expect(await packageRuntime.health()).toMatchObject({
        status: 'degraded',
        degraded_reasons: ['package_registry_missing'],
        package_profile: { enabled: true, registry_configured: false, cache_dir: null },
      });

      const invalidRegistryRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        allowPackageNetwork: true,
        packageRegistryUrl: 'not-a-url',
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      });
      expect(await invalidRegistryRuntime.health()).toMatchObject({
        status: 'degraded',
        degraded_reasons: ['package_registry_invalid'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds persistent job Docker args with identical isolation flags and open stdin', () => {
    const built = buildHardenedPersistentDockerArgs(makeJobStartRequest(), {
      dataHostDir: TEST_DATA_ROOT,
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
    });
    expect(built.containerName).toBe('ailora-job-job_persist_1');
    expect(built.dockerArgs).toContain('run');
    expect(built.dockerArgs).toContain('-i');
    expect(built.dockerArgs).toContain('--rm');
    expect(built.dockerArgs).toContain('--pull=never');
    expect(built.dockerArgs).toContain('--network=none');
    expect(built.dockerArgs).toContain('--read-only');
    expect(built.dockerArgs).toContain('--cap-drop=ALL');
    expect(built.dockerArgs).toContain('--security-opt=no-new-privileges:true');
    expectSandboxUserAndGroup(built.dockerArgs);
    expect(built.dockerArgs).toContain(`${join(TEST_DATA_ROOT, 'tasks', 'run_001')}:/workspace:rw`);
    expect(built.dockerArgs).toContain('512m');
    expect(built.dockerArgs).toContain('128');
    expect(built.dockerArgs).toContain('TERM=dumb');
    expect(built.dockerArgs.at(-1)).toBe('sh');
  });

  it('verifies broker approval tokens and rejects missing/tampered/expired/over-TTL envelopes', () => {
    const payload = '{"v":1,"operation":"exec"}';
    const token = sign(BROKER_SECRET, payload);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, payload, token)).toBe(true);
    expect(verifyBrokerApprovalToken('wrong_secret', payload, token)).toBe(false);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, `${payload}x`, token)).toBe(false);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, payload, undefined)).toBe(false);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, payload, '')).toBe(false);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, payload, 'abc')).toBe(false);
    expect(verifyBrokerApprovalToken(BROKER_SECRET, payload, token.toUpperCase())).toBe(false);

    const nowMs = 1_000_000;
    expect(() =>
      verifyApprovalEnvelope(BROKER_SECRET, payload, { token, expiresAtMs: nowMs + 60_000 }, nowMs),
    ).not.toThrow();

    const missing = captureError(() =>
      verifyApprovalEnvelope(BROKER_SECRET, payload, { expiresAtMs: nowMs + 60_000 }, nowMs),
    );
    expect(missing.code).toBe('ERR_APPROVAL_REQUIRED');

    const tampered = captureError(() =>
      verifyApprovalEnvelope(
        BROKER_SECRET,
        `${payload}-tampered`,
        { token, expiresAtMs: nowMs + 60_000 },
        nowMs,
      ),
    );
    expect(tampered.code).toBe('ERR_APPROVAL_MISMATCH');

    const wrongSecret = captureError(() =>
      verifyApprovalEnvelope(
        'wrong_secret',
        payload,
        { token, expiresAtMs: nowMs + 60_000 },
        nowMs,
      ),
    );
    expect(wrongSecret.code).toBe('ERR_APPROVAL_MISMATCH');

    const malformedExpiry = captureError(() =>
      verifyApprovalEnvelope(BROKER_SECRET, payload, { token, expiresAtMs: Number.NaN }, nowMs),
    );
    expect(malformedExpiry.code).toBe('ERR_APPROVAL_MISMATCH');

    const tooFarInFuture = captureError(() =>
      verifyApprovalEnvelope(
        BROKER_SECRET,
        payload,
        { token, expiresAtMs: nowMs + 10 * 60 * 1000 + 1 },
        nowMs,
      ),
    );
    expect(tooFarInFuture.code).toBe('ERR_APPROVAL_MISMATCH');

    const expired = captureError(() =>
      verifyApprovalEnvelope(BROKER_SECRET, payload, { token, expiresAtMs: nowMs }, nowMs),
    );
    expect(expired.code).toBe('ERR_APPROVAL_EXPIRED');
  });

  it('extracts listening ports from job output without inventing values', () => {
    expect(
      extractPortsFromOutput(
        'ready at http://127.0.0.1:4173\nlistening on port 3000\nPORT=8080\nlocalhost:5173\n',
      ),
    ).toEqual([3000, 4173, 5173, 8080]);
    expect(extractPortsFromOutput('all quiet')).toEqual([]);
    expect(extractPortsFromOutput('http://localhost:99999')).toEqual([]);
  });

  it('verifies X-Ailora-Broker-Token and approval tokens on authenticated RPC routes', async () => {
    const secret = BROKER_SECRET;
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
      dataHostDir: TEST_DATA_ROOT,
      runner,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
    });
    const server = createBrokerHttpServer({ runtime, brokerSecret: secret });
    let baseUrl = '';
    const post = (path: string, body: unknown, brokerToken: string | null = secret) =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(brokerToken !== null ? { 'x-ailora-broker-token': brokerToken } : {}),
        },
        body: JSON.stringify(body),
      });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      baseUrl = `http://127.0.0.1:${addr.port}`;

      const unauth = await fetch(`${baseUrl}/v1/health`);
      expect(unauth.status).toBe(401);

      const wrongBrokerToken = await fetch(`${baseUrl}/v1/health`, {
        headers: { 'x-ailora-broker-token': 'wrong' },
      });
      expect(wrongBrokerToken.status).toBe(401);

      const health = await fetch(`${baseUrl}/v1/health`, {
        headers: { 'x-ailora-broker-token': secret },
      });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: 'ok',
        active_jobs: 0,
        max_concurrent_jobs: 2,
        browser_active: false,
        docker_ready: true,
        sandbox_image_present: true,
        degraded_reasons: [],
        package_profile: { enabled: false, registry_configured: false, cache_dir: null },
        browser_profile: {
          enabled: true,
          active: false,
          refs: 0,
          max_sessions: 1,
          idle_reap_ms: 300000,
        },
        egress_profile: {
          enabled: false,
          network_name: null,
          proxy_container: null,
          proxy_running: false,
          active_tokens: 0,
        },
      });

      // Missing approval fields are rejected even with a valid broker token.
      const missingApproval = await post('/v1/jobs/exec', baseExecInput);
      expect(missingApproval.status).toBe(400);

      const signedExec = makeExecRequest();
      const badBrokerToken = await post('/v1/jobs/exec', signedExec, 'wrong');
      expect(badBrokerToken.status).toBe(401);

      // Tampered field (payload/signature mismatch) is rejected.
      const tampered = await post('/v1/jobs/exec', {
        ...signedExec,
        command: ['node', 'other.js'],
      });
      expect(tampered.status).toBe(403);
      expect(((await tampered.json()) as { error: { code: string } }).error.code).toBe(
        'ERR_APPROVAL_MISMATCH',
      );

      // Wrong signing secret is rejected.
      const wrongSecret = await post(
        '/v1/jobs/exec',
        makeExecRequest({ secret: 'different_broker_secret_32_bytes' }),
      );
      expect(wrongSecret.status).toBe(403);

      // Token format is validated; malformed tokens never pass schema validation.
      const malformedToken = await post('/v1/jobs/exec', {
        ...signedExec,
        approval_token: 'not-hex',
      });
      expect(malformedToken.status).toBe(400);

      const expired = await post(
        '/v1/jobs/exec',
        makeExecRequest({ expiresAtMs: Date.now() - 1000 }),
      );
      expect(expired.status).toBe(409);
      expect(((await expired.json()) as { error: { code: string } }).error.code).toBe(
        'ERR_APPROVAL_EXPIRED',
      );

      const tooLong = await post(
        '/v1/jobs/exec',
        makeExecRequest({ expiresAtMs: Date.now() + 10 * 60 * 1000 + 5000 }),
      );
      expect(tooLong.status).toBe(403);

      expect(capturedArgs).toHaveLength(0);

      const execRes = await post('/v1/jobs/exec', signedExec);
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as { stdout: string; exit_code: number };
      expect(execBody.stdout).toBe('ok');
      expect(execBody.exit_code).toBe(0);
      expect(capturedArgs).toHaveLength(1);
      expect(capturedArgs[0]).toContain('--network=none');
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('serves signed persistent job routes and rejects tampered or mismatched requests', async () => {
    const fakeRunner = new FakePersistentRunner();
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      runner: {
        async runContainer() {
          throw new Error('one-shot runner must not be used for persistent jobs');
        },
        async killContainer() {},
      },
      persistentRunner: fakeRunner,
    });
    const server = createBrokerHttpServer({ runtime, brokerSecret: BROKER_SECRET });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const post = (path: string, body: unknown) =>
        fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ailora-broker-token': BROKER_SECRET,
          },
          body: JSON.stringify(body),
        });

      const startReq = makeJobStartRequest();
      const tamperedStart = await post('/v1/jobs/start', {
        ...startReq,
        command: ['sh', '-c', 'evil'],
      });
      expect(tamperedStart.status).toBe(403);
      expect(fakeRunner.starts).toHaveLength(0);

      const startRes = await post('/v1/jobs/start', startReq);
      expect(startRes.status).toBe(200);
      const startBody = (await startRes.json()) as {
        job_id: string;
        status: string;
        started_at: string;
        expires_at: string;
      };
      expect(startBody.job_id).toBe('job_persist_1');
      expect(startBody.status).toBe('running');
      expect(fakeRunner.starts).toHaveLength(1);
      const handle = fakeRunner.handles[0]!;

      const jobId = 'job_persist_1';
      const runId = 'run_001';

      // Poll route rejects tampered tokens and path/body job_id mismatch.
      const pollReq = makeControlRequest('job_poll', { job_id: jobId, run_id: runId });
      const tamperedPoll = await post(`/v1/jobs/${jobId}/poll`, {
        ...pollReq,
        approval_token: sign(BROKER_SECRET, 'wrong-payload'),
      });
      expect(tamperedPoll.status).toBe(403);

      const wrongPathPoll = await post(
        '/v1/jobs/job_other_1/poll',
        makeControlRequest('job_poll', { job_id: jobId, run_id: runId }),
      );
      expect(wrongPathPoll.status).toBe(400);

      handle.output = 'server listening at http://127.0.0.1:4173\n';
      const pollRes = await post(`/v1/jobs/${jobId}/poll`, pollReq);
      expect(pollRes.status).toBe(200);
      const pollBody = (await pollRes.json()) as {
        status: string;
        output: string;
        ports: number[];
        output_bytes: number;
      };
      expect(pollBody.status).toBe('running');
      expect(pollBody.output).toContain('4173');
      expect(pollBody.ports).toEqual([4173]);
      expect(pollBody.output_bytes).toBeGreaterThan(0);

      // Write requires input_text and a correctly bound token.
      const missingInput = await post(
        `/v1/jobs/${jobId}/write`,
        makeControlRequest('job_write', { job_id: jobId, run_id: runId }),
      );
      expect(missingInput.status).toBe(400);

      const pollSignedRequest = makeControlRequest('job_poll', {
        job_id: jobId,
        run_id: runId,
        input_text: 'echo hi\n',
      });
      const wrongOperation = await post(`/v1/jobs/${jobId}/write`, pollSignedRequest);
      expect(wrongOperation.status).toBe(403);

      const writeReq = makeControlRequest('job_write', {
        job_id: jobId,
        run_id: runId,
        input_text: 'echo hi\n',
      });
      const writeRes = await post(`/v1/jobs/${jobId}/write`, writeReq);
      expect(writeRes.status).toBe(200);
      expect(await writeRes.json()).toEqual({
        job_id: jobId,
        written_bytes: Buffer.byteLength('echo hi\n', 'utf8'),
      });
      expect(handle.written).toEqual(['echo hi\n']);

      const listReq = makeControlRequest('job_list', {
        job_id: 'job_list_synthetic',
        run_id: runId,
      });
      const listRes = await post('/v1/jobs/list', listReq);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { jobs: Array<{ job_id: string }> };
      expect(listBody.jobs.map((job) => job.job_id)).toEqual([jobId]);

      const tamperedList = await post('/v1/jobs/list', {
        ...listReq,
        run_id: 'run_other',
      });
      expect(tamperedList.status).toBe(403);

      const terminateReq = makeControlRequest('job_kill', { job_id: jobId, run_id: runId });
      const terminateRes = await post(`/v1/jobs/${jobId}/terminate`, terminateReq);
      expect(terminateRes.status).toBe(200);
      expect(await terminateRes.json()).toEqual({
        job_id: jobId,
        killed: true,
        status: 'killed',
      });
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('starts, polls, writes, lists and kills persistent jobs via fake runner', async () => {
    const fakeRunner = new FakePersistentRunner();
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: fakeRunner,
    });
    try {
      const started = await runtime.startJob(
        makeJobStartRequest({
          overrides: { command: ['sh', '-c', 'cat'], ttl_ms: 60_000 },
        }),
      );
      expect(started.status).toBe('running');
      expect(started.job_id).toBe('job_persist_1');
      expect(new Date(started.expires_at).getTime()).toBeGreaterThan(
        new Date(started.started_at).getTime(),
      );
      expect(fakeRunner.starts).toHaveLength(1);
      expect(fakeRunner.starts[0]!.dockerArgs).toContain('-i');
      expect(fakeRunner.starts[0]!.dockerArgs).toContain('--network=none');
      expect(fakeRunner.starts[0]!.dockerArgs).toContain('--read-only');
      expect(fakeRunner.starts[0]!.dockerArgs).toContain('--cap-drop=ALL');

      const handle = fakeRunner.handles[0]!;
      handle.output = 'booting\nhttp://127.0.0.1:5173\n';
      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('running');
      expect(polled.output).toContain('booting');
      expect(polled.ports).toEqual([5173]);
      expect(polled.exit_code).toBeNull();
      expect(polled.ended_at).toBeNull();

      // Ownership is enforced by run_id.
      await captureRejection(
        runtime.pollJob(
          makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_other' }),
        ),
        'ERR_APPROVAL_MISMATCH',
      );

      const writeRes = await runtime.writeJob(
        makeControlRequest('job_write', {
          job_id: 'job_persist_1',
          run_id: 'run_001',
          input_text: 'echo hi\n',
        }),
      );
      expect(writeRes).toEqual({
        job_id: 'job_persist_1',
        written_bytes: Buffer.byteLength('echo hi\n', 'utf8'),
      });
      expect(handle.written).toEqual(['echo hi\n']);

      const second = await runtime.startJob(
        makeJobStartRequest({
          overrides: {
            job_id: 'job_persist_2',
            run_id: 'run_002',
            workspace_subdir: 'tasks/run_002',
          },
        }),
      );
      expect(second.job_id).toBe('job_persist_2');

      const list = await runtime.listPersistentJobs(
        makeControlRequest('job_list', { job_id: 'job_list_syn', run_id: 'run_001' }),
      );
      expect(list.jobs.map((job) => job.job_id)).toEqual(['job_persist_1']);
      expect(list.jobs[0]).toMatchObject({
        job_id: 'job_persist_1',
        run_id: 'run_001',
        workspace_subdir: 'tasks/run_001',
        status: 'running',
      });

      handle.output += 'done\n';
      handle.exitCode = 0;
      const exited = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(exited.status).toBe('exited');
      expect(exited.exit_code).toBe(0);
      expect(exited.ended_at).not.toBeNull();
      await captureRejection(
        runtime.writeJob(
          makeControlRequest('job_write', {
            job_id: 'job_persist_1',
            run_id: 'run_001',
            input_text: 'late\n',
          }),
        ),
        'ERR_CONFLICT',
      );

      const killed = await runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_persist_2', run_id: 'run_002' }),
      );
      expect(killed).toEqual({
        job_id: 'job_persist_2',
        killed: true,
        status: 'killed',
      });
      expect(fakeRunner.handles[1]!.killed).toBe(1);

      const killedAgain = await runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_persist_2', run_id: 'run_002' }),
      );
      expect(killedAgain).toEqual({
        job_id: 'job_persist_2',
        killed: false,
        status: 'killed',
      });
    } finally {
      runtime.shutdown();
    }
  });

  it('keeps a persistent job active and revokes egress when container kill fails, then retries cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-kill-fail-'));
    mkdirSync(join(dir, 'tasks', 'run_001'), { recursive: true });
    const cacheDir = join(dir, 'cache', 'packages');
    mkdirSync(cacheDir, { recursive: true });
    const fakeRunner = new FakePersistentRunner();
    const revoked: string[] = [];
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: dir,
      cacheHostDir: cacheDir,
      allowBuildNetwork: true,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: fakeRunner,
      egressManager: {
        enabled: true,
        async ensureReady() {},
        getNetworkName: () => 'ailora-egress-net',
        async issueToken(req) {
          return {
            tokenId: `tok_${req.jobId}`,
            proxyUrl: 'http://tok:x@ailora-egress-proxy:3128',
            expiresAtMs: Date.now() + 60_000,
          };
        },
        async revokeToken(tokenId) {
          revoked.push(tokenId);
        },
        activeTokenCount: () => 0,
        async health() {
          return {
            enabled: true,
            network_name: 'ailora-egress-net',
            proxy_container: 'ailora-egress-proxy',
            proxy_running: true,
            active_tokens: 0,
          };
        },
        async shutdown() {},
      },
    });
    try {
      await runtime.startJob(makeJobStartRequest({ overrides: { network_profile: 'build' } }));
      const handle = fakeRunner.handles[0]!;
      handle.killFailures = 1;
      const err = await captureRejection(
        runtime.killPersistentJob(
          makeControlRequest('job_kill', { job_id: 'job_persist_1', run_id: 'run_001' }),
        ),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      expect(err.code).toBe('ERR_SANDBOX_BROKER_UNAVAILABLE');
      expect(revoked).toEqual(['tok_job_persist_1']);
      expect(handle.killed).toBe(0);

      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('running');
      expect(polled.ended_at).toBeNull();

      const killed = await runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(killed).toEqual({ job_id: 'job_persist_1', killed: true, status: 'killed' });
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-kills persistent jobs at TTL expiry and lazily cleans expired records', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'));
    const fakeRunner = new FakePersistentRunner();
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: fakeRunner,
    });
    try {
      await runtime.startJob(makeJobStartRequest({ overrides: { ttl_ms: 5000 } }));
      const handle = fakeRunner.handles[0]!;
      expect(handle.killed).toBe(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(5001);
      expect(handle.killed).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('killed');
      expect(polled.ended_at).not.toBeNull();

      await vi.advanceTimersByTimeAsync(PERSISTENT_JOB_EXPIRED_RETENTION_MS + 1);
      const list = await runtime.listPersistentJobs(
        makeControlRequest('job_list', { job_id: 'job_list_syn', run_id: 'run_001' }),
      );
      expect(list.jobs).toEqual([]);
      await captureRejection(
        runtime.pollJob(
          makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
        ),
        'ERR_NOT_FOUND',
      );
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
    }
  });

  it('caps persistent job output, enforces concurrency limits and kills containers on shutdown', async () => {
    vi.useFakeTimers();
    const fakeRunner = new FakePersistentRunner();
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: fakeRunner,
      maxConcurrentPersistentJobs: 1,
    });
    try {
      await runtime.startJob(makeJobStartRequest());
      const handle = fakeRunner.handles[0]!;
      handle.output = 'x'.repeat(MAX_SANDBOX_OUTPUT_BYTES + 1024);
      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_persist_1', run_id: 'run_001' }),
      );
      expect(polled.output_truncated).toBe(true);
      expect(Buffer.byteLength(polled.output, 'utf8')).toBe(MAX_SANDBOX_OUTPUT_BYTES);
      expect(polled.output_bytes).toBe(MAX_SANDBOX_OUTPUT_BYTES);

      const capError = await captureRejection(
        runtime.startJob(makeJobStartRequest({ overrides: { job_id: 'job_persist_2' } })),
        'ERR_CONFLICT',
      );
      expect(capError.httpStatus).toBe(429);
      expect(fakeRunner.starts).toHaveLength(1);

      expect(vi.getTimerCount()).toBeGreaterThan(0);
      runtime.shutdown();
      expect(handle.killed).toBe(1);
      expect(fakeRunner.handles[0]!.killed).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      const list = await runtime.listPersistentJobs(
        makeControlRequest('job_list', { job_id: 'job_list_syn', run_id: 'run_001' }),
      );
      expect(list.jobs).toEqual([]);
    } finally {
      runtime.shutdown();
    }
  });

  it('ref-counts lazy browser sidecar and reaps after idle period', async () => {
    vi.useFakeTimers();
    let starts = 0;
    let stops = 0;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      browserIdleReapMs: 5 * 60 * 1000,
      maxConcurrentBrowserSessions: 2,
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

describe('ADR-0069 Phase 2 minor browser token validation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects 16–31 character tokens and accepts 32+ (or empty) in broker env schema', () => {
    const base = { AILORA_BROKER_SECRET: BROKER_SECRET } as const;
    for (const length of [16, 31]) {
      expect(
        BrokerEnvSchema.safeParse({ ...base, AILORA_BROWSER_CDP_TOKEN: 'x'.repeat(length) })
          .success,
      ).toBe(false);
    }
    const min = BrokerEnvSchema.safeParse({ ...base, AILORA_BROWSER_CDP_TOKEN: 'x'.repeat(32) });
    expect(min.success).toBe(true);
    if (min.success) expect(min.data.AILORA_BROWSER_CDP_TOKEN).toBe('x'.repeat(32));
    const empty = BrokerEnvSchema.safeParse({ ...base, AILORA_BROWSER_CDP_TOKEN: '   ' });
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.AILORA_BROWSER_CDP_TOKEN).toBeUndefined();
    expect(min.success && min.data.AILORA_SANDBOX_ALLOW_BUILD_NETWORK).toBe('true');
  });

  it('supports generic network_profile=build, persistent /sandbox-home, shared /cache, and decouples persistent jobs from build slots (ADR-0088)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-build-profile-'));
    const cacheDir = join(dir, 'cache', 'packages');
    mkdirSync(cacheDir, { recursive: true });
    try {
      // Disabled build network fails closed with ERR_SANDBOX_BUILD_NETWORK_DISABLED (403).
      const disabledErr = captureError(() =>
        buildHardenedDockerArgs(makeExecRequest({ overrides: { network_profile: 'build' } }), {
          dataHostDir: dir,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          allowBuildNetwork: false,
          cacheHostDir: cacheDir,
        }),
      );
      expect(disabledErr.code).toBe('ERR_SANDBOX_BUILD_NETWORK_DISABLED');
      expect(disabledErr.httpStatus).toBe(403);

      // Enabled build network mounts /sandbox-home:rw and /cache:rw with XDG_CACHE_HOME and zero Node registry lock-in.
      const built = buildHardenedDockerArgs(
        makeExecRequest({ overrides: { network_profile: 'build', sandbox_profile: 'build' } }),
        {
          dataHostDir: dir,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          allowBuildNetwork: true,
          cacheHostDir: cacheDir,
          egressNetworkName: 'ailora-egress-net',
          egressProxyUrl: 'http://tok:x@ailora-egress-proxy:3128',
        },
      );
      expect(built.dockerArgs).toContain('--network=ailora-egress-net');
      expect(built.dockerArgs).toContain('HTTPS_PROXY=http://tok:x@ailora-egress-proxy:3128');
      expect(built.dockerArgs).toContain(`${join(dir, 'tasks', 'run_001-home')}:/sandbox-home:rw`);
      expect(built.dockerArgs).toContain('HOME=/sandbox-home');
      expect(built.dockerArgs).toContain(`${cacheDir}:/cache:rw`);
      expect(built.dockerArgs).toContain('AILORA_CACHE_DIR=/cache');
      expect(built.dockerArgs).toContain('XDG_CACHE_HOME=/cache/xdg');
      expect(built.dockerArgs.some((arg) => arg.startsWith('NPM_CONFIG_REGISTRY='))).toBe(false);
      expect(built.dockerArgs.some((arg) => arg.startsWith('YARN_REGISTRY='))).toBe(false);

      // Plugin stdio execution cannot use network_profile=build.
      mkdirSync(join(dir, 'workspace', 'plugins', 'p1'), { recursive: true });
      writeFileSync(join(dir, 'workspace', 'plugins', 'p1', 'plugin.json'), '{}');
      expect(
        captureError(() =>
          buildHardenedDockerArgs(
            makeExecRequest({
              overrides: {
                network_profile: 'build',
                plugin_mount: { name: 'p1', data_quota_mb: 8 },
              },
            }),
            {
              dataHostDir: dir,
              allowedImages: [DEFAULT_SANDBOX_IMAGE],
              allowBuildNetwork: true,
              egressNetworkName: 'ailora-egress-net',
              egressProxyUrl: 'http://tok:x@ailora-egress-proxy:3128',
            },
          ),
        ).code,
      ).toBe('ERR_SANDBOX_PATH_VIOLATION');

      // Runtime issues wildcard '*' allowlist + [80, 443] ports and running a persistent light job does not block a one-shot build job.
      const issued: Array<{
        readonly allowlist: readonly string[];
        readonly allowedPorts?: readonly number[];
      }> = [];
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        allowBuildNetwork: true,
        cacheHostDir: cacheDir,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        egressManager: {
          enabled: true,
          async ensureReady() {},
          getNetworkName: () => 'ailora-egress-net',
          async issueToken(req) {
            issued.push({
              allowlist: req.allowlist,
              ...(req.allowedPorts ? { allowedPorts: req.allowedPorts } : {}),
            });
            return {
              tokenId: `tok_${req.jobId}`,
              proxyUrl: 'http://tok:x@ailora-egress-proxy:3128',
              expiresAtMs: Date.now() + 60_000,
            };
          },
          async revokeToken() {},
          activeTokenCount: () => 0,
          async health() {
            return {
              enabled: true,
              network_name: 'ailora-egress-net',
              proxy_container: 'ailora-egress-proxy',
              proxy_running: true,
              active_tokens: 0,
            };
          },
          async shutdown() {},
        },
        runner: {
          async runContainer() {
            return {
              exitCode: 0,
              timedOut: false,
              oomKilled: false,
              stdout: 'build-ok',
              stderr: '',
              truncated: false,
            };
          },
          async killContainer() {},
        },
        persistentRunner: new FakePersistentRunner(),
      });
      try {
        const health = await runtime.health();
        expect(health.status).toBe('ok');
        expect(health.build_profile).toEqual({
          enabled: true,
          mode: 'public',
          cache_dir: cacheDir,
        });
        await runtime.startJob(
          makeJobStartRequest({
            overrides: {
              job_id: 'job_bg_watcher',
              network_profile: 'build',
            },
          }),
        );
        const execRes = await runtime.execJob(
          makeExecRequest({
            overrides: {
              job_id: 'job_oneshot_build',
              sandbox_profile: 'build',
              network_profile: 'build',
            },
          }),
        );
        expect(execRes.exit_code).toBe(0);
        expect(issued).toEqual([
          { allowlist: ['*'], allowedPorts: [80, 443] },
          { allowlist: ['*'], allowedPorts: [80, 443] },
        ]);
      } finally {
        runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('intersects per-job build egress_allowlist against operator policy and enforces single 3 GiB build cap across startJob and execJob', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-build-narrow-'));
    try {
      const cacheDir = join(dir, 'cache', 'packages');
      mkdirSync(join(dir, 'tasks', 'run_1'), { recursive: true });
      mkdirSync(cacheDir, { recursive: true });

      const issued: Array<{ allowlist: readonly string[]; allowedPorts: readonly number[] }> = [];
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        cacheHostDir: cacheDir,
        allowBuildNetwork: true,
        buildEgressAllowlist: ['*.npmjs.org', 'api.github.com'],
        buildEgressPorts: [443],
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        egressManager: {
          enabled: true,
          async ensureReady() {},
          getNetworkName: () => 'ailora-egress-net',
          async issueToken(req) {
            issued.push({
              allowlist: req.allowlist,
              allowedPorts: req.allowedPorts ?? [],
            });
            return {
              tokenId: `tok_${req.jobId}`,
              proxyUrl: 'http://tok:secret@ailora-egress-proxy:3128',
              expiresAtMs: Date.now() + 60_000,
            };
          },
          async revokeToken() {},
          activeTokenCount: () => 0,
          async health() {
            return {
              enabled: true,
              network_name: 'ailora-egress-net',
              proxy_container: 'ailora-egress-proxy',
              proxy_running: true,
              active_tokens: 0,
            };
          },
          async shutdown() {},
        },
        runner: {
          runContainer: async () => ({
            exitCode: 0,
            timedOut: false,
            oomKilled: false,
            stdout: 'ok\n',
            stderr: '',
            truncated: false,
          }),
          killContainer: async () => undefined,
        },
        persistentRunner: new FakePersistentRunner(),
      });
      try {
        // Skill requesting ['npmjs.org', '*.npmjs.org'] intersects operator ['*.npmjs.org', 'api.github.com'] -> ['*.npmjs.org'] on port 443.
        const narrowed = await runtime.execJob(
          makeExecRequest({
            overrides: {
              job_id: 'job_skill_narrow',
              network_profile: 'build',
              egress_allowlist: ['npmjs.org', '*.npmjs.org'],
            },
          }),
        );
        expect(narrowed.exit_code).toBe(0);
        expect(issued.at(-1)).toEqual({
          allowlist: ['*.npmjs.org'],
          allowedPorts: [443],
        });

        // Skill requesting ['pypi.org', '*.pypi.org'] has empty intersection -> fails closed with ERR_POLICY_DENIED before issuing token.
        await expect(
          runtime.execJob(
            makeExecRequest({
              overrides: {
                job_id: 'job_skill_disjoint',
                network_profile: 'build',
                egress_allowlist: ['pypi.org', '*.pypi.org'],
              },
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_POLICY_DENIED' });
        expect(issued).toHaveLength(1);

        // Explicit persistent build-profile container holds the single 3 GiB build slot and blocks a second build container.
        await runtime.startJob(
          makeJobStartRequest({
            overrides: {
              job_id: 'job_persistent_3g_build',
              sandbox_profile: 'build',
              network_profile: 'none',
            },
          }),
        );
        await expect(
          runtime.execJob(
            makeExecRequest({
              overrides: {
                job_id: 'job_second_3g_build',
                sandbox_profile: 'build',
                network_profile: 'none',
              },
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_CONFLICT', httpStatus: 429 });
      } finally {
        runtime.shutdown();
      }

      // Disabled build network rejects skill-narrowed build requests with ERR_SANDBOX_BUILD_NETWORK_DISABLED.
      const disabledRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        cacheHostDir: cacheDir,
        allowBuildNetwork: false,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      });
      try {
        await expect(
          disabledRuntime.execJob(
            makeExecRequest({
              overrides: {
                job_id: 'job_disabled_skill_build',
                network_profile: 'build',
                egress_allowlist: ['npmjs.org', '*.npmjs.org'],
              },
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED' });
      } finally {
        disabledRuntime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves generic build network while preserving explicit legacy deployment intent', () => {
    const base = { AILORA_BROKER_SECRET: BROKER_SECRET };
    const legacyOfflineEnv = BrokerEnvSchema.parse({
      ...base,
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'false',
    });
    const legacyOffline = resolveBrokerBuildNetworkConfig(legacyOfflineEnv, {
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'false',
    });
    expect(legacyOffline.allowBuildNetwork).toBe(false);
    expect(legacyOffline.legacyCompatMode).toBe('disabled');

    // A new explicit flag always takes precedence over legacy variables.
    const explicitEnabled = resolveBrokerBuildNetworkConfig(legacyOfflineEnv, {
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'false',
      AILORA_SANDBOX_ALLOW_BUILD_NETWORK: 'true',
    });
    expect(explicitEnabled.allowBuildNetwork).toBe(true);
    expect(explicitEnabled.legacyCompatMode).toBeNull();

    // Compose passes an unset new flag empty; it must not mask explicit legacy intent.
    const composeUpgradeEnv = BrokerEnvSchema.parse({
      ...base,
      AILORA_SANDBOX_ALLOW_BUILD_NETWORK: '',
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'false',
    });
    const composeUpgrade = resolveBrokerBuildNetworkConfig(composeUpgradeEnv, {
      AILORA_SANDBOX_ALLOW_BUILD_NETWORK: '',
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'false',
    });
    expect(composeUpgrade.allowBuildNetwork).toBe(false);
    expect(composeUpgrade.legacyCompatMode).toBe('disabled');

    const legacyRegistryEnv = BrokerEnvSchema.parse({
      ...base,
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
      AILORA_SANDBOX_PACKAGE_REGISTRY: 'https://mirror.example.com:8443/',
    });
    const legacyRegistry = resolveBrokerBuildNetworkConfig(legacyRegistryEnv, {
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
    });
    expect(legacyRegistry.allowBuildNetwork).toBe(true);
    expect(legacyRegistry.buildEgressAllowlist).toEqual(['mirror.example.com']);
    expect(legacyRegistry.buildEgressPorts).toEqual([8443]);
    expect(legacyRegistry.legacyCompatMode).toBe('package_registry');

    const legacyInvalidPortsEnv = BrokerEnvSchema.parse({
      ...base,
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
      AILORA_SANDBOX_PACKAGE_REGISTRY: 'https://mirror.example.com:8443/',
      AILORA_SANDBOX_BUILD_EGRESS_PORTS: 'not-a-port',
    });
    const legacyInvalidPorts = resolveBrokerBuildNetworkConfig(legacyInvalidPortsEnv, {
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
    });
    expect(legacyInvalidPorts.buildEgressPorts).toBeNull();

    const legacyOverCapEnv = BrokerEnvSchema.parse({
      ...base,
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
      AILORA_SANDBOX_PACKAGE_REGISTRY: 'https://mirror.example.com:9443/',
      AILORA_SANDBOX_BUILD_EGRESS_PORTS: '80,443,8080,8443,9000,9001,9002,9003',
    });
    const legacyOverCap = resolveBrokerBuildNetworkConfig(legacyOverCapEnv, {
      AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK: 'true',
    });
    expect(legacyOverCap.buildEgressPorts).toBeNull();

    const fresh = resolveBrokerBuildNetworkConfig(BrokerEnvSchema.parse(base), {});
    expect(fresh.allowBuildNetwork).toBe(true);
    expect(fresh.buildEgressAllowlist).toEqual(['*']);
    expect(fresh.buildEgressPorts).toEqual([80, 443]);
    expect(fresh.legacyCompatMode).toBeNull();
  });

  it('injects legacy ADR-0086 controlled registry settings into generic build containers on upgrade', () => {
    const req = makeExecRequest({ overrides: { network_profile: 'build' } });
    const common = {
      dataHostDir: TEST_DATA_ROOT,
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
      allowBuildNetwork: true,
      egressNetworkName: 'ailora-egress-net',
      egressProxyUrl: 'http://proxy:3128',
    };
    const built = buildHardenedDockerArgs(req, {
      ...common,
      buildPackageRegistryUrl: 'https://mirror.example.com:8443/',
    });
    const joined = built.dockerArgs.join(' ');
    expect(joined).toContain('AILORA_PACKAGE_REGISTRY=https://mirror.example.com:8443/');
    expect(joined).toContain('NPM_CONFIG_REGISTRY=https://mirror.example.com:8443/');
    expect(joined).toContain('YARN_REGISTRY=https://mirror.example.com:8443/');

    const ordinary = buildHardenedDockerArgs(req, common);
    expect(ordinary.dockerArgs.join(' ')).not.toContain('NPM_CONFIG_REGISTRY=');
  });

  it('aborts an active broker exec job when its caller signal aborts (client disconnect)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-abort-'));
    try {
      let aborted = false;
      let signalSeen = false;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        runner: {
          async runContainer(input) {
            signalSeen = true;
            await new Promise<void>((resolve) => {
              if (input.signal.aborted) {
                aborted = true;
                resolve();
                return;
              }
              input.signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return {
              exitCode: 137,
              timedOut: false,
              oomKilled: false,
              stdout: '',
              stderr: '',
              truncated: false,
            };
          },
          async killContainer() {},
        },
      });
      try {
        const controller = new AbortController();
        const promise = runtime.execJob(makeExecRequest(), controller.signal);
        await new Promise((r) => setTimeout(r, 10));
        controller.abort();
        await promise;
        expect(signalSeen).toBe(true);
        expect(aborted).toBe(true);
      } finally {
        runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts the running container when an HTTP broker client disconnects from /v1/jobs/exec', async () => {
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let aborted = false;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      runner: {
        async runContainer(input) {
          startedResolve();
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              aborted = true;
              resolve();
              return;
            }
            input.signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return {
            exitCode: 137,
            timedOut: false,
            oomKilled: false,
            stdout: '',
            stderr: '',
            truncated: false,
          };
        },
        async killContainer() {},
      },
    });
    const server = createBrokerHttpServer({ runtime, brokerSecret: BROKER_SECRET });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const controller = new AbortController();
      const post = fetch(`http://127.0.0.1:${addr.port}/v1/jobs/exec`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ailora-broker-token': BROKER_SECRET,
        },
        body: JSON.stringify(makeExecRequest()),
        signal: controller.signal,
      });
      await started;
      controller.abort();
      await post.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 30));
      expect(aborted).toBe(true);
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('cancels an aborted HTTP persistent job start and kills the started container', async () => {
    const handle = new FakePersistentHandle('ailora-job-job_abort_http');
    let releaseStart!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: {
        async startPersistentContainer() {
          startedResolve();
          await new Promise<void>((resolve) => {
            releaseStart = resolve;
          });
          return handle;
        },
      },
    });
    const server = createBrokerHttpServer({ runtime, brokerSecret: BROKER_SECRET });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const controller = new AbortController();
      const post = fetch(`http://127.0.0.1:${addr.port}/v1/jobs/start`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ailora-broker-token': BROKER_SECRET,
        },
        body: JSON.stringify(
          makeJobStartRequest({ overrides: { job_id: 'job_abort_http', run_id: 'run_001' } }),
        ),
        signal: controller.signal,
      });
      await started;
      controller.abort();
      await post.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 40));
      releaseStart();
      for (let attempt = 0; attempt < 100 && handle.killed === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(handle.killed).toBe(1);
      const list = await runtime.listPersistentJobs(
        makeControlRequest('job_list', { job_id: 'job_list_synthetic', run_id: 'run_001' }),
      );
      expect(list.jobs.find((job) => job.job_id === 'job_abort_http')?.status).toBe('killed');
    } finally {
      runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('terminates a persistent job during pending startup and retries startup kill failures', async () => {
    const handle = new FakePersistentHandle('ailora-job-job_starting_kill');
    let releaseStart!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: {
        async startPersistentContainer() {
          startedResolve();
          await new Promise<void>((resolve) => {
            releaseStart = resolve;
          });
          return handle;
        },
      },
    });
    try {
      const startOutcome = runtime
        .startJob(makeJobStartRequest({ overrides: { job_id: 'job_starting_kill' } }))
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      await started;
      const killPromise = runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_starting_kill', run_id: 'run_001' }),
      );
      let killSettled = false;
      void killPromise.then(
        () => {
          killSettled = true;
        },
        () => {
          killSettled = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(killSettled).toBe(false);

      handle.killFailures = 2;
      releaseStart();
      const startError = await startOutcome;
      expect(startError).toBeInstanceOf(AiloraError);
      expect((startError as AiloraError).code).toBe('ERR_CONFLICT');
      await captureRejection(killPromise, 'ERR_SANDBOX_BROKER_UNAVAILABLE');
      expect(handle.killed).toBe(0);

      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_starting_kill', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('starting');
      expect(handle.killed).toBe(0);

      const killed = await runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_starting_kill', run_id: 'run_001' }),
      );
      expect(killed).toEqual({
        job_id: 'job_starting_kill',
        killed: true,
        status: 'killed',
      });
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
    }
  });

  it('retains a tracked active record when an aborted start cannot kill its container', async () => {
    const handle = new FakePersistentHandle('ailora-job-job_abort_kill_fail');
    let releaseStart!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: {
        async startPersistentContainer() {
          startedResolve();
          await new Promise<void>((resolve) => {
            releaseStart = resolve;
          });
          return handle;
        },
      },
    });
    try {
      const controller = new AbortController();
      const startOutcome = runtime
        .startJob(
          makeJobStartRequest({ overrides: { job_id: 'job_abort_kill_fail' } }),
          controller.signal,
        )
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      await started;
      controller.abort();
      handle.killFailures = 1;
      releaseStart();
      const startError = await startOutcome;
      expect(startError).toBeInstanceOf(AiloraError);
      expect((startError as AiloraError).code).toBe('ERR_CONFLICT');
      expect(handle.killed).toBe(0);

      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_abort_kill_fail', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('starting');
      expect(handle.killed).toBe(0);

      const killed = await runtime.killPersistentJob(
        makeControlRequest('job_kill', { job_id: 'job_abort_kill_fail', run_id: 'run_001' }),
      );
      expect(killed).toEqual({
        job_id: 'job_abort_kill_fail',
        killed: true,
        status: 'killed',
      });
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
    }
  });

  it('keeps an expired persistent job active when kill fails and marks terminal only after confirmation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'));
    const handle = new FakePersistentHandle('ailora-job-job_expire_fail');
    handle.killFailures = 3;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: TEST_DATA_ROOT,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: {
        async startPersistentContainer() {
          return handle;
        },
      },
    });
    try {
      await runtime.startJob(
        makeJobStartRequest({ overrides: { job_id: 'job_expire_fail', ttl_ms: 1000 } }),
      );
      expect(handle.killed).toBe(0);
      await vi.advanceTimersByTimeAsync(1001);
      expect(handle.killed).toBe(0);

      await captureRejection(
        runtime.pollJob(
          makeControlRequest('job_poll', { job_id: 'job_expire_fail', run_id: 'run_001' }),
        ),
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
      );
      expect(handle.killed).toBe(0);

      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_expire_fail', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('killed');
      expect(handle.killed).toBe(1);
    } finally {
      runtime.shutdown();
    }
  });

  it('keeps a quota-exceeded persistent job active when kill fails and confirms termination before failing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'));
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-persist-quota-'));
    try {
      mkdirSync(join(dir, 'tasks', 'run_001'), { recursive: true });
      mkdirSync(join(dir, 'workspace', 'plugins', 'demo'), { recursive: true });
      writeFileSync(join(dir, 'workspace', 'plugins', 'demo', 'plugin.json'), '{}');
      const dataDir = join(dir, 'workspace', 'plugin-data', 'demo');
      mkdirSync(dataDir, { recursive: true });
      const handle = new FakePersistentHandle('ailora-job-job_quota_fail');
      handle.killFailures = 1;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        persistentRunner: {
          async startPersistentContainer() {
            return handle;
          },
        },
      });
      try {
        await runtime.startJob(
          makeJobStartRequest({
            overrides: {
              job_id: 'job_quota_fail',
              plugin_mount: { name: 'demo', data_quota_mb: 1 },
            },
          }),
        );
        writeFileSync(join(dataDir, 'grow.bin'), Buffer.alloc(1024 * 1024 + 32));
        await vi.advanceTimersByTimeAsync(150);
        expect(handle.killed).toBe(0);

        const polled = await runtime.pollJob(
          makeControlRequest('job_poll', { job_id: 'job_quota_fail', run_id: 'run_001' }),
        );
        expect(polled.status).toBe('failed');
        expect(polled.output).toMatch(/quota/i);
        expect(handle.killed).toBe(1);
      } finally {
        runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels a persistent job start during preflight and revokes the issued egress token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-start-preflight-'));
    mkdirSync(join(dir, 'tasks', 'run_001'), { recursive: true });
    const cacheDir = join(dir, 'cache', 'packages');
    mkdirSync(cacheDir, { recursive: true });
    let releaseEnsure!: () => void;
    let ensureStartedResolve!: () => void;
    const ensureStarted = new Promise<void>((resolve) => {
      ensureStartedResolve = resolve;
    });
    const revoked: string[] = [];
    let starts = 0;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: dir,
      cacheHostDir: cacheDir,
      allowBuildNetwork: true,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      persistentRunner: {
        async startPersistentContainer() {
          starts += 1;
          throw new Error('runner must not start after preflight cancellation');
        },
      },
      egressManager: {
        enabled: true,
        async ensureReady() {
          ensureStartedResolve();
          await new Promise<void>((resolve) => {
            releaseEnsure = resolve;
          });
        },
        getNetworkName: () => 'ailora-egress-net',
        async issueToken(req) {
          return {
            tokenId: `tok_${req.jobId}`,
            proxyUrl: 'http://tok:x@ailora-egress-proxy:3128',
            expiresAtMs: Date.now() + 60_000,
          };
        },
        async revokeToken(tokenId) {
          revoked.push(tokenId);
        },
        activeTokenCount: () => 0,
        async health() {
          return {
            enabled: true,
            network_name: 'ailora-egress-net',
            proxy_container: 'ailora-egress-proxy',
            proxy_running: true,
            active_tokens: 0,
          };
        },
        async shutdown() {},
      },
    });
    try {
      const controller = new AbortController();
      const startOutcome = runtime
        .startJob(
          makeJobStartRequest({
            overrides: { job_id: 'job_abort_preflight', network_profile: 'build' },
          }),
          controller.signal,
        )
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      await ensureStarted;
      controller.abort();
      releaseEnsure();
      const startError = await startOutcome;
      expect(startError).toBeInstanceOf(AiloraError);
      expect((startError as AiloraError).code).toBe('ERR_CONFLICT');
      expect(starts).toBe(0);
      expect(revoked).toEqual(['tok_job_abort_preflight']);
      const polled = await runtime.pollJob(
        makeControlRequest('job_poll', { job_id: 'job_abort_preflight', run_id: 'run_001' }),
      );
      expect(polled.status).toBe('killed');
    } finally {
      runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('waits for Docker creation confirmation before returning a persistent handle', async () => {
    class FakeDockerChild extends EventEmitter {
      readonly stdin = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        write: vi.fn(),
        end: vi.fn(),
      });
      readonly stdout = new EventEmitter();
      readonly stderr = new EventEmitter();
      readonly kill = vi.fn(() => true);
    }
    const child = new FakeDockerChild();
    let inspectCalls = 0;
    const killCalls: string[] = [];
    const fakeExecFile = (
      _command: string,
      args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ): void => {
      if (args[0] === 'inspect') {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          callback(
            new Error('command failed'),
            '',
            'Error response from daemon: No such container: ailora-job-race',
          );
          return;
        }
        callback(null, 'running\n', '');
        return;
      }
      if (args[0] === 'kill') {
        killCalls.push(args[1] ?? '');
        callback(null, '', '');
        return;
      }
      callback(new Error(`unexpected docker ${args.join(' ')}`), '', '');
    };
    const runner = new DockerCliRunner({
      spawnFn: (() => child) as unknown as typeof import('node:child_process').spawn,
      execFileFn: fakeExecFile as unknown as typeof import('node:child_process').execFile,
    });
    let resolved = false;
    const started = runner
      .startPersistentContainer({
        containerName: 'ailora-job-race',
        dockerArgs: ['run', '--name', 'ailora-job-race'],
        maxOutputBytes: 1024,
      })
      .then((handle) => {
        resolved = true;
        return handle;
      });
    child.emit('spawn');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(inspectCalls).toBe(1);
    expect(resolved).toBe(false);
    for (let attempt = 0; attempt < 60 && !resolved; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const handle = await started;
    expect(handle.containerName).toBe('ailora-job-race');
    expect(inspectCalls).toBeGreaterThanOrEqual(2);
    expect(killCalls).toEqual([]);
    await handle.kill();
    expect(killCalls).toEqual(['ailora-job-race']);
  });

  it('mounts verified agentskills.io and agent-plugin skill_mounts read-only under /skills and binds HMAC', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-skill-mounts-'));
    try {
      mkdirSync(join(dir, 'tasks', 'run_001'), { recursive: true });
      // agentskills_dir_v1 layout (root SKILL.md + scripts/)
      const rootSkillDir = join(dir, 'workspace', 'plugins', 'pdf-extract', 'scripts');
      mkdirSync(rootSkillDir, { recursive: true });
      writeFileSync(
        join(dir, 'workspace', 'plugins', 'pdf-extract', 'SKILL.md'),
        '---\nname: pdf-extract\ndescription: Extract PDFs\n---\nRun script.\n',
      );
      writeFileSync(join(rootSkillDir, 'extract.py'), 'print("ok")\n');
      // agent_plugin_v1 nested layout (skills/<key>/SKILL.md)
      const nestedSkillDir = join(
        dir,
        'workspace',
        'plugins',
        'suite-pack',
        'skills',
        'helper',
        'scripts',
      );
      mkdirSync(nestedSkillDir, { recursive: true });
      writeFileSync(
        join(dir, 'workspace', 'plugins', 'suite-pack', 'skills', 'helper', 'SKILL.md'),
        '---\nname: helper\ndescription: Helper\n---\nHelp.\n',
      );
      writeFileSync(join(nestedSkillDir, 'run.sh'), 'echo ok\n');

      const skillMounts = [
        {
          plugin_name: 'pdf-extract',
          skill_key: 'pdf-extract',
          mount_name: 'pdf-extract',
          read_only: true as const,
        },
        {
          plugin_name: 'suite-pack',
          skill_key: 'helper',
          mount_name: 'helper',
          read_only: true as const,
        },
      ];
      const execReq = makeExecRequest({
        overrides: { job_id: 'job_skills_ro', skill_mounts: skillMounts },
      });
      const built = buildHardenedDockerArgs(execReq, {
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dataHostDir: dir,
        dataContainerDir: dir,
      });
      const argsStr = built.dockerArgs.join(' ');
      expect(argsStr).toContain(':/skills/pdf-extract:ro');
      expect(argsStr).toContain(':/skills/helper:ro');
      expect(built.dockerArgs).toContain('AILORA_SKILLS_DIR=/skills');
      expect(built.dockerArgs).not.toContain('CLAUDE_PLUGIN_ROOT=/plugin-root');

      // Persistent job also mounts skill_mounts read-only.
      const persistReq = makeJobStartRequest({
        overrides: { job_id: 'job_persist_skills', skill_mounts: skillMounts },
      });
      const builtPersist = buildHardenedPersistentDockerArgs(persistReq, {
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dataHostDir: dir,
        dataContainerDir: dir,
      });
      expect(builtPersist.dockerArgs.join(' ')).toContain(':/skills/pdf-extract:ro');
      expect(builtPersist.dockerArgs).toContain('AILORA_SKILLS_DIR=/skills');

      // Tampering with skill_mounts breaks the signed HMAC approval envelope.
      const tamperedReq = {
        ...execReq,
        skill_mounts: [skillMounts[0]!],
      };
      expect(() =>
        verifyApprovalEnvelope(
          BROKER_SECRET,
          buildBrokerExecApprovalPayload(tamperedReq),
          {
            token: tamperedReq.approval_token,
            expiresAtMs: tamperedReq.approval_expires_at_ms,
          },
          Date.now(),
        ),
      ).toThrow(/approval/i);

      // Clean-room requests reject skill_mounts fail-closed.
      mkdirSync(join(dir, 'artifacts', 'art_001'), { recursive: true });
      const cleanRoomReq = makeExecRequest({
        overrides: {
          job_id: 'job_cleanroom_skills',
          clean_room: true,
          mounts: { artifact_subdir: 'artifacts/art_001' },
          skill_mounts: [skillMounts[0]!],
        },
      });
      expect(() =>
        buildHardenedDockerArgs(cleanRoomReq, {
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          dataHostDir: dir,
          dataContainerDir: dir,
        }),
      ).toThrow(/clean_room.*skills/i);

      // Missing skill fails closed.
      const missingSkillReq = makeExecRequest({
        overrides: {
          job_id: 'job_missing_skill',
          skill_mounts: [
            {
              plugin_name: 'does-not-exist',
              skill_key: 'missing',
              read_only: true as const,
            },
          ],
        },
      });
      expect(() =>
        buildHardenedDockerArgs(missingSkillReq, {
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          dataHostDir: dir,
          dataContainerDir: dir,
        }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mounts .claude-plugin root read-only and injects CLAUDE_PLUGIN_ROOT for skill_mounts and plugin_mount (ADR-0124)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-broker-claude-plugin-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'ailora-broker-claude-outside-'));
    try {
      mkdirSync(join(dir, 'tasks', 'run_001'), { recursive: true });
      const pluginRoot = join(dir, 'workspace', 'plugins', 'unified-devkit');
      mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
      mkdirSync(join(pluginRoot, 'skills', 'repo-report', 'scripts'), { recursive: true });
      mkdirSync(join(pluginRoot, 'scripts'), { recursive: true });
      writeFileSync(
        join(pluginRoot, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'unified-devkit', version: '1.0.0' }),
      );
      writeFileSync(
        join(pluginRoot, 'skills', 'repo-report', 'SKILL.md'),
        '---\nname: repo-report\ndescription: Repo report\n---\nUse $CLAUDE_PLUGIN_ROOT/scripts/run.sh\n',
      );
      writeFileSync(join(pluginRoot, 'scripts', 'run.sh'), 'echo ok\n');

      const hostDir = '/srv/ailora-data';
      const skillMounts = [
        {
          plugin_name: 'unified-devkit',
          skill_key: 'repo-report',
          mount_name: 'repo-report',
          read_only: true as const,
        },
      ];

      // 1. Exec request with .claude-plugin skill_mounts mounts plugin root :ro and sets CLAUDE_PLUGIN_ROOT
      const builtExec = buildHardenedDockerArgs(
        makeExecRequest({ overrides: { job_id: 'job_claude_skill', skill_mounts: skillMounts } }),
        {
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          dataHostDir: hostDir,
          dataContainerDir: dir,
        },
      );
      const execJoined = builtExec.dockerArgs.join(' ');
      expect(execJoined).toContain(
        `${hostDir}/workspace/plugins/unified-devkit/skills/repo-report:/skills/repo-report:ro`,
      );
      expect(execJoined).toContain(`${hostDir}/workspace/plugins/unified-devkit:/plugin-root:ro`);
      expect(execJoined).not.toContain(':/plugin-root:rw');
      expect(builtExec.dockerArgs).toContain('AILORA_SKILLS_DIR=/skills');
      expect(builtExec.dockerArgs).toContain('CLAUDE_PLUGIN_ROOT=/plugin-root');

      // 2. Persistent job also mounts .claude-plugin root :ro and injects CLAUDE_PLUGIN_ROOT
      const builtPersist = buildHardenedPersistentDockerArgs(
        makeJobStartRequest({
          overrides: { job_id: 'job_claude_persist', skill_mounts: skillMounts },
        }),
        {
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          dataHostDir: hostDir,
          dataContainerDir: dir,
        },
      );
      expect(builtPersist.dockerArgs.join(' ')).toContain(
        `${hostDir}/workspace/plugins/unified-devkit:/plugin-root:ro`,
      );
      expect(builtPersist.dockerArgs).toContain('CLAUDE_PLUGIN_ROOT=/plugin-root');

      // 3. Explicit plugin_mount injects BOTH AILORA_PLUGIN_ROOT and CLAUDE_PLUGIN_ROOT without duplicate /plugin-root mounts
      const builtCombined = buildHardenedDockerArgs(
        makeExecRequest({
          overrides: {
            job_id: 'job_claude_combined',
            plugin_mount: { name: 'unified-devkit', data_quota_mb: 8 },
            skill_mounts: skillMounts,
          },
        }),
        {
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
          dataHostDir: hostDir,
          dataContainerDir: dir,
        },
      );
      const pluginRootMounts = builtCombined.dockerArgs.filter((arg) =>
        arg.endsWith(':/plugin-root:ro'),
      );
      expect(pluginRootMounts).toHaveLength(1);
      expect(builtCombined.dockerArgs).toContain('AILORA_PLUGIN_ROOT=/plugin-root');
      expect(builtCombined.dockerArgs).toContain('CLAUDE_PLUGIN_ROOT=/plugin-root');

      // 4. Symlink anywhere inside a .claude-plugin root fails closed with ERR_SANDBOX_PATH_VIOLATION
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
      let symlinkCreated = false;
      try {
        symlinkSync(join(outsideDir, 'secret.txt'), join(pluginRoot, 'scripts', 'escape-link.txt'));
        symlinkCreated = true;
      } catch (err) {
        if (process.platform !== 'win32' || err instanceof AiloraError) throw err;
      }
      if (symlinkCreated) {
        const error = captureError(() =>
          buildHardenedDockerArgs(
            makeExecRequest({
              overrides: { job_id: 'job_claude_symlink', skill_mounts: skillMounts },
            }),
            {
              allowedImages: [DEFAULT_SANDBOX_IMAGE],
              dataHostDir: hostDir,
              dataContainerDir: dir,
            },
          ),
        );
        expect(error.code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      } else {
        expect(process.platform).toBe('win32');
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
