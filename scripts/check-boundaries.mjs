#!/usr/bin/env node
/**
 * Architecture boundary & zero-JSX verifier.
 * Uses the single boundary matrix shared with `eslint.config.mjs`
 * (`scripts/boundary-matrix.mjs`) so the fast gate and ESLint enforce identical rules.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BOUNDARY_IGNORE_PATTERNS,
  ELEMENT_BOUNDARIES,
  PACKAGE_IMPORT_ELEMENTS,
  PURE_PACKAGE_ELEMENTS,
  PURE_PACKAGE_FORBIDDEN_IMPORTS,
  elementDefinitionForPath,
  elementForPath,
} from './boundary-matrix.mjs';

const ROOT = process.cwd();
const ALLOWED_BY_ELEMENT = new Map(
  ELEMENT_BOUNDARIES.map((element) => [element.type, new Set(element.allow)]),
);

function isIgnoredPath(relPath) {
  return BOUNDARY_IGNORE_PATTERNS.some((pattern) => {
    if (pattern === '**/*.test.ts') return relPath.endsWith('.test.ts');
    if (pattern === '**/*.spec.ts') return relPath.endsWith('.spec.ts');
    if (pattern === '**/*.test.tsx') return relPath.endsWith('.test.tsx');
    if (pattern === '**/*.spec.tsx') return relPath.endsWith('.spec.tsx');
    return false;
  });
}

/**
 * Lightweight import extractor that skips comments and string contents so commented
 * examples or template prose never trigger false positives. Covers static imports,
 * re-exports (`from`), side-effect imports, dynamic `import()` and `require()`.
 * @returns {Array<{ specifier: string; line: number }>}
 */
export function extractImportSpecifiers(text) {
  /** @type {Array<{ type: 'ident' | 'string' | 'punct'; value: string | null; line: number }>} */
  const tokens = [];
  let i = 0;
  let line = 1;
  const advance = (count) => {
    for (let k = 0; k < count && i < text.length; k += 1, i += 1) {
      if (text[i] === '\n') line += 1;
    }
  };
  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);

  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      advance(2);
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') line += 1;
        i += 1;
      }
      advance(2);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const startLine = line;
      let value = '';
      let interpolated = false;
      advance(1);
      while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
          if (i + 1 < text.length) {
            value += text[i + 1];
            if (text[i + 1] === '\n') line += 1;
          }
          advance(2);
          continue;
        }
        if (quote === '`' && c === '$' && text[i + 1] === '{') {
          interpolated = true;
        }
        if (c === quote) {
          advance(1);
          break;
        }
        if (c === '\n') line += 1;
        value += c;
        advance(1);
      }
      tokens.push({
        type: 'string',
        value: quote === '`' && interpolated ? null : value,
        line: startLine,
      });
      continue;
    }
    if (isIdentStart(ch)) {
      const startLine = line;
      let value = '';
      while (i < text.length && isIdentPart(text[i])) {
        value += text[i];
        i += 1;
      }
      tokens.push({ type: 'ident', value, line: startLine });
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'punct', value: ch, line });
      i += 1;
      continue;
    }
    if (ch === '\n') line += 1;
    i += 1;
  }

  const specs = [];
  const tokenAt = (index) => tokens[index];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokenAt(idx);
    if (!token || token.type !== 'ident') continue;
    if (token.value === 'from' || token.value === 'import') {
      const next = tokenAt(idx + 1);
      if (next?.type === 'string' && next.value) {
        specs.push({ specifier: next.value, line: next.line });
        continue;
      }
      if (token.value === 'import') {
        const open = tokenAt(idx + 1);
        const arg = tokenAt(idx + 2);
        if (open?.type === 'punct' && open.value === '(' && arg?.type === 'string' && arg.value) {
          specs.push({ specifier: arg.value, line: arg.line });
        }
      }
    } else if (token.value === 'require') {
      const open = tokenAt(idx + 1);
      const arg = tokenAt(idx + 2);
      if (open?.type === 'punct' && open.value === '(' && arg?.type === 'string' && arg.value) {
        specs.push({ specifier: arg.value, line: arg.line });
      }
    }
  }
  return specs;
}

function targetElementForSpecifier(fromRelPath, specifier) {
  if (specifier.startsWith('.')) {
    const resolved = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
    if (resolved.startsWith('..')) return undefined;
    return elementForPath(resolved);
  }
  for (const [pkg, element] of Object.entries(PACKAGE_IMPORT_ELEMENTS)) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) return element;
  }
  return undefined;
}

