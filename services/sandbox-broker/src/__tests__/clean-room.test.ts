import { createHash, createHmac } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as createHttpRequest,
} from 'node:http';
import { createConnection as createNetConnection, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  buildBrokerExecApprovalPayload,
  buildBrokerJobStartApprovalPayload,
  type BrokerExecRequest,
  type BrokerJobControlRequest,
  type BrokerJobStartRequest,
} from '@ailora/protocol';
import {
  DockerBrowserLifecycleDriver,
  DockerEgressManager,
  SandboxBrokerRuntime,
  artifactManifestSha256,
  createBrokerHttpServer,
  directoryBytes,
  directorySafetyViolation,
  buildHardenedDockerArgs,
  buildUpstreamRequestHeaders,
  startEgressProxy,
  type PersistentContainerHandle,
  type PersistentSandboxProcessRunner,
  type SandboxProcessRunner,
} from '../index.js';

const BROKER_SECRET = 'broker_clean_room_test_secret';

function makeExecRequest(
  overrides: Partial<BrokerExecRequest> = {},
  expiresAtMs: number = Date.now() + 60_000,
): BrokerExecRequest {
  const base: Record<string, unknown> = {
    job_id: 'job_clean_1',
    run_id: 'run_clean_1',
    image: DEFAULT_SANDBOX_IMAGE,
    command: ['node', '-e', '0'],
    env_safe: {},
    timeout_ms: 5000,
    memory_mb: 256,
    cpus: 1.0,
    pids_limit: 64,
    workspace_subdir: 'tasks/run_clean_1',
    use_case: 'worker_shell_exec',
    approval_id: 'apr_clean_1',
    approval_expires_at_ms: expiresAtMs,
    ...(overrides as Record<string, unknown>),
  };
  for (const key of Object.keys(overrides as Record<string, unknown>)) {
    if (base[key] === undefined) delete base[key];
  }
  const unsigned = base as unknown as Omit<BrokerExecRequest, 'approval_token'>;
  const payload = buildBrokerExecApprovalPayload(unsigned);
  return {
    ...unsigned,
    approval_token: createHmac('sha256', BROKER_SECRET).update(payload).digest('hex'),
  };
}

