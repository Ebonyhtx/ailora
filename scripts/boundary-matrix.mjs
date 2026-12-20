/**
 * Single architectural boundary matrix (11 server elements + shared packages + client roots).
 * Consumed by both `eslint.config.mjs` (full import resolution) and `scripts/check-boundaries.mjs`
 * (fast gate) so the two checks can never drift apart.
 */

/** @typedef {{ readonly type: string; readonly pattern: string; readonly allow: readonly string[] }} ElementBoundary */

/** @type {readonly ElementBoundary[]} */
export const ELEMENT_BOUNDARIES = [
  { type: 'protocol', pattern: 'packages/protocol/src/**', allow: ['protocol'] },
  { type: 'design-tokens', pattern: 'packages/design-tokens/src/**', allow: ['design-tokens'] },
  {
    type: 'model-option-map',
    pattern: 'packages/model-option-map/src/**',
    allow: ['model-option-map'],
  },
  {
    type: 'server-config',
    pattern: 'apps/server/src/config/**',
    allow: ['server-config', 'protocol'],
  },
  {
    type: 'server-db',
    pattern: 'apps/server/src/db/**',
    allow: ['server-db', 'server-config', 'protocol'],
  },
  {
    type: 'server-vault',
    pattern: 'apps/server/src/vault/**',
    allow: ['server-vault', 'server-config', 'protocol'],
  },
  {
    type: 'server-approval',
    pattern: 'apps/server/src/approval/**',
    allow: ['server-approval', 'server-db', 'protocol'],
  },
  {
    type: 'server-llm',
    pattern: 'apps/server/src/llm/**',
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
    type: 'server-capabilities',
    pattern: 'apps/server/src/capabilities/**',
    allow: ['server-capabilities', 'server-approval', 'server-vault', 'server-config', 'protocol'],
  },
  {
    type: 'server-worker',
    pattern: 'apps/server/src/worker/**',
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
    type: 'server-watch',
    pattern: 'apps/server/src/watch/**',
    allow: ['server-watch', 'server-db', 'server-llm', 'server-config', 'protocol'],
  },
  {
    type: 'server-orchestrator',
    pattern: 'apps/server/src/orchestrator/**',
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
    type: 'server-steward',
    pattern: 'apps/server/src/steward/**',
    allow: ['server-steward', 'server-llm', 'server-db', 'server-config', 'protocol'],
  },
  {
    type: 'server-interaction',
    pattern: 'apps/server/src/interaction/**',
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
    type: 'web',
    pattern: 'apps/web/src/**',
    allow: ['web', 'mobile', 'desktop', 'protocol', 'design-tokens', 'model-option-map'],
  },
  {
    type: 'mobile',
    pattern: 'apps/mobile/src/**',
    allow: ['web', 'mobile', 'desktop', 'protocol', 'design-tokens', 'model-option-map'],
  },
  {
    type: 'desktop',
    pattern: 'apps/desktop/src/**',
    allow: ['web', 'mobile', 'desktop', 'protocol', 'design-tokens', 'model-option-map'],
  },
  {
    type: 'sandbox-broker',
    pattern: 'services/sandbox-broker/src/**',
    allow: ['sandbox-broker', 'protocol'],
  },
  {
    type: 'ailora-runner',
    pattern: 'services/ailora-runner/src/**',
    allow: ['ailora-runner', 'protocol'],
  },
];

export const BOUNDARY_RULES = ELEMENT_BOUNDARIES.map(({ type, allow }) => ({
  from: [type],
  allow: [...allow],
}));

export const PURE_PACKAGE_ELEMENTS = ['protocol', 'design-tokens', 'model-option-map'];

/** External/client packages that pure shared packages must never import (no JSX/DOM/RN). */
export const PURE_PACKAGE_FORBIDDEN_IMPORTS = [
  'react',
  'react-dom',
  'react-native',
  'react-native-web',
  'expo',
  '@ailora/web',
  '@ailora/mobile',
  '@ailora/desktop',
];

/** Files ignored by both ESLint boundaries rules and the fast gate. */
export const BOUNDARY_IGNORE_PATTERNS = [
  '**/*.test.ts',
  '**/*.spec.ts',
  '**/*.test.tsx',
  '**/*.spec.tsx',
];

const ELEMENT_BY_DIR = ELEMENT_BOUNDARIES.map((element) => ({
  type: element.type,
  dir: element.pattern.replace(/\/\*\*$/, ''),
}));

/** Resolve a repo-relative POSIX path to its boundary element type, or undefined. */
export function elementForPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  for (const entry of ELEMENT_BY_DIR) {
    if (normalized === entry.dir || normalized.startsWith(`${entry.dir}/`)) {
      return entry.type;
    }
  }
  return undefined;
}

/** Resolve a repo-relative file path to the boundary element that owns its directory. */
export function elementDefinitionForPath(relPath) {
  const type = elementForPath(relPath);
  return ELEMENT_BOUNDARIES.find((element) => element.type === type);
}

export const PACKAGE_IMPORT_ELEMENTS = {
  '@ailora/protocol': 'protocol',
  '@ailora/design-tokens': 'design-tokens',
  '@ailora/model-option-map': 'model-option-map',
};
