import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Server suites spawn child processes/HTTPS fixtures and run alongside web/protocol suites
    // under turbo; give slower machines headroom instead of tripping Vitest's 5s default.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Windows temp-dir renames in plugin lifecycle tests intermittently hit EPERM when dozens
    // of suites run in parallel; bound workers so the required `pnpm test` gate is deterministic.
    maxWorkers: 4,
  },
});
