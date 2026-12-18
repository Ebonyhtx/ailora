import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
});
