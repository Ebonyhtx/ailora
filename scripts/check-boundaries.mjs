#!/usr/bin/env node
/**
 * Architecture boundary & zero-JSX baseline verifier.
 * Uses the single boundary matrix shared with `eslint.config.mjs`
 * (`scripts/boundary-matrix.mjs`) so the fast gate and ESLint enforce identical rules.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ELEMENT_BOUNDARIES,
  PACKAGE_IMPORT_ELEMENTS,
  PURE_PACKAGE_ELEMENTS,
  elementDefinitionForPath,
  elementForPath,
} from './boundary-matrix.mjs';

const ROOT = process.cwd();
const ALLOWED_BY_ELEMENT = new Map(
  ELEMENT_BOUNDARIES.map((element) => [element.type, new Set(element.allow)]),
);
const IMPORT_SPECIFIER_RE =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;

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

function targetElementForSpecifier(fromFile, specifier) {
  if (specifier.startsWith('.')) {
    const rel = relative(ROOT, resolve(dirname(fromFile), specifier)).replace(/\\/g, '/');
    if (rel.startsWith('..')) return undefined;
    return elementForPath(rel);
  }
  for (const [pkg, element] of Object.entries(PACKAGE_IMPORT_ELEMENTS)) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) return element;
  }
  return undefined;
}

function main() {
  let violations = 0;
  let scannedFiles = 0;

  for (const element of ELEMENT_BOUNDARIES) {
    const dir = element.pattern.replace(/\/\*\*$/, '');
    for (const file of walkTs(join(ROOT, dir))) {
      const rel = relative(ROOT, file).replace(/\\/g, '/');
      if (PURE_PACKAGE_ELEMENTS.includes(element.type) && file.endsWith('.tsx')) {
        console.error(
          `[boundaries] VIOLATION: ${rel} must not contain JSX (.tsx forbidden in ${element.type})`,
        );
        violations += 1;
      }
      // Mirror eslint's `boundaries/ignore` for test files.
      if (/\.(?:test|spec)\.tsx?$/.test(rel)) continue;

      scannedFiles += 1;
      const source = elementDefinitionForPath(rel) ?? element;
      const allowed = ALLOWED_BY_ELEMENT.get(source.type) ?? new Set([source.type]);
      const text = readFileSync(file, 'utf8');
      IMPORT_SPECIFIER_RE.lastIndex = 0;
      let match;
      while ((match = IMPORT_SPECIFIER_RE.exec(text)) !== null) {
        const specifier = match[1];
        if (!specifier) continue;
        const target = targetElementForSpecifier(file, specifier);
        if (!target || target === source.type) continue;
        if (!allowed.has(target)) {
          const line = text.slice(0, match.index).split(/\r?\n/).length;
          console.error(
            `[boundaries] VIOLATION: ${rel}:${line} imports ${target} from ${source.type} (allowed: ${[...allowed].join(', ')})`,
          );
          violations += 1;
        }
      }
    }
  }

  if (violations > 0) {
    process.exitCode = 1;
    return;
  }

  console.log(
    `[boundaries] OK: ${scannedFiles} TS boundary files verified across ${ELEMENT_BOUNDARIES.length} elements (0 violations).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
