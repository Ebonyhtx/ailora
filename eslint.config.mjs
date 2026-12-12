import js from '@eslint/js';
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
      'private-docs/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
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
        { type: 'core', pattern: 'packages/core/src/**' },
        { type: 'server-config', pattern: 'apps/server/src/config/**' },
        { type: 'server-db', pattern: 'apps/server/src/db/**' },
        { type: 'server-llm', pattern: 'apps/server/src/llm/**' },
        { type: 'server-vault', pattern: 'apps/server/src/vault/**' },
        { type: 'server-approval', pattern: 'apps/server/src/approval/**' },
        { type: 'server-capabilities', pattern: 'apps/server/src/capabilities/**' },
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
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          rules: [
            { from: { type: 'protocol' }, allow: [{ to: { type: 'protocol' } }] },
            { from: { type: 'design-tokens' }, allow: [{ to: { type: 'design-tokens' } }] },
            {
              from: { type: 'core' },
              allow: [
                { to: { type: 'core' } },
                { to: { type: 'protocol' } },
                { to: { type: 'design-tokens' } },
              ],
            },
            { from: { type: 'server-config' }, allow: [{ to: { type: 'server-config' } }, { to: { type: 'protocol' } }] },
            { from: { type: 'server-db' }, allow: [{ to: { type: 'server-db' } }, { to: { type: 'server-config' } }, { to: { type: 'protocol' } }] },
            { from: { type: 'server-vault' }, allow: [{ to: { type: 'server-vault' } }, { to: { type: 'server-config' } }, { to: { type: 'protocol' } }] },
            { from: { type: 'server-approval' }, allow: [{ to: { type: 'server-approval' } }, { to: { type: 'server-db' } }, { to: { type: 'protocol' } }] },
            {
              from: { type: 'server-llm' },
              allow: [
                { to: { type: 'server-llm' } },
                { to: { type: 'server-db' } },
                { to: { type: 'server-vault' } },
                { to: { type: 'server-config' } },
                { to: { type: 'protocol' } },
              ],
            },
            {
              from: { type: 'server-capabilities' },
              allow: [
                { to: { type: 'server-capabilities' } },
                { to: { type: 'server-approval' } },
                { to: { type: 'server-vault' } },
                { to: { type: 'server-config' } },
                { to: { type: 'protocol' } },
              ],
            },
            {
              from: { type: 'server-orchestrator' },
              allow: [
                { to: { type: 'server-orchestrator' } },
                { to: { type: 'server-capabilities' } },
                { to: { type: 'server-approval' } },
                { to: { type: 'server-llm' } },
                { to: { type: 'server-db' } },
                { to: { type: 'server-config' } },
                { to: { type: 'protocol' } },
              ],
            },
            {
              from: { type: 'server-steward' },
              allow: [
                { to: { type: 'server-steward' } },
                { to: { type: 'server-llm' } },
                { to: { type: 'server-db' } },
                { to: { type: 'server-config' } },
                { to: { type: 'protocol' } },
              ],
            },
            {
              from: { type: 'server-interaction' },
              allow: [
                { to: { type: 'server-interaction' } },
                { to: { type: 'server-orchestrator' } },
                { to: { type: 'server-steward' } },
                { to: { type: 'server-approval' } },
                { to: { type: 'server-llm' } },
                { to: { type: 'server-db' } },
                { to: { type: 'server-config' } },
                { to: { type: 'protocol' } },
              ],
            },
            {
              from: { type: ['web', 'mobile', 'desktop'] },
              allow: [
                { to: { type: ['web', 'mobile', 'desktop'] } },
                { to: { type: 'core' } },
                { to: { type: 'protocol' } },
                { to: { type: 'design-tokens' } },
              ],
            },
            {
              from: { type: 'sandbox-broker' },
              allow: [{ to: { type: 'sandbox-broker' } }, { to: { type: 'protocol' } }],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/core/**', 'packages/protocol/**', 'packages/design-tokens/**'],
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
    files: ['apps/server/src/interaction/**', 'apps/server/src/steward/**'],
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
  }
);
