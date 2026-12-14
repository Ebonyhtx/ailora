import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SANDBOX_IMAGE, SandboxBrokerRuntime } from '../index.js';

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

describe('@ailora/sandbox-broker image integration', () => {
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
        const result = await runtime.execJob({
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
        });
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
