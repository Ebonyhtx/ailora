#!/usr/bin/env node
/**
 * ADR-0075 static guard: production code must not carry call-site reasoning overrides.
 * The user's Settings tier choice is resolved once through ModelBinding; provider adapters
 * own wire dialect/replay. Tests may assert the absence of the legacy field by name.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SCAN_ROOTS = ['apps/server/src', 'apps/web/src', 'packages'];
const FORBIDDEN = ['disableReasoning'];
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', '.turbo', '__tests__']);
const SOURCE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) {
      if (/\.test\.(?:ts|tsx|js|jsx)$/.test(entry.name)) continue;
      out.push(join(dir, entry.name));
    }
  }
}

const files = [];
for (const root of SCAN_ROOTS) walk(join(ROOT, root), files);

const violations = [];
for (const file of files) {
  let source;
  try {
    if (statSync(file).size > 2_000_000) continue;
    source = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const needle of FORBIDDEN) {
      if (lines[i].includes(needle)) {
        violations.push(
          `${relative(ROOT, file)}:${i + 1}: forbidden call-site reasoning override "${needle}"`,
        );
      }
    }
  }
}

if (violations.length > 0) {
  console.error('Model reasoning guard failed (ADR-0075):');
  for (const violation of violations) console.error(`  - ${violation}`);
  console.error(
    'Resolve the user-authoritative tier through ModelBinding instead of overriding at call sites.',
  );
  process.exit(1);
}
console.log(
  `OK: model reasoning guard (${files.length} production files scanned, no call-site overrides)`,
);
