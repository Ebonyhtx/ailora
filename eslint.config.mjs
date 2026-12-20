import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import {
  BOUNDARY_IGNORE_PATTERNS,
  BOUNDARY_RULES,
  ELEMENT_BOUNDARIES,
  PURE_PACKAGE_FORBIDDEN_IMPORTS,
} from './scripts/boundary-matrix.mjs';

/**
 * Ailora Architectural Boundary Enforcement (AGENTS.md Section 2 & 4)
 * Enforces role/element import boundaries in apps/server and zero-UI purity in shared packages.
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
      'boundaries/elements': ELEMENT_BOUNDARIES.map(({ type, pattern }) => ({ type, pattern })),
      'boundaries/ignore': BOUNDARY_IGNORE_PATTERNS,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'boundaries/element-types': [
        'error',
        {
          default: 'disallow',
          rules: BOUNDARY_RULES,
        },
      ],
    },
  },
  {
    files: ['packages/protocol/**', 'packages/design-tokens/**', 'packages/model-option-map/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: PURE_PACKAGE_FORBIDDEN_IMPORTS,
          patterns: PURE_PACKAGE_FORBIDDEN_IMPORTS.map((pkg) => `${pkg}/*`),
        },
      ],
    },
  },
  {
    files: ['services/ailora-runner/test-fixtures/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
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
