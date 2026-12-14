import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';

/**
 * Ailora Architectural Boundary Enforcement (AGENTS.md Section 2 & 4)
 * Enforces unidirectional plane isolation in apps/server and zero-UI purity in shared packages.
 */
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/*.tsbuildinfo',
      'private-docs/**',
      '.ailora-e2e-runs/**',
      '_site/**',
      '.cloudflare/**',
      '.wrangler/**',
      '.turbo/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/**/*.mjs', 'evals/**/*.mjs', 'eslint.config.mjs', 'cloudflare.config.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['website/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ['extensions/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        chrome: 'readonly',
      },
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}', 'apps/web/public/theme-init.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ['apps/web/public/sw.js'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
  },
  {
    files: ['apps/web/public/ws-worker.js'],
    languageOptions: {
      globals: {
        ...globals.worker,
      },
    },
  },
  {
    plugins: {
      boundaries,
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: [
            'tsconfig.base.json',
            'packages/*/tsconfig.json',
            'apps/*/tsconfig.json',
            'services/*/tsconfig.json',
          ],
        },
      },
      'boundaries/elements': [
        { type: 'protocol', pattern: 'packages/protocol/src/**' },
        { type: 'design-tokens', pattern: 'packages/design-tokens/src/**' },
        { type: 'model-option-map', pattern: 'packages/model-option-map/src/**' },
        { type: 'core', pattern: 'packages/core/src/**' },
        { type: 'server-config', pattern: 'apps/server/src/config/**' },
        { type: 'server-db', pattern: 'apps/server/src/db/**' },
        { type: 'server-llm', pattern: 'apps/server/src/llm/**' },
        { type: 'server-vault', pattern: 'apps/server/src/vault/**' },
        { type: 'server-approval', pattern: 'apps/server/src/approval/**' },
        { type: 'server-capabilities', pattern: 'apps/server/src/capabilities/**' },
        { type: 'server-worker', pattern: 'apps/server/src/worker/**' },
        { type: 'server-watch', pattern: 'apps/server/src/watch/**' },
        { type: 'server-orchestrator', pattern: 'apps/server/src/orchestrator/**' },
        { type: 'server-steward', pattern: 'apps/server/src/steward/**' },
        { type: 'server-interaction', pattern: 'apps/server/src/interaction/**' },
        { type: 'web', pattern: 'apps/web/src/**' },
        { type: 'mobile', pattern: 'apps/mobile/src/**' },
        { type: 'desktop', pattern: 'apps/desktop/src/**' },
        { type: 'sandbox-broker', pattern: 'services/sandbox-broker/src/**' },
      ],
      'boundaries/ignore': ['**/*.test.ts', '**/*.spec.ts'],
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'boundaries/element-types': [
        'error',
        {
          default: 'disallow',
          rules: [
            { from: ['protocol'], allow: ['protocol'] },
            { from: ['design-tokens'], allow: ['design-tokens'] },
            { from: ['model-option-map'], allow: ['model-option-map'] },
            { from: ['core'], allow: ['core', 'protocol', 'design-tokens'] },
            { from: ['server-config'], allow: ['server-config', 'protocol'] },
            { from: ['server-db'], allow: ['server-db', 'server-config', 'protocol'] },
            { from: ['server-vault'], allow: ['server-vault', 'server-config', 'protocol'] },
            { from: ['server-approval'], allow: ['server-approval', 'server-db', 'protocol'] },
            {
              from: ['server-llm'],
              allow: [
                'server-llm',
                'server-db',
                'server-vault',
                'server-config',
                'protocol',
                'model-option-map',
              ],
            },
            {
              from: ['server-capabilities'],
              allow: [
                'server-capabilities',
                'server-approval',
                'server-vault',
                'server-config',
                'protocol',
              ],
            },
            {
              from: ['server-worker'],
              allow: [
                'server-worker',
                'server-capabilities',
                'server-approval',
                'server-llm',
                'server-db',
                'server-config',
                'protocol',
                'model-option-map',
              ],
            },
            {
              from: ['server-watch'],
              allow: ['server-watch', 'server-db', 'server-llm', 'server-config', 'protocol'],
            },
            {
              from: ['server-orchestrator'],
              allow: [
                'server-orchestrator',
                'server-worker',
                'server-watch',
                'server-capabilities',
                'server-approval',
                'server-llm',
                'server-db',
                'server-config',
                'protocol',
                'model-option-map',
              ],
            },
            {
              from: ['server-steward'],
              allow: ['server-steward', 'server-llm', 'server-db', 'server-config', 'protocol'],
            },
            {
              from: ['server-interaction'],
              allow: [
                'server-interaction',
                'server-orchestrator',
                'server-steward',
                'server-approval',
                'server-llm',
                'server-db',
                'server-config',
                'design-tokens',
                'model-option-map',
                'protocol',
              ],
            },
            {
              from: ['web', 'mobile', 'desktop'],
              allow: [
                'web',
                'mobile',
                'desktop',
                'core',
                'protocol',
                'design-tokens',
                'model-option-map',
              ],
            },
            { from: ['sandbox-broker'], allow: ['sandbox-broker', 'protocol'] },
          ],
        },
      ],
    },
  },
  {
    files: [
      'packages/core/**',
      'packages/protocol/**',
      'packages/design-tokens/**',
      'packages/model-option-map/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['react', 'react-dom', 'react-native', 'react-native-web'],
          patterns: ['react/*', 'react-native/*'],
        },
      ],
    },
  },
  {
    files: ['apps/server/**', 'services/**'],
    rules: {
      'no-console': 'error',
      'no-restricted-imports': [
        'error',
        {
          paths: ['better-sqlite3'],
        },
      ],
    },
  },
  {
    files: [
      'apps/server/src/interaction/**',
      'apps/server/src/steward/**',
      'apps/server/src/watch/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['dockerode', 'node:child_process'],
        },
      ],
    },
  },
  {
    files: ['apps/mobile/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['@react-native-async-storage/async-storage'],
        },
      ],
    },
  },
);
