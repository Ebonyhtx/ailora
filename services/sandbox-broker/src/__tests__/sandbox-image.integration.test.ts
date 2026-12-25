import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_IMAGE,
  buildBrokerExecApprovalPayload,
  type BrokerExecRequest,
} from '@ailora/protocol';
import { SandboxBrokerRuntime } from '../index.js';

function dockerSandboxReady(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 8_000 });
    execFileSync('docker', ['image', 'inspect', DEFAULT_SANDBOX_IMAGE], {
      stdio: 'ignore',
      timeout: 8_000,
    });
    return true;
  } catch {
    return false;
  }
}

const integrationReady = dockerSandboxReady();
const requiredIntegration = process.env.AILORA_REQUIRE_DOCKER_INTEGRATION === '1';
const INTEGRATION_BROKER_SECRET = 'integration_broker_secret_32_bytes';

describe('@ailora/sandbox-broker image integration', () => {
  if (requiredIntegration) {
    it('requires a running Docker daemon and DEFAULT_SANDBOX_IMAGE when AILORA_REQUIRE_DOCKER_INTEGRATION=1', () => {
      expect(
        integrationReady,
        `Docker and ${DEFAULT_SANDBOX_IMAGE} are required when AILORA_REQUIRE_DOCKER_INTEGRATION=1 (build deploy/docker/Dockerfile.sandbox and tag it ${DEFAULT_SANDBOX_IMAGE})`,
      ).toBe(true);
    });
  }

  (integrationReady ? it : it.skip)(
    'runs `node --version` inside the hardened sandbox image as a real Docker job',
    async () => {
      const hostDataDir = mkdtempSync(join(tmpdir(), 'ailora-sbx-int-'));
      const runDir = 'tasks/run_node_version';
      mkdirSync(join(hostDataDir, runDir), { recursive: true });
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: hostDataDir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
      });
      try {
        const unsigned = {
          job_id: 'job_node_version',
          run_id: 'run_node_version',
          image: DEFAULT_SANDBOX_IMAGE,
          command: ['node', '--version'],
          env_safe: {},
          timeout_ms: 30_000,
          memory_mb: 256,
          cpus: 0.5,
          pids_limit: 64,
          workspace_subdir: runDir,
          use_case: 'worker_shell_exec',
          approval_id: 'apr_integration_node_version',
          approval_expires_at_ms: Date.now() + 60_000,
        } satisfies Omit<BrokerExecRequest, 'approval_token'>;
        const approvalToken = createHmac('sha256', INTEGRATION_BROKER_SECRET)
          .update(buildBrokerExecApprovalPayload(unsigned), 'utf8')
          .digest('hex');
        const result = await runtime.execJob({ ...unsigned, approval_token: approvalToken });
        expect(result.timed_out).toBe(false);
        expect(result.oom_killed).toBe(false);
        expect(result.exit_code).toBe(0);
        expect(result.stdout.trim()).toMatch(/^v\d+\.\d+\.\d+/);
      } finally {
        runtime.shutdown();
        rmSync(hostDataDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  (integrationReady ? it : it.skip)(
    'ships the baseline convenience toolchains in the hardened sandbox image without pinning fixed versions',
    () => {
      const probe = execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '--network=none',
          '--read-only',
          '--user',
          '10001:10001',
          '--tmpfs',
          '/tmp:rw,nosuid,size=64m',
          '--env',
          'HOME=/tmp',
          '--entrypoint',
          'sh',
          DEFAULT_SANDBOX_IMAGE,
          '-c',
          'for b in node npm yarn pnpm bun python3 jq; do printf "%s=" "$b"; "$b" --version 2>&1 | head -n 1; done',
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(probe).toMatch(/^node=v\d+\.\d+\.\d+/m);
      expect(probe).toMatch(/^npm=\d+\.\d+\.\d+/m);
      expect(probe).toMatch(/^yarn=\d+\.\d+\.\d+/m);
      expect(probe).toMatch(/^pnpm=\d+\.\d+\.\d+/m);
      expect(probe).toMatch(/^bun=\d+\.\d+\.\d+/m);
      expect(probe).toMatch(/^python3=Python \d+\.\d+/m);
    },
    60_000,
  );

  (integrationReady ? it : it.skip)(
    'runs a real clean-room job: artifact read-only + SHA unchanged, scratch exec + quota, evidence persist, network none',
    async () => {
      const hostDataDir = mkdtempSync(join(tmpdir(), 'ailora-sbx-cleanroom-'));
      const runDir = 'tasks/run_mounts';
      mkdirSync(join(hostDataDir, 'artifacts', 'snap1'), { recursive: true });
      const artifactPath = join(hostDataDir, 'artifacts', 'snap1', 'input.txt');
      writeFileSync(artifactPath, 'artifact-once');
      const hashBefore = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
      const script = [
        'echo READ=$(cat /artifact/input.txt)',
        'if (echo workspace-bad > /workspace/ws.txt) 2>/tmp/w.err; then echo WORKSPACE_WRITE_ALLOWED_BAD; else echo WORKSPACE_ISOLATED; fi',
        'if (echo x > /artifact/input.txt) 2>/tmp/a.err; then echo ARTIFACT_WRITE_OK; else echo ARTIFACT_WRITE_DENIED; fi',
        'printf "#!/bin/sh\\necho SCRATCH_EXEC_OK\\n" > /scratch/run.sh',
        'chmod +x /scratch/run.sh',
        '/scratch/run.sh',
        'if (dd if=/dev/zero of=/scratch/big.bin bs=1048576 count=24 2>/tmp/s.err); then echo SCRATCH_WRITE_OK; else echo SCRATCH_QUOTA_DENIED; fi',
        'echo evidence-ok > /evidence/note.txt',
        "node -e \"fetch('http://example.com/',{signal:AbortSignal.timeout(1500)}).then(()=>console.log('NET_OK')).catch(e=>console.log('NET_DENIED:'+(e.cause?.code||e.name)))\"",
      ].join('\n');
      const runtime = new SandboxBrokerRuntime({
        dataHostDir: hostDataDir,
        allowedImages: [DEFAULT_SANDBOX_IMAGE],
        dockerHealthProbe: async () => ({ dockerReady: true, sandboxImagePresent: true }),
      });
      try {
        const unsigned = {
          job_id: 'job_cleanroom_mounts',
          run_id: 'run_mounts',
          image: DEFAULT_SANDBOX_IMAGE,
          command: ['sh', '-c', script],
          env_safe: {},
          timeout_ms: 45_000,
          memory_mb: 256,
          cpus: 0.5,
          pids_limit: 64,
          workspace_subdir: runDir,
          mounts: {
            artifact_subdir: 'artifacts/snap1',
            scratch_mb: 16,
            evidence_subdir: 'tasks/run_mounts-evidence',
          },
          network_profile: 'none',
          clean_room: true,
          use_case: 'worker_acceptance_check',
          approval_id: 'apr_integration_cleanroom_mounts',
          approval_expires_at_ms: Date.now() + 60_000,
        } satisfies Omit<BrokerExecRequest, 'approval_token'>;
        const approvalToken = createHmac('sha256', INTEGRATION_BROKER_SECRET)
          .update(buildBrokerExecApprovalPayload(unsigned), 'utf8')
          .digest('hex');
        const result = await runtime.execJob({ ...unsigned, approval_token: approvalToken });
        expect(result.timed_out).toBe(false);
        expect(result.oom_killed).toBe(false);
        expect(result.exit_code).toBe(0);
        expect(result.stdout).toContain('READ=artifact-once');
        expect(result.stdout).toContain('WORKSPACE_ISOLATED');
        expect(result.stdout).not.toContain('WORKSPACE_WRITE_ALLOWED_BAD');
        expect(result.stdout).toContain('ARTIFACT_WRITE_DENIED');
        expect(result.stdout).toContain('SCRATCH_EXEC_OK');
        expect(result.stdout).toContain('SCRATCH_QUOTA_DENIED');
        expect(result.stdout).toContain('NET_DENIED');
        expect(existsSync(join(hostDataDir, runDir, 'ws.txt'))).toBe(false);
        expect(
          readFileSync(
            join(hostDataDir, 'tasks', 'run_mounts-evidence', 'note.txt'),
            'utf8',
          ).trim(),
        ).toBe('evidence-ok');
        const hashAfter = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
        expect(hashAfter).toBe(hashBefore);
        expect(readFileSync(artifactPath, 'utf8')).toBe('artifact-once');
      } finally {
        runtime.shutdown();
        rmSync(hostDataDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
