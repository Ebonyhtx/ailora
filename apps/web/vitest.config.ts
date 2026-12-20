import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    // The 7-tab SettingsDialog interaction test renders/updates the full app several times and
    // runs alongside the server/protocol suites under turbo; keep a realistic timeout for slower
    // machines instead of tripping Vitest's 5s default under parallel CPU load.
    testTimeout: 20_000,
  },
});