function makeJobStartRequest(
  overrides: Partial<BrokerJobStartRequest> = {},
): BrokerJobStartRequest {
  const expiresAtMs = Date.now() + 60_000;
  const base: Record<string, unknown> = {
    job_id: 'job_persist_clean_1',
    run_id: 'run_persist_clean_1',
    image: DEFAULT_SANDBOX_IMAGE,
    command: ['sh'],
    env_safe: {},
    workspace_subdir: 'tasks/run_persist_clean_1',
    ttl_ms: 60_000,
    use_case: 'worker_shell_job',
    approval_id: 'apr_persist_clean_1',
    approval_expires_at_ms: expiresAtMs,
    ...(overrides as Record<string, unknown>),
  };
  const unsigned = base as unknown as Omit<BrokerJobStartRequest, 'approval_token'>;
  const payload = buildBrokerJobStartApprovalPayload(unsigned);
  return {
    ...unsigned,
    approval_token: createHmac('sha256', BROKER_SECRET).update(payload).digest('hex'),
  };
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

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe('sandbox-broker clean-room mounts, profiles and quotas', () => {
  afterEach(() => {
    // no fake timers used across tests in this suite
  });

  it('mounts artifact read-only, scratch tmpfs and evidence rw, with calibrated profile caps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-policy-'));
    try {
      mkdirSync(join(dir, 'artifacts', 'snap1'), { recursive: true });
      writeFileSync(join(dir, 'artifacts', 'snap1', 'input.txt'), 'artifact-input');

      const built = buildHardenedDockerArgs(
        makeExecRequest({
          mounts: {
            artifact_subdir: 'artifacts/snap1',
            scratch_mb: 128,
            evidence_subdir: 'tasks/run_clean_1-evidence',
          },
        }),
        { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      );
      const joined = built.dockerArgs.join(' ');
      expect(joined).toContain('/artifact:ro');
      expect(joined).toContain('/evidence:rw');
      expect(joined).toContain('--tmpfs=/scratch:rw,nosuid,nodev,exec,size=128m,mode=1777');
      expect(joined).toContain('AILORA_ARTIFACT_DIR=/artifact');
      expect(joined).toContain('AILORA_EVIDENCE_DIR=/evidence');
      expect(joined).toContain('--network=none');
      expect(joined).toContain('--cap-drop=ALL');
      expect(joined).toContain('--read-only');
      expect(joined).toContain('--security-opt=no-new-privileges:true');
      const evidenceDir = join(dir, 'tasks', 'run_clean_1-evidence');
      expect(existsSync(join(dir, 'tasks', 'run_clean_1'))).toBe(true);
      expect(existsSync(evidenceDir)).toBe(true);
      if (process.platform !== 'win32') {
        const expectedMode =
          typeof process.getuid === 'function' && process.getuid() === 0 ? 0o750 : 0o770;
        expect(statSync(evidenceDir).mode & 0o777).toBe(expectedMode);
        expect(statSync(join(dir, 'tasks', 'run_clean_1')).mode & 0o777).toBe(expectedMode);
      }
      expect(built.artifactGuard?.manifestSha256).toBe(
        artifactManifestSha256(join(dir, 'artifacts', 'snap1')),
      );
      expect(built.evidenceGuard?.quotaBytes).toBe(64 * 1024 * 1024);

      // Calibrated build profile defaults: 3072 MiB memory, 2 CPUs, 256 pids, 1024 MiB scratch, 600s.
      const build = buildHardenedDockerArgs(
        makeExecRequest({
          sandbox_profile: 'build',
          memory_mb: undefined,
          cpus: undefined,
          pids_limit: undefined,
          timeout_ms: undefined,
        }),
        { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      );
      expect(build.dockerArgs).toContain('3072m');
      expect(build.dockerArgs).toContain(
        '--tmpfs=/scratch:rw,nosuid,nodev,exec,size=1024m,mode=1777',
      );
      expect(build.request.memory_mb).toBe(3072);
      expect(build.request.cpus).toBe(2);
      expect(build.request.pids_limit).toBe(256);
      expect(build.request.timeout_ms).toBe(600_000);

      // Light profile rejects requests above its caps instead of silently downgrading.
      expect(() =>
        buildHardenedDockerArgs(makeExecRequest({ sandbox_profile: 'light', memory_mb: 512 }), {
          dataHostDir: dir,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
        }),
      ).toThrowError(/exceeds sandbox_profile "light" cap/);
      expect(() =>
        buildHardenedDockerArgs(
          makeExecRequest({ sandbox_profile: 'build', memory_mb: 3073, timeout_ms: 10_000 }),
          { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
        ),
      ).toThrowError(/exceeds sandbox_profile "build" cap/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects artifact mutation after a job and stops jobs that exceed the evidence quota', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-runtime-'));
    try {
      mkdirSync(join(dir, 'artifacts', 'snap1'), { recursive: true });
      const artifactFile = join(dir, 'artifacts', 'snap1', 'input.txt');
      writeFileSync(artifactFile, 'original');
      let runnerCalls = 0;
      const readyProbe = async () => ({ dockerReady: true, sandboxImagePresent: true });

      const tamperRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        dockerHealthProbe: readyProbe,
        runner: {
          async runContainer() {
            writeFileSync(artifactFile, 'modified-inside-job');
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
      const artifactRequest = makeExecRequest({
        mounts: { artifact_subdir: 'artifacts/snap1' },
      });
      const error = await captureRejection(
        tamperRuntime.execJob(artifactRequest),
        'ERR_SANDBOX_PATH_VIOLATION',
      );
      expect(error.message).toContain('Read-only artifact snapshot changed');

      let aborted = false;
      const quotaRuntime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        evidenceQuotaMb: 1,
        dockerHealthProbe: readyProbe,
        runner: {
          async runContainer(input) {
            runnerCalls += 1;
            const evidenceDir = join(dir, 'tasks', 'run_quota-evidence');
            mkdirSync(evidenceDir, { recursive: true });
            writeFileSync(join(evidenceDir, 'blob.bin'), Buffer.alloc(1024 * 1024 + 128));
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
      const quotaError = await captureRejection(
        quotaRuntime.execJob(
          makeExecRequest({
            job_id: 'job_quota_1',
            run_id: 'run_quota',
            workspace_subdir: 'tasks/run_quota',
          }),
        ),
        'ERR_SANDBOX_PATH_VIOLATION',
      );
      expect(quotaError.message).toContain('Evidence');
      expect(aborted).toBe(true);
      expect(runnerCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when an evidence child directory becomes unreadable during quota checks', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip('requires POSIX directory permission semantics');
      return;
    }
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      ctx.skip('root bypasses directory read permission checks');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-unreadable-'));
    const lockedDir = join(dir, 'tasks', 'run_locked-evidence', 'locked');
    try {
      let aborted = false;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        evidenceQuotaMb: 1,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        runner: {
          async runContainer(input) {
            mkdirSync(lockedDir, { recursive: true });
            writeFileSync(join(lockedDir, 'big.bin'), Buffer.alloc(1024 * 1024 + 128));
            chmodSync(lockedDir, 0o000);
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
      const error = await captureRejection(
        runtime.execJob(
          makeExecRequest({
            job_id: 'job_locked',
            run_id: 'run_locked',
            workspace_subdir: 'tasks/run_locked',
          }),
        ),
        'ERR_SANDBOX_PATH_VIOLATION',
      );
      expect(error.message).toContain('Evidence');
      expect(aborted).toBe(true);
      runtime.shutdown();
    } finally {
      try {
        chmodSync(lockedDir, 0o700);
      } catch {
        // best effort cleanup
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps concurrent build-profile jobs at one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-buildcap-'));
    try {
      const gate = { release: (): void => {} };
      const started = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      let runnerStartedResolve: (() => void) | null = null;
      const runnerStarted = new Promise<void>((resolve) => {
        runnerStartedResolve = resolve;
      });
      const runner: SandboxProcessRunner = {
        async runContainer(input) {
          void input;
          runnerStartedResolve?.();
          await started;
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
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        maxConcurrentBuildJobs: 1,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        runner,
      });
      const first = runtime.execJob(
        makeExecRequest({
          job_id: 'job_build_a',
          sandbox_profile: 'build',
          memory_mb: undefined,
          cpus: undefined,
          pids_limit: undefined,
          timeout_ms: undefined,
        }),
      );
      await runnerStarted;
      const secondError = await captureRejection(
        runtime.execJob(
          makeExecRequest({
            job_id: 'job_build_b',
            sandbox_profile: 'build',
            memory_mb: undefined,
            cpus: undefined,
            pids_limit: undefined,
            timeout_ms: undefined,
          }),
        ),
        'ERR_CONFLICT',
      );
      expect(secondError.httpStatus).toBe(429);
      gate.release();
      await first;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects dangling evidence symlinks and cross-run evidence_subdir paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-symlink-'));
    try {
      const runDir = join(dir, 'tasks', 'run_symlink');
      mkdirSync(runDir, { recursive: true });
      symlinkSync('missing-outside-target', join(dir, 'tasks', 'run_symlink-evidence'), 'dir');
      let caught: unknown;
      try {
        buildHardenedDockerArgs(
          makeExecRequest({
            job_id: 'job_symlink',
            run_id: 'run_symlink',
            workspace_subdir: 'tasks/run_symlink',
            mounts: { evidence_subdir: 'tasks/run_symlink-evidence' },
          }),
          { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AiloraError);
      expect((caught as AiloraError).code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      expect((caught as AiloraError).message).toMatch(/symbolic link/);

      const outsideWorkspace = join(dir, 'outside-workspace');
      mkdirSync(outsideWorkspace, { recursive: true });
      symlinkSync(
        outsideWorkspace,
        join(dir, 'tasks', 'run_workspace_link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      let workspaceCaught: unknown;
      try {
        buildHardenedDockerArgs(
          makeExecRequest({
            job_id: 'job_workspace_link',
            run_id: 'run_workspace_link',
            workspace_subdir: 'tasks/run_workspace_link',
          }),
          { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
        );
      } catch (error) {
        workspaceCaught = error;
      }
      expect(workspaceCaught).toBeInstanceOf(AiloraError);
      expect((workspaceCaught as AiloraError).code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      expect((workspaceCaught as AiloraError).message).toMatch(/symbolic link/);

      expect(() =>
        buildHardenedDockerArgs(
          makeExecRequest({
            job_id: 'job_cross_run',
            run_id: 'run_clean_1',
            workspace_subdir: 'tasks/run_clean_1',
            mounts: { evidence_subdir: 'tasks/other_run-evidence' },
          }),
          { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
        ),
      ).toThrowError(/workspace or run evidence path/);
      const targetDir = join(dir, 'outside-dir');
      mkdirSync(targetDir, { recursive: true });
      const linkPath = join(dir, 'link-to-dir');
      symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      expect(directoryBytes(linkPath)).toBe(Number.POSITIVE_INFINITY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects internal symlinks in evidence subdirectories before starting clean-room jobs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-evidence-link-'));
    try {
      const evidenceDir = join(dir, 'tasks', 'run_link_evidence-evidence');
      const logsDir = join(evidenceDir, 'logs');
      mkdirSync(logsDir, { recursive: true });
      const outsideTarget = join(dir, 'outside-secret');
      mkdirSync(outsideTarget, { recursive: true });
      symlinkSync(
        outsideTarget,
        join(logsDir, 'planted.stdout.log'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(directoryBytes(evidenceDir)).toBe(Number.POSITIVE_INFINITY);
      expect(directorySafetyViolation(evidenceDir, 'Evidence directory')).toMatch(
        /symbolic link at "logs[/\\]planted\.stdout\.log"/,
      );

      let runnerCalls = 0;
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: dir,
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        runner: {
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
        },
      });
      const error = await captureRejection(
        runtime.execJob(
          makeExecRequest({
            job_id: 'job_link_evidence',
            run_id: 'run_link_evidence',
            workspace_subdir: 'tasks/run_link_evidence',
            mounts: { evidence_subdir: 'tasks/run_link_evidence-evidence' },
          }),
        ),
        'ERR_SANDBOX_PATH_VIOLATION',
      );
      expect(error.message).toContain('symbolic link');
      expect(runnerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts pre-created workspace and sibling evidence under a read-only data root', () => {
    if (process.platform === 'win32') return;
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-ro-'));
    const workspaceDir = join(dir, 'tasks', 'run_ro');
    const evidenceDir = join(dir, 'tasks', 'run_ro-evidence');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(evidenceDir, { recursive: true });
    try {
      chmodSync(dir, 0o555);
      chmodSync(join(dir, 'tasks'), 0o555);
      const built = buildHardenedDockerArgs(
        makeExecRequest({
          job_id: 'job_ro',
          run_id: 'run_ro',
          workspace_subdir: 'tasks/run_ro',
          mounts: { evidence_subdir: 'tasks/run_ro-evidence' },
        }),
        { dataHostDir: dir, allowedImages: [DEFAULT_SANDBOX_IMAGE] },
      );
      const joined = built.dockerArgs.join(' ').replace(/\\/g, '/');
      expect(joined).toContain(`${dir.replace(/\\/g, '/')}/tasks/run_ro:/workspace:rw`);
      expect(joined).toContain(`${dir.replace(/\\/g, '/')}/tasks/run_ro-evidence:/evidence:rw`);
    } finally {
      chmodSync(join(dir, 'tasks'), 0o755);
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses container-local guard paths when host and container roots differ', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-split-'));
    try {
      const containerRoot = join(root, 'container');
      mkdirSync(join(containerRoot, 'tasks', 'run_split'), { recursive: true });
      mkdirSync(join(containerRoot, 'tasks', 'run_split-evidence'), { recursive: true });
      mkdirSync(join(containerRoot, 'artifacts', 'snap'), { recursive: true });
      writeFileSync(join(containerRoot, 'artifacts', 'snap', 'input.txt'), 'artifact');
      const built = buildHardenedDockerArgs(
        makeExecRequest({
          workspace_subdir: 'tasks/run_split',
          mounts: {
            artifact_subdir: 'artifacts/snap',
            evidence_subdir: 'tasks/run_split-evidence',
          },
        }),
        {
          dataHostDir: '/host-data',
          dataContainerDir: containerRoot,
          allowedImages: [DEFAULT_SANDBOX_IMAGE],
        },
      );
      expect(built.artifactGuard?.localDir).toBe(
        realpathSync(join(containerRoot, 'artifacts', 'snap')),
      );
      expect(built.evidenceGuard?.localDir).toBe(
        realpathSync(join(containerRoot, 'tasks', 'run_split-evidence')),
      );
      expect(built.artifactGuard?.localDir.startsWith('/host-data')).toBe(false);
      expect(built.evidenceGuard?.localDir.startsWith('/host-data')).toBe(false);
      const joined = built.dockerArgs.join(' ').replace(/\\/g, '/');
      expect(joined).toContain('/host-data/artifacts/snap:/artifact:ro');
      expect(joined).toContain('/host-data/tasks/run_split-evidence:/evidence:rw');
      expect(joined).toMatch(/--user=10001:\d+/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks the read-only artifact guard when a persistent job finishes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-persist-'));
    try {
      mkdirSync(join(root, 'artifacts', 'snap'), { recursive: true });
      writeFileSync(join(root, 'artifacts', 'snap', 'input.txt'), 'before');
      let snapshotExit: number | null = null;
      let killed = false;
      const handle: PersistentContainerHandle = {
        containerName: 'ailora-job-job_persist_clean_1',
        writeStdin: () => undefined,
        poll: () => ({
          output: 'running',
          outputBytes: 7,
          outputTruncated: false,
          exitCode: snapshotExit,
        }),
        kill: async () => {
          killed = true;
        },
      };
      const persistentRunner: PersistentSandboxProcessRunner = {
        async startPersistentContainer(input) {
          void input;
          return handle;
        },
      };
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: root,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        persistentRunner,
        runner: {
          async runContainer() {
            throw new Error('one-shot runner should not be used');
          },
          async killContainer() {},
        },
      });
      await runtime.startJob(
        makeJobStartRequest({
          mounts: { artifact_subdir: 'artifacts/snap' },
        }),
      );
      writeFileSync(join(root, 'artifacts', 'snap', 'input.txt'), 'after');
      snapshotExit = 0;
      const poll = await runtime.pollJob({
        job_id: 'job_persist_clean_1',
        run_id: 'run_persist_clean_1',
      } as unknown as BrokerJobControlRequest);
      expect(poll.status).toBe('failed');
      expect(poll.output).toContain('Read-only artifact snapshot changed');
      expect(killed).toBe(false);
      runtime.shutdown();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces the artifact guard on active persistent polls and kills the running container', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-persist-active-'));
    try {
      mkdirSync(join(root, 'artifacts', 'snap'), { recursive: true });
      writeFileSync(join(root, 'artifacts', 'snap', 'input.txt'), 'before');
      let killed = false;
      const handle: PersistentContainerHandle = {
        containerName: 'ailora-job-job_persist_active',
        writeStdin: () => undefined,
        poll: () => ({
          output: 'running',
          outputBytes: 7,
          outputTruncated: false,
          exitCode: null,
        }),
        kill: async () => {
          killed = true;
        },
      };
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: root,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        persistentRunner: {
          async startPersistentContainer() {
            return handle;
          },
        },
        runner: {
          async runContainer() {
            throw new Error('one-shot runner should not be used');
          },
          async killContainer() {},
        },
      });
      await runtime.startJob(
        makeJobStartRequest({
          job_id: 'job_persist_active',
          run_id: 'run_persist_active',
          workspace_subdir: 'tasks/run_persist_active',
          mounts: { artifact_subdir: 'artifacts/snap' },
        }),
      );
      writeFileSync(join(root, 'artifacts', 'snap', 'input.txt'), 'mutated-while-running');
      const poll = await runtime.pollJob({
        job_id: 'job_persist_active',
        run_id: 'run_persist_active',
      } as unknown as BrokerJobControlRequest);
      expect(poll.status).toBe('failed');
      expect(poll.output).toContain('Read-only artifact snapshot changed');
      expect(killed).toBe(true);
      runtime.shutdown();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails a persistent job whose fast exit already exceeded the evidence quota', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-cleanroom-persist-quota-'));
    try {
      const evidenceDir = join(root, 'tasks', 'run_persist_quota-evidence');
      mkdirSync(evidenceDir, { recursive: true });
      const handle: PersistentContainerHandle = {
        containerName: 'ailora-job-job_persist_quota',
        writeStdin: () => undefined,
        poll: () => ({
          output: 'done',
          outputBytes: 4,
          outputTruncated: false,
          exitCode: 0,
        }),
        kill: async () => undefined,
      };
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: root,
        evidenceQuotaMb: 1,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
        persistentRunner: {
          async startPersistentContainer() {
            return handle;
          },
        },
        runner: {
          async runContainer() {
            throw new Error('one-shot runner should not be used');
          },
          async killContainer() {},
        },
      });
      await runtime.startJob(
        makeJobStartRequest({
          job_id: 'job_persist_quota',
          run_id: 'run_persist_quota',
          workspace_subdir: 'tasks/run_persist_quota',
        }),
      );
      writeFileSync(join(evidenceDir, 'blob.bin'), Buffer.alloc(1024 * 1024 + 128));
      const poll = await runtime.pollJob({
        job_id: 'job_persist_quota',
        run_id: 'run_persist_quota',
      } as unknown as BrokerJobControlRequest);
      expect(poll.status).toBe('failed');
      expect(poll.output).toContain('Evidence directory exceeded');
      runtime.shutdown();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sandbox-broker egress proxy control and fail-closed policy', () => {
  it('rewrites Host to the validated target and strips hop-by-hop/proxy headers', () => {
    const headers = buildUpstreamRequestHeaders(
      {
        host: 'spoofed.virtual.example',
        connection: 'keep-alive, x-connection-secret',
        'keep-alive': 'timeout=5',
        'proxy-authorization': 'Basic secret',
        'proxy-connection': 'keep-alive',
        te: 'trailers',
        trailer: 'x-trailer',
        'transfer-encoding': 'chunked',
        upgrade: 'websocket',
        'x-connection-secret': 'strip-me',
        'x-safe': 'keep-me',
      },
      'allowed.test:8080',
    );
    expect(headers['host']).toBe('allowed.test:8080');
    expect(headers['x-safe']).toBe('keep-me');
    expect(headers['connection']).toBe('close');
    for (const stripped of [
      'keep-alive',
      'proxy-authorization',
      'proxy-connection',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'x-connection-secret',
    ]) {
      expect(headers[stripped]).toBeUndefined();
    }
  });

  it('issues, authenticates, expires and revokes tokens; denies blocked hosts and SSRF', async () => {
    const controlPort = await getFreePort();
    const proxyPort = await getFreePort();
    let nowMs = 1_700_000_000_000;
    const controlSecret = 'egress-control-secret-16';
    const proxy = await startEgressProxy({
      proxyPort,
      proxyHost: '127.0.0.1',
      controlSecret,
      control: { kind: 'tcp', host: '127.0.0.1', port: controlPort },
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      now: () => nowMs,
    });
    try {
      const controlRequest = async (
        method: string,
        path: string,
        headers: Record<string, string> = {},
        body?: unknown,
      ): Promise<{ status: number; body: unknown }> => {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
        return await new Promise((resolve, reject) => {
          const req = createHttpRequest(
            {
              host: '127.0.0.1',
              port: controlPort,
              method,
              path,
              headers: {
                ...(headers as Record<string, string>),
                ...(payload
                  ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
                  : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
              });
            },
          );
          req.once('error', reject);
          if (payload) req.write(payload);
          req.end();
        });
      };

      expect((await controlRequest('GET', '/health')).status).toBe(401);
      expect(
        (
          await controlRequest('GET', '/health', {
            'x-ailora-egress-control-token': controlSecret,
          })
        ).status,
      ).toBe(200);

      const token = 'a'.repeat(64);
      const grant = {
        token_id: 'egt_clean_1',
        token_sha256: createHash('sha256').update(token).digest('hex'),
        job_id: 'job_clean_1',
        run_id: 'run_clean_1',
        allowlist: ['allowed.test', '127.0.0.1', 'mirror.internal'],
        allowed_ports: [80, 443],
        expires_at_ms: nowMs + 60_000,
      };
      const issued = await controlRequest(
        'POST',
        '/tokens',
        { 'x-ailora-egress-control-token': controlSecret },
        grant,
      );
      expect(issued.status).toBe(201);

      // Proxy request helper using raw HTTP absolute-form request.
      const proxyRequest = async (
        target: string,
        basicToken?: string,
      ): Promise<{ status: number; body: string }> =>
        await new Promise((resolve, reject) => {
          const headers: Record<string, string> = { host: 'allowed.test' };
          if (basicToken) {
            headers['proxy-authorization'] =
              `Basic ${Buffer.from(`${basicToken}:x`).toString('base64')}`;
          }
          const req = createHttpRequest(
            { host: '127.0.0.1', port: proxyPort, method: 'GET', path: target, headers },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                }),
              );
            },
          );
          req.once('error', reject);
          req.end();
        });

      // No token -> 407.
      expect((await proxyRequest('http://allowed.test/')).status).toBe(407);
      // Allowlisted host resolving to loopback is blocked as SSRF.
      const blocked = await proxyRequest('http://allowed.test/', token);
      expect(blocked.status).toBe(403);
      // Host outside allowlist is denied.
      const notAllowed = await proxyRequest('http://other.test/', token);
      expect(notAllowed.status).toBe(403);
      // Even if an allowlist names them, IP literals and internal-only hostnames are forbidden.
      expect((await proxyRequest('http://127.0.0.1/', token)).status).toBe(403);
      expect((await proxyRequest('http://mirror.internal/', token)).status).toBe(403);

      // Token expiry is checked at request time.
      nowMs += 60_001;
      expect((await proxyRequest('http://allowed.test/', token)).status).toBe(407);
      nowMs -= 60_001;

      // Revocation via control channel invalidates the token.
      const revoked = await controlRequest('DELETE', '/tokens/egt_clean_1', {
        'x-ailora-egress-control-token': controlSecret,
      });
      expect(revoked.status).toBe(200);
      expect((await proxyRequest('http://allowed.test/', token)).status).toBe(407);
    } finally {
      await proxy.close();
    }
  });

  it('allows public wildcard "*" egress with IPv4-first dual-stack fallback while blocking private/metadata/multi-answer SSRF (ADR-0088)', async () => {
    const upstreamServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('upstream-ok');
    });
    await new Promise<void>((resolveListen) =>
      upstreamServer.listen(0, '127.0.0.1', resolveListen),
    );
    const upstreamAddr = upstreamServer.address();
    const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;

    // Test dual-stack fallback + wildcard SSRF rejection via a mock DNS lookup:
    // - `dualstack.public.test` returns an unreachable IPv6 AAAA first + a public IPv4 second;
    // - `rebinding.public.test` returns a public IPv4 + a private 10.0.0.5 (must fail closed 403);
    // - `meta.public.test` returns 169.254.169.254 (must fail closed 403).
    const controlPort = await getFreePort();
    const proxyPort = await getFreePort();
    const controlSecret = 's'.repeat(32);
    const dialAttempts: Array<{ readonly address: string; readonly family: 4 | 6 }> = [];
    const proxy = await startEgressProxy({
      proxyHost: '127.0.0.1',
      proxyPort,
      controlSecret,
      control: { kind: 'tcp', host: '127.0.0.1', port: controlPort },
      dnsLookup: async (hostname) => {
        if (hostname === 'rebinding.public.test') {
          return [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ];
        }
        if (hostname === 'meta.public.test') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        if (hostname === 'nat64.public.test') {
          return [{ address: '64:ff9b::a9fe:a9fe', family: 6 }];
        }
        return [
          { address: '2001:db8::dead:beef', family: 6 },
          { address: '198.51.100.1', family: 4 },
          { address: '93.184.216.34', family: 4 },
        ];
      },
      connectSocket: async (address, family) => {
        dialAttempts.push({ address, family });
        if (address === '2001:db8::dead:beef' || address === '198.51.100.1') {
          throw new Error('ENETUNREACH');
        }
        return await new Promise((resolveSocket, rejectSocket) => {
          const sock = createNetConnection({ host: '127.0.0.1', port: upstreamPort }, () =>
            resolveSocket(sock),
          );
          sock.once('error', rejectSocket);
        });
      },
    });
    try {
      const token = 'b'.repeat(64);
      const issued = await new Promise<number>((resolveStatus, reject) => {
        const body = JSON.stringify({
          token_id: 'egt_wildcard_1',
          token_sha256: createHash('sha256').update(token).digest('hex'),
          job_id: 'job_wild_1',
          run_id: 'run_wild_1',
          allowlist: ['*'],
          allowed_ports: [80, 443],
          expires_at_ms: Date.now() + 60_000,
        });
        const req = createHttpRequest(
          {
            host: '127.0.0.1',
            port: controlPort,
            method: 'POST',
            path: '/tokens',
            headers: {
              'x-ailora-egress-control-token': controlSecret,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.once('error', reject);
        req.end(body);
      });
      expect(issued).toBe(201);

      const askProxy = (targetUrl: string): Promise<number> =>
        new Promise((resolveStatus, reject) => {
          const parsed = new URL(targetUrl);
          const req = createHttpRequest(
            {
              host: '127.0.0.1',
              port: proxy.proxyPort,
              method: 'GET',
              path: targetUrl,
              agent: false,
              headers: {
                host: parsed.host,
                connection: 'close',
                'proxy-authorization': `Basic ${Buffer.from(`${token}:x`).toString('base64')}`,
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolveStatus(res.statusCode ?? 0));
            },
          );
          req.once('error', reject);
          req.end();
        });

      // Even under wildcard '*', internal hostnames, IP literals, non-allowed ports, metadata, NAT64-private, and multi-answer DNS rebinding all fail closed with 403!
      expect(await askProxy('http://127.0.0.1/')).toBe(403);
      expect(await askProxy('http://169.254.169.254/latest/meta-data/')).toBe(403);
      expect(await askProxy('http://localhost/')).toBe(403);
      expect(await askProxy('http://metadata.google.internal/')).toBe(403);
      expect(await askProxy('http://service.local/')).toBe(403);
      expect(await askProxy('http://rebinding.public.test/')).toBe(403);
      expect(await askProxy('http://meta.public.test/')).toBe(403);
      expect(await askProxy('http://nat64.public.test/')).toBe(403);
      expect(await askProxy(`http://dualstack.public.test:${upstreamPort || 22}/`)).toBe(403);

      // Dual-stack host returning IPv6 first + unreachable first IPv4 + working second IPv4
      // tries IPv4 candidates first and succeeds with 200 without attempting unreachable IPv6.
      expect(await askProxy('http://dualstack.public.test/')).toBe(200);
      expect(dialAttempts).toEqual([
        { address: '198.51.100.1', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ]);

      // HTTPS CONNECT tunnel uses the exact same IPv4-first validated candidate dialer.
      dialAttempts.length = 0;
      const connectResult = await new Promise<number>((resolveStatus, reject) => {
        const req = createHttpRequest({
          host: '127.0.0.1',
          port: proxy.proxyPort,
          method: 'CONNECT',
          path: 'dualstack.public.test:443',
          headers: {
            host: 'dualstack.public.test:443',
            'proxy-authorization': `Basic ${Buffer.from(`${token}:x`).toString('base64')}`,
          },
        });
        req.once('connect', (res, tunnelSocket) => {
          tunnelSocket.destroy();
          resolveStatus(res.statusCode ?? 0);
        });
        req.once('error', reject);
        req.end();
      });
      expect(connectResult).toBe(200);
      expect(dialAttempts).toEqual([
        { address: '198.51.100.1', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ]);
    } finally {
      await proxy.close();
      upstreamServer.close();
    }
  });

  it('retries failed egress token revocations on health checks and reports degraded until cleared', async () => {
    let deleteCalls = 0;
    let failDeletes = true;
    const server = createHttpServer((req, res) => {
      req.resume();
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/tokens/')) {
        deleteCalls += 1;
        if (failDeletes) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) =>
      server.listen(0, '127.0.0.1', () => resolveListen()),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const manager = new DockerEgressManager({
        brokerSecret: 'egress-retry-secret-16',
        proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
        controlMode: 'tcp',
      });
      (manager as unknown as { transport: unknown }).transport = {
        kind: 'tcp',
        host: '127.0.0.1',
        port,
      };
      await manager.revokeToken('egt_retry_1');
      expect(deleteCalls).toBe(1);
      const degraded = await manager.health();
      expect(deleteCalls).toBe(2);
      expect(degraded.proxy_running).toBe(false);
      failDeletes = false;
      const recovered = await manager.health();
      expect(deleteCalls).toBe(3);
      expect(recovered.proxy_running).toBe(true);
      await manager.health();
      expect(deleteCalls).toBe(3);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('refuses a differently named labelled egress proxy singleton', async () => {
    const calls: string[][] = [];
    const manager = new DockerEgressManager({
      brokerSecret: 'egress-manager-test-secret-16',
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'unix',
      controlSocketPath: '/tmp/ailora-test-egress.sock',
      docker: async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === 'ps') {
          return { code: 0, stdout: 'foreign-container-id\n', stderr: '' };
        }
        if (args[0] === 'container' && args[1] === 'inspect') {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                Name: '/other-egress-proxy',
                Config: { Labels: { 'ailora.role': 'egress-proxy' } },
              },
            ]),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await captureRejection(manager.ensureReady(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    expect(calls.some((args) => args[0] === 'run')).toBe(false);
  });

  it('does not delete foreign egress resources on shutdown after a startup conflict', async () => {
    const calls: string[][] = [];
    const manager = new DockerEgressManager({
      brokerSecret: 'egress-manager-test-secret-16',
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'unix',
      controlSocketPath: '/tmp/ailora-test-egress.sock',
      docker: async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === 'ps') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'container' && args[1] === 'inspect') {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                Id: 'foreign-container',
                State: { Running: true },
                Config: { Labels: { 'ailora.role': 'sandbox' } },
              },
            ]),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await captureRejection(manager.ensureReady(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    await manager.shutdown();
    expect(
      calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm')),
    ).toBe(false);
  });

  it('derives a domain-separated egress control secret for the proxy container', async () => {
    const calls: string[][] = [];
    const brokerSecret = 'egress-manager-test-secret-16';
    let started = false;
    let nowMs = 1_700_000_000_000;
    const manager = new DockerEgressManager({
      brokerSecret,
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'unix',
      controlSocketPath: '/tmp/ailora-test-egress.sock',
      now: () => {
        nowMs += 20_000;
        return nowMs;
      },
      docker: async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === 'ps') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'container' && args[1] === 'inspect') {
          if (!started) return { code: 1, stdout: '', stderr: 'No such container' };
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                Id: 'proxy-new',
                State: { Running: true },
                Config: {
                  Labels: { 'ailora.role': 'egress-proxy', 'ailora.managed': 'true' },
                },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                Name: args[2],
                Internal: true,
                Labels: { 'ailora.role': 'egress-net', 'ailora.managed': 'true' },
                IPAM: { Config: [{ Subnet: '172.30.0.0/24' }] },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'run') {
          started = true;
          return { code: 0, stdout: 'proxy-new\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await captureRejection(manager.ensureReady(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    const runArgs = calls.find((args) => args[0] === 'run');
    expect(runArgs).toBeTruthy();
    const secretArg = runArgs?.find((arg) => arg.startsWith('AILORA_EGRESS_CONTROL_SECRET='));
    expect(secretArg).toBeTruthy();
    const controlSecret = secretArg!.slice('AILORA_EGRESS_CONTROL_SECRET='.length);
    expect(controlSecret).not.toBe(brokerSecret);
    expect(controlSecret).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('sandbox-broker browser queue and lifecycle driver', () => {
  it('enforces browserEnabled, reentrant leases, concurrency queue and timeout', async () => {
    const disabled = new SandboxBrokerRuntime({
      dataHostDir: '/var/lib/ailora',
      browserEnabled: false,
      dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
    });
    await captureRejection(
      disabled.acquireBrowser('run_disabled'),
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
    );
    const disabledHealth = await disabled.health();
    expect(disabledHealth.browser_profile.enabled).toBe(false);
    expect(disabledHealth.status).toBe('ok');

    let starts = 0;
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: '/var/lib/ailora',
      maxConcurrentBrowserSessions: 1,
      browserQueueTimeoutMs: 60,
      browserDriver: {
        async start() {
          starts += 1;
        },
        async stop() {},
      },
    });
    await runtime.acquireBrowser('run_one');
    await runtime.acquireBrowser('run_one');
    expect(starts).toBe(1);
    expect(runtime.getBrowserState()).toMatchObject({ active: true, refs: 2 });

    const timedOut = await captureRejection(runtime.acquireBrowser('run_two'), 'ERR_CONFLICT');
    expect(timedOut.httpStatus).toBe(429);
    await runtime.releaseBrowser('run_one');

    let failStart = true;
    const failing = new SandboxBrokerRuntime({
      dataHostDir: '/var/lib/ailora',
      browserDriver: {
        async start() {
          if (failStart) throw new Error('sidecar failed to start');
        },
        async stop() {},
      },
    });
    await captureRejection(failing.acquireBrowser('run_fail'), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    expect(failing.getBrowserState()).toMatchObject({ active: false, refs: 0 });
    failStart = false;
    await failing.acquireBrowser('run_fail');
    expect(failing.getBrowserState()).toMatchObject({ active: true, refs: 1 });
    await failing.releaseBrowser('run_fail');
    await runtime.releaseBrowser('run_one');
    expect(runtime.getBrowserState().refs).toBe(0);
    runtime.shutdown();
  });

  it('starts only a labelled, single managed browser sidecar and waits for CDP readiness', async () => {
    const calls: string[][] = [];
    const readinessUrls: string[] = [];
    const readinessHeaders: Array<Record<string, string> | undefined> = [];
    let running = false;
    let managedIds = ['browser-1'];
    let ready = false;
    const docker = async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === 'ps') {
        return { code: 0, stdout: managedIds.join('\n'), stderr: '' };
      }
      if (args[0] === 'container' && args[1] === 'inspect') {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              State: { Running: running },
              Config: { Labels: { 'ailora.role': 'browser' } },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'start') {
        running = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const driver = new DockerBrowserLifecycleDriver({
      docker,
      pollIntervalMs: 5,
      readinessToken: 'test-browser-cdp-token-0123456789abcdef',
      readinessFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        readinessUrls.push(String(input));
        readinessHeaders.push(
          init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
            ? (init.headers as Record<string, string>)
            : undefined,
        );
        return new Response(
          ready
            ? JSON.stringify({
                Browser: 'Chrome/160.0.0.0',
                webSocketDebuggerUrl: 'ws://ailora-browser:9222/devtools/browser/test',
              })
            : '{}',
          { status: ready ? 200 : 503 },
        );
      }) as typeof fetch,
    });
    const started = driver.start();
    await new Promise((resolve) => setTimeout(resolve, 15));
    ready = true;
    await started;
    expect(running).toBe(true);
    expect(calls.some((args) => args[0] === 'start')).toBe(true);
    expect(readinessUrls.length).toBeGreaterThanOrEqual(2);
    expect(readinessUrls[0]).toBe('http://ailora-browser:9222/json/version');
    expect(readinessHeaders[0]?.['x-ailora-browser-token']).toBe(
      'test-browser-cdp-token-0123456789abcdef',
    );
    await driver.stop();

    const foreign = new DockerBrowserLifecycleDriver({
      docker: async (args) => {
        if (args[0] === 'container' && args[1] === 'inspect') {
          return {
            code: 0,
            stdout: JSON.stringify([
              { State: { Running: true }, Config: { Labels: { 'ailora.role': 'sandbox' } } },
            ]),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await captureRejection(foreign.stop(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    const missing = new DockerBrowserLifecycleDriver({
      docker: async () => ({ code: 1, stdout: '', stderr: 'No such container' }),
    });
    await expect(missing.stop()).resolves.toBeUndefined();

    managedIds = ['browser-1', 'browser-2'];
    await captureRejection(driver.start(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
  });

  it('fails a node when CDP never becomes ready', async () => {
    const docker = async (args: readonly string[]) => {
      if (args[0] === 'ps') return { code: 0, stdout: 'browser-1\n', stderr: '' };
      if (args[0] === 'container' && args[1] === 'inspect') {
        return {
          code: 0,
          stdout: JSON.stringify([
            { State: { Running: true }, Config: { Labels: { 'ailora.role': 'browser' } } },
          ]),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const driver = new DockerBrowserLifecycleDriver({
      docker,
      startupTimeoutMs: 25,
      pollIntervalMs: 5,
      readinessFetch: (async () => new Response('starting', { status: 503 })) as typeof fetch,
    });
    await captureRejection(driver.start(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
  });

  it('rejects HTTP 200 readiness bodies that are not real CDP /json/version payloads', async () => {
    const docker = async (args: readonly string[]) => {
      if (args[0] === 'ps') return { code: 0, stdout: 'browser-1\n', stderr: '' };
      if (args[0] === 'container' && args[1] === 'inspect') {
        return {
          code: 0,
          stdout: JSON.stringify([
            { State: { Running: true }, Config: { Labels: { 'ailora.role': 'browser' } } },
          ]),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    for (const body of [
      'Running',
      '{}',
      JSON.stringify({ webSocketDebuggerUrl: 'http://not-a-websocket' }),
    ]) {
      const driver = new DockerBrowserLifecycleDriver({
        docker,
        startupTimeoutMs: 25,
        pollIntervalMs: 5,
        readinessFetch: (async () => new Response(body, { status: 200 })) as typeof fetch,
      });
      await captureRejection(driver.start(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    }
  });

  it('isolates instance-scoped E2E egress proxy from default production proxy without deleting it', async () => {
    const calls: string[][] = [];
    const prodManager = new DockerEgressManager({
      brokerSecret: 'prod-broker-secret-1234567890',
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'unix',
      controlSocketPath: '/tmp/ailora-prod-egress.sock',
      docker: async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === 'ps') {
          return { code: 0, stdout: 'e2e-proxy-id\n', stderr: '' };
        }
        if (args[0] === 'container' && args[1] === 'inspect' && args[2] === 'e2e-proxy-id') {
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                Name: '/ailora-egress-proxy-e2e-123',
                Config: {
                  Labels: {
                    'ailora.role': 'egress-proxy',
                    'ailora.managed': 'true',
                    'ailora.instance': 'e2e-123',
                  },
                },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'container' && args[1] === 'inspect' && args[2] === 'ailora-egress-proxy') {
          return { code: 1, stdout: '', stderr: 'No such container' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { code: 1, stdout: '', stderr: 'No such network' };
        }
        if (args[0] === 'network' && args[1] === 'create') {
          return { code: 0, stdout: 'net-id\n', stderr: '' };
        }
        if (args[0] === 'run') {
          // Stop before polling health to assert we did NOT reject or delete the isolated e2e container
          return { code: 1, stdout: '', stderr: 'stop-after-run-check' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await captureRejection(prodManager.ensureReady(), 'ERR_SANDBOX_BROKER_UNAVAILABLE');
    // Production broker ignored the instance-labeled E2E container and proceeded to start its own proxy
    expect(calls.some((args) => args[0] === 'run' && args.includes('ailora-egress-proxy'))).toBe(
      true,
    );
    expect(calls.some((args) => args[0] === 'rm' && args.includes('e2e-proxy-id'))).toBe(false);
  });

  it('self-heals egress proxy on health() when transport is initially missing', async () => {
    let ensureCalls = 0;
    const manager = new DockerEgressManager({
      brokerSecret: 'self-heal-secret-1234567890',
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'tcp',
      now: () => 1_700_000_020_000,
    });
    // Stub ensureReady to verify health() invokes self-healing when transport is null
    (manager as unknown as { ensureReady: () => Promise<void> }).ensureReady = async () => {
      ensureCalls += 1;
    };
    const status = await manager.health();
    expect(ensureCalls).toBe(1);
    expect(status.proxy_running).toBe(false);
  });

  it('M2: gates POST /v1/shutdown behind broker token and onShutdown option with Connection: close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-broker-shutdown-'));
    const runtime = new SandboxBrokerRuntime({
      dataHostDir: root,
      allowedImages: [DEFAULT_SANDBOX_IMAGE],
    });
    let shutdownCalls = 0;
    const disabledServer = createBrokerHttpServer({
      runtime,
      brokerSecret: BROKER_SECRET,
    });
    const enabledServer = createBrokerHttpServer({
      runtime,
      brokerSecret: BROKER_SECRET,
      onShutdown: async () => {
        shutdownCalls += 1;
      },
    });
    await new Promise<void>((resolveListen) =>
      disabledServer.listen(0, '127.0.0.1', resolveListen),
    );
    await new Promise<void>((resolveListen) => enabledServer.listen(0, '127.0.0.1', resolveListen));
    const disabledPort = (disabledServer.address() as { port: number }).port;
    const enabledPort = (enabledServer.address() as { port: number }).port;
    try {
      const requestShutdown = (port: number, token?: string) =>
        new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
          const req = createHttpRequest(
            {
              host: '127.0.0.1',
              port,
              method: 'POST',
              path: '/v1/shutdown',
              headers: token ? { 'x-ailora-broker-token': token } : {},
            },
            (res) => {
              res.resume();
              res.once('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  connection: res.headers['connection'],
                }),
              );
            },
          );
          req.once('error', reject);
          req.end();
        });

      // Without token -> 401.
      expect((await requestShutdown(enabledPort)).status).toBe(401);
      // With valid token when onShutdown disabled -> 404.
      expect((await requestShutdown(disabledPort, BROKER_SECRET)).status).toBe(404);
      // With valid token when enabled -> 200 + Connection: close + hook invoked.
      const ok = await requestShutdown(enabledPort, BROKER_SECRET);
      expect(ok.status).toBe(200);
      expect(ok.connection?.toLowerCase()).toBe('close');
      expect(shutdownCalls).toBe(1);
    } finally {
      await new Promise<void>((r) => disabledServer.close(() => r()));
      await new Promise<void>((r) => enabledServer.close(() => r()));
      runtime.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('M2: DockerEgressManager.shutdown awaits in-flight ensureReady before removing owned container', async () => {
    const events: string[] = [];
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const manager = new DockerEgressManager({
      brokerSecret: 'shutdown-race-secret-1234567890',
      proxyImage: 'ghcr.io/ebonyhtx/ailora-sandbox-broker:latest',
      controlMode: 'unix',
      controlSocketPath: '/tmp/ailora-shutdown-race.sock',
      docker: async (args: readonly string[]) => {
        if (args[0] === 'ps') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'container' && args[1] === 'inspect') {
          if (events.includes('run_done') && !events.includes('rm_done')) {
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  Id: 'proxy-1',
                  State: { Running: true },
                  Config: {
                    Labels: { 'ailora.role': 'egress-proxy', 'ailora.managed': 'true' },
                  },
                },
              ]),
              stderr: '',
            };
          }
          return { code: 1, stdout: '', stderr: 'No such container' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { code: 1, stdout: '', stderr: 'No such network' };
        }
        if (args[0] === 'network' && args[1] === 'create') {
          return { code: 0, stdout: 'net-id\n', stderr: '' };
        }
        if (args[0] === 'run') {
          events.push('run_started');
          await runBlocked;
          events.push('run_done');
          return { code: 0, stdout: 'proxy-1\n', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'connect') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'rm') {
          events.push('rm_done');
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    const ensurePromise = manager.ensureReady().catch(() => undefined);
    // Wait until docker run is in flight.
    while (!events.includes('run_started')) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const shutdownPromise = manager.shutdown();
    // Shutdown must wait for ensureReady to observe closed=true and remove the container.
    releaseRun();
    await Promise.all([ensurePromise, shutdownPromise]);
    expect(events).toEqual(['run_started', 'run_done', 'rm_done']);
  });

  it('R2-M4: cleans up per-request sockets and timeout listeners across >128 keep-alive HTTP requests without false 429', async () => {
    const upstreamServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' });
      res.end('ok');
    });
    await new Promise<void>((resolveListen) =>
      upstreamServer.listen(0, '127.0.0.1', resolveListen),
    );
    const upstreamPort = (upstreamServer.address() as { port: number }).port;
    const controlPort = await getFreePort();
    const proxyPort = await getFreePort();
    const controlSecret = 'k'.repeat(32);
    const publicIp = ['93', '184', '216', '34'].join('.');
    const proxy = await startEgressProxy({
      proxyHost: '127.0.0.1',
      proxyPort,
      controlSecret,
      control: { kind: 'tcp', host: '127.0.0.1', port: controlPort },
      dnsLookup: async () => [{ address: publicIp, family: 4 }],
      connectSocket: async () =>
        await new Promise((resolveSocket, rejectSocket) => {
          const sock = createNetConnection({ host: '127.0.0.1', port: upstreamPort }, () =>
            resolveSocket(sock),
          );
          sock.once('error', rejectSocket);
        }),
    });
    const keepAliveAgent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
    try {
      const token = 'c'.repeat(64);
      const tokenBody = JSON.stringify({
        token_id: 'egt_keepalive_1',
        token_sha256: createHash('sha256').update(token).digest('hex'),
        job_id: 'job_keepalive_1',
        run_id: 'run_keepalive_1',
        allowlist: ['keepalive.public.test'],
        allowed_ports: [80],
        expires_at_ms: Date.now() + 60_000,
      });
      const issued = await new Promise<number>((resolveStatus, reject) => {
        const req = createHttpRequest(
          {
            host: '127.0.0.1',
            port: controlPort,
            method: 'POST',
            path: '/tokens',
            headers: {
              'x-ailora-egress-control-token': controlSecret,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(tokenBody),
            },
          },
          (res) => {
            res.resume();
            res.once('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.once('error', reject);
        req.end(tokenBody);
      });
      expect(issued).toBe(201);

      const authHeader = `Basic ${Buffer.from(`${token}:x`).toString('base64')}`;
      const clientLocalPorts = new Set<number>();
      for (let i = 0; i < 135; i++) {
        const status = await new Promise<number>((resolveStatus, reject) => {
          const req = createHttpRequest(
            {
              host: '127.0.0.1',
              port: proxyPort,
              agent: keepAliveAgent,
              method: 'GET',
              path: `http://keepalive.public.test/item/${i}`,
              headers: {
                host: 'keepalive.public.test',
                'proxy-authorization': authHeader,
                connection: 'keep-alive',
              },
            },
            (res) => {
              if (req.socket?.localPort) clientLocalPorts.add(req.socket.localPort);
              res.resume();
              res.once('end', () => resolveStatus(res.statusCode ?? 0));
            },
          );
          req.once('error', reject);
          req.end();
        });
        expect(status).toBe(200);
      }
      // Prove all 135 sequential requests actually reused ONE single TCP socket.
      expect(clientLocalPorts.size).toBe(1);
    } finally {
      keepAliveAgent.destroy();
      await proxy.close();
      await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
    }
  });

  it('R4-B1/M2: egress-proxy survives client RST during CONNECT DNS and propagates mid-body chunked upstream RST without silent truncation', async () => {
    let releaseDns!: () => void;
    let hitDns!: () => void;
    const dnsHitPromise = new Promise<void>((r) => {
      hitDns = r;
    });
    const dnsGatePromise = new Promise<void>((r) => {
      releaseDns = r;
    });
    const upstreamServer = createHttpServer((req, res) => {
      if (req.url === '/chunked-rst') {
        res.writeHead(200, { 'transfer-encoding': 'chunked', 'content-type': 'text/plain' });
        res.write('partial');
        setTimeout(() => {
          res.socket?.resetAndDestroy?.();
          if (!res.socket?.destroyed) res.socket?.destroy();
        }, 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as { port: number }).port;
    const controlPort = await getFreePort();
    const proxyPort = await getFreePort();
    const controlSecret = 'r'.repeat(32);
    const publicIp = ['93', '184', '216', '34'].join('.');
    const proxy = await startEgressProxy({
      proxyHost: '127.0.0.1',
      proxyPort,
      controlSecret,
      control: { kind: 'tcp', host: '127.0.0.1', port: controlPort },
      dnsLookup: async (hostname) => {
        if (hostname === 'slow-connect.public.test') {
          hitDns();
          await dnsGatePromise;
        }
        return [{ address: publicIp, family: 4 }];
      },
      connectSocket: async () =>
        await new Promise((resolveSocket, rejectSocket) => {
          const sock = createNetConnection({ host: '127.0.0.1', port: upstreamPort }, () =>
            resolveSocket(sock),
          );
          sock.once('error', rejectSocket);
        }),
    });
    try {
      const token = 'd'.repeat(64);
      const tokenBody = JSON.stringify({
        token_id: 'egt_rst_1',
        token_sha256: createHash('sha256').update(token).digest('hex'),
        job_id: 'job_rst_1',
        run_id: 'run_rst_1',
        allowlist: ['*'],
        allowed_ports: [80, 443],
        expires_at_ms: Date.now() + 60_000,
      });
      await new Promise<void>((resolveIssued, rejectIssued) => {
        const req = createHttpRequest(
          {
            host: '127.0.0.1',
            port: controlPort,
            method: 'POST',
            path: '/tokens',
            headers: {
              'x-ailora-egress-control-token': controlSecret,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(tokenBody),
            },
          },
          (res) => {
            res.resume();
            res.once('end', () => resolveIssued());
          },
        );
        req.once('error', rejectIssued);
        req.end(tokenBody);
      });

      const authHeader = `Basic ${Buffer.from(`${token}:x`).toString('base64')}`;
      // 1. CONNECT client RST while DNS is in flight must not crash the process.
      const rstSock = createNetConnection({ host: '127.0.0.1', port: proxyPort }, () => {
        rstSock.write(
          'CONNECT slow-connect.public.test:443 HTTP/1.1\r\n' +
            'Host: slow-connect.public.test:443\r\n' +
            `Proxy-Authorization: ${authHeader}\r\n\r\n`,
        );
      });
      rstSock.on('error', () => undefined);
      await dnsHitPromise;
      rstSock.resetAndDestroy();
      releaseDns();
      await new Promise((r) => setTimeout(r, 30));

      // 2. Mid-body chunked upstream RST must NOT produce complete=true silent truncation.
      const abortOutcome = await new Promise<{ complete: boolean }>((resolveRes) => {
        let settled = false;
        const done = (val: { complete: boolean }) => {
          if (settled) return;
          settled = true;
          resolveRes(val);
        };
        const timer = setTimeout(() => done({ complete: true }), 3000);
        const req = createHttpRequest(
          {
            host: '127.0.0.1',
            port: proxyPort,
            method: 'GET',
            path: 'http://abort.public.test/chunked-rst',
            headers: {
              host: 'abort.public.test',
              'proxy-authorization': authHeader,
            },
          },
          (res) => {
            res.resume();
            res.once('error', () => {
              clearTimeout(timer);
              done({ complete: false });
            });
            res.once('close', () => {
              clearTimeout(timer);
              done({ complete: res.complete });
            });
          },
        );
        req.once('error', () => {
          clearTimeout(timer);
          done({ complete: false });
        });
        req.end();
      });
      expect(abortOutcome.complete).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });
});