function isForbiddenPureImport(specifier) {
  return PURE_PACKAGE_FORBIDDEN_IMPORTS.some(
    (banned) => specifier === banned || specifier.startsWith(`${banned}/`),
  );
}

/**
 * Analyze one repo-relative source file's content and return violations.
 * Shared by the CLI and `--self-test`.
 */
export function scanSource(relPath, text) {
  /** @type {Array<{ file: string; line: number; message: string }>} */
  const violations = [];
  const normalized = relPath.replace(/\\/g, '/');
  const source = elementDefinitionForPath(normalized);
  if (!source) return violations;
  const isPure = PURE_PACKAGE_ELEMENTS.includes(source.type);
  if (isPure && normalized.endsWith('.tsx')) {
    violations.push({
      file: normalized,
      line: 1,
      message: `must not contain JSX (.tsx forbidden in ${source.type})`,
    });
  }
  if (isIgnoredPath(normalized)) return violations;
  const allowed = ALLOWED_BY_ELEMENT.get(source.type) ?? new Set([source.type]);
  for (const { specifier, line } of extractImportSpecifiers(text)) {
    if (isPure && isForbiddenPureImport(specifier)) {
      violations.push({
        file: normalized,
        line,
        message: `imports disallowed external/UI package "${specifier}" in ${source.type}`,
      });
      continue;
    }
    const target = targetElementForSpecifier(normalized, specifier);
    if (!target || target === source.type) continue;
    if (!allowed.has(target)) {
      violations.push({
        file: normalized,
        line,
        message: `imports ${target} from ${source.type} (allowed: ${[...allowed].join(', ')})`,
      });
    }
  }
  return violations;
}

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

function selfTest() {
  const cases = [
    {
      name: 'pure package forbids client package via @ailora import',
      rel: 'packages/protocol/src/bad.ts',
      text: "import x from '@ailora/web';",
      expect: 1,
    },
    {
      name: 'pure package forbids expo subpath',
      rel: 'packages/design-tokens/src/bad.ts',
      text: "import { X } from 'expo/build/x';",
      expect: 1,
    },
    {
      name: 'pure package forbids react-dom/client',
      rel: 'packages/model-option-map/src/bad.tsx',
      text: "import 'react-dom/client';",
      expect: 2,
    },
    {
      name: 'comments and string literals are not imports',
      rel: 'packages/protocol/src/clean.ts',
      text: "// import x from '@ailora/web';\nexport const note = \"require('expo')\";",
      expect: 0,
    },
    {
      name: 'relative cross-element import is caught without spaces',
      rel: 'apps/server/src/interaction/bad.ts',
      text: "import{x}from'../worker/foo.js';",
      expect: 1,
    },
    {
      name: 'dynamic import and require are caught',
      rel: 'apps/server/src/watch/bad.ts',
      text: "const a = await import('../worker/foo.js');\nconst b = require('../capabilities/bar');",
      expect: 2,
    },
    {
      name: 'allowed package import passes',
      rel: 'apps/server/src/watch/clean.ts',
      text: "import { x } from '@ailora/protocol';",
      expect: 0,
    },
    {
      name: 'test files are ignored in both gates',
      rel: 'apps/server/src/watch/__tests__/x.test.ts',
      text: "import '../worker/foo.js';",
      expect: 0,
    },
    {
      name: 'web importing orchestrator is caught',
      rel: 'apps/web/src/bad.ts',
      text: "import x from '../../../apps/server/src/orchestrator/foo.js';",
      expect: 1,
    },
  ];
  for (const testCase of cases) {
    const actual = scanSource(testCase.rel, testCase.text).length;
    if (actual !== testCase.expect) {
      throw new Error(
        `boundary self-test failed (${testCase.name}): expected ${testCase.expect} violations, got ${actual}`,
      );
    }
  }
  console.log(`[boundaries] self-test OK: ${cases.length} cases passed.`);
}

function main() {
  if (process.argv.includes('--self-test')) {
    selfTest();
    return;
  }
  let violations = 0;
  let scannedFiles = 0;

  for (const element of ELEMENT_BOUNDARIES) {
    const dir = element.pattern.replace(/\/\*\*$/, '');
    for (const file of walkTs(join(ROOT, dir))) {
      const rel = relative(ROOT, file).replace(/\\/g, '/');
      const source = readFileSync(file, 'utf8');
      const found = scanSource(rel, source);
      for (const violation of found) {
        console.error(
          `[boundaries] VIOLATION: ${violation.file}:${violation.line} ${violation.message}`,
        );
        violations += 1;
      }
      if (!isIgnoredPath(rel)) scannedFiles += 1;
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
