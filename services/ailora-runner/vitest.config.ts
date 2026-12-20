import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Tests spawn local fake ACP processes/HTTPS fixtures; allow headroom under monorepo parallel runs.
    testTimeout: 45_000,
    hookTimeout: 45_000,
  },
});
