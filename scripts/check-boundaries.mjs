#!/usr/bin/env node
/**
 * Architecture boundary & zero-JSX baseline verifier.
 * Operates dependency-free in Foundation phase and enforces plane import rules once src/ exists.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

const PURE_PACKAGE_RULES = {
  'packages/protocol': [
    'react',
    'react-dom',
    'react-native',
    'expo',
    '@ailora/web',
    '@ailora/mobile',
  ],
  'packages/design-tokens': [
    'react',
    'react-dom',
    'react-native',
    'expo',
    '@ailora/web',
    '@ailora/mobile',
  ],
  'packages/core': ['react', 'react-dom', 'react-native', 'expo', '@ailora/web', '@ailora/mobile'],
  'packages/model-option-map': [
    'react',
    'react-dom',
    'react-native',
    'expo',
    '@ailora/web',
    '@ailora/mobile',
  ],
};

const SERVER_PLANE_RULES = {
  'apps/server/src/interaction': [
    '/capabilities',
    '../capabilities',
    '/worker',
    '../worker',
    '/vault',
    '../vault',
  ],
  'apps/server/src/steward': ['/capabilities', '../capabilities', '/worker', '../worker'],
  'apps/server/src/orchestrator': ['/interaction', '../interaction'],
  'apps/server/src/worker': ['/interaction', '../interaction', '/vault', '../vault'],
  'apps/server/src/watch': [
    '/interaction',
    '../interaction',
    '/capabilities',
    '../capabilities',
    '/worker',
    '../worker',
    '/orchestrator',
    '../orchestrator',
    '/vault',
    '../vault',
  ],
};

function* walkTs(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      yield* walkTs(full);
    } else if (/\.tsx?$/.test(entry.name)) {
      yield full;
    }
  }
}

function main() {
  const baselinePath = join(ROOT, '.architecture-baseline.json');
  if (!existsSync(baselinePath)) {
    console.error('[boundaries] FAILED: missing .architecture-baseline.json');
    process.exitCode = 1;
    return;
  }

  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (
    baseline.version !== 1 ||
    !Array.isArray(baseline.violations) ||
    baseline.violations.length > 0
  ) {
    console.error(
      '[boundaries] FAILED: .architecture-baseline.json must declare version=1 and zero baseline violations.',
    );
    process.exitCode = 1;
    return;
  }

  let violations = 0;
  let scannedFiles = 0;

  for (const [layer, banned] of Object.entries({ ...PURE_PACKAGE_RULES, ...SERVER_PLANE_RULES })) {
    const layerDir = join(ROOT, layer);
    for (const file of walkTs(layerDir)) {
      scannedFiles += 1;
      if (layer.startsWith('packages/') && file.endsWith('.tsx')) {
        console.error(
          `[boundaries] VIOLATION: ${relative(ROOT, file)} must not contain JSX (.tsx forbidden in ${layer})`,
        );
        violations += 1;
      }
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const bad of banned) {
          const esc = bad.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
          const re = new RegExp(`(?:from\\s+['"]|require\\(['"])${esc}(?:['"/])`);
          if (re.test(line)) {
            console.error(
              `[boundaries] VIOLATION: ${relative(ROOT, file)}:${idx + 1} imports disallowed "${bad}" in ${layer}`,
            );
            violations += 1;
          }
        }
      });
    }
  }

  if (violations > 0) {
    process.exitCode = 1;
    return;
  }

  console.log(
    `[boundaries] OK: baseline valid, ${scannedFiles} TS boundary files verified (0 violations).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
