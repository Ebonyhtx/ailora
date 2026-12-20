#!/usr/bin/env node
/**
 * Architecture boundary & zero-JSX verifier.
 * Uses the single boundary matrix shared with `eslint.config.mjs`
 * (`scripts/boundary-matrix.mjs`) and the installed TypeScript parser for import extraction
 * so the fast gate and ESLint enforce the same rules without regex false positives.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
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

function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${out}$`);
}

const IGNORE_REGEXES = BOUNDARY_IGNORE_PATTERNS.map(globToRegExp);

function isIgnoredPath(relPath) {
  return IGNORE_REGEXES.some((re) => re.test(relPath));
}

/**
 * Extract module specifiers using the TypeScript AST. Covers static imports, re-exports,
 * side-effect imports, import-equals, dynamic `import()` and `require()`, while ignoring
 * comments, regex literals, template text and non-import `from` identifiers.
 * @returns {Array<{ specifier: string; line: number }>}
 */
export function extractImportSpecifiers(text, fileName = 'file.ts') {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind);
  /** @type {Array<{ specifier: string; line: number }>} */
  const specs = [];
  const push = (node) => {
    if (!node || !ts.isStringLiteralLike(node)) return;
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    specs.push({ specifier: node.text, line: pos.line + 1 });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) push(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      push(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteralLike(arg.literal)) {
        push(arg.literal);
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
        push(node.arguments[0]);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length > 0
      ) {
        push(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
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
  const ignoredByBoundaries = isIgnoredPath(normalized);
  if (isPure && normalized.endsWith('.tsx')) {
    violations.push({
      file: normalized,
      line: 1,
      message: `must not contain JSX (.tsx forbidden in ${source.type})`,
    });
  }
  const allowed = ALLOWED_BY_ELEMENT.get(source.type) ?? new Set([source.type]);
  for (const { specifier, line } of extractImportSpecifiers(text, normalized)) {
    if (isPure && isForbiddenPureImport(specifier)) {
      violations.push({
        file: normalized,
        line,
        message: `imports disallowed external/UI package "${specifier}" in ${source.type}`,
      });
      continue;
    }
    if (ignoredByBoundaries) continue;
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
      name: 'pure package forbids react-dom/client and jsx',
      rel: 'packages/model-option-map/src/bad.tsx',
      text: "import 'react-dom/client';",
      expect: 2,
    },
    {
      name: 'pure package test files still enforce forbidden imports like eslint',
      rel: 'packages/protocol/src/x.test.ts',
      text: "import 'expo';",
      expect: 1,
    },
    {
      name: 'comments, strings, regexes and non-import from identifiers are ignored',
      rel: 'packages/protocol/src/clean.ts',
      text: [
        "// import x from '@ailora/web';",
        'export const note = "require(\'expo\')";',
        "const re = /from 'x'/;",
        "const o = { from: '../worker/foo.js' };",
        "const from = '@ailora/web';",
        "const fn = typeof o.from === 'function';",
      ].join('\n'),
      expect: 0,
    },
    {
      name: 'regex literal containing quote does not hide a real dynamic import',
      rel: 'apps/server/src/interaction/bad.ts',
      text: "const re = /'/;\nconst x = await import('../worker/foo.js');",
      expect: 1,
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
      name: 'test files ignore cross-element boundary rules like boundaries/ignore',
      rel: 'apps/server/src/watch/__tests__/x.test.ts',
      text: "import '../../worker/foo.js';",
      expect: 0,
    },
    {
      name: 'web importing orchestrator is caught',
      rel: 'apps/web/src/bad.ts',
      text: "import x from '../../../apps/server/src/orchestrator/foo.js';",
      expect: 1,
    },
    {
      name: 'TypeScript import() type node cross-element is caught',
      rel: 'apps/server/src/interaction/x.ts',
      text: "export type X = import('../worker/index.js').WorkerRegistry;",
      expect: 1,
    },
    {
      name: 'TypeScript import() type node in pure package forbids client package',
      rel: 'packages/protocol/src/x.ts',
      text: "export type X = import('@ailora/web').Foo;",
      expect: 1,
    },
    {
      name: 'object property named from does not trigger a false boundary violation',
      rel: 'apps/server/src/interaction/x.ts',
      text: "const o = { from: '../worker/foo.js' };",
      expect: 0,
    },
    {
      name: 'ailora-runner may import @ailora/protocol contracts',
      rel: 'services/ailora-runner/src/connection.ts',
      text: "import { RunnerProtocolMessageSchema } from '@ailora/protocol';",
      expect: 0,
    },
    {
      name: 'ailora-runner must not import server implementation',
      rel: 'services/ailora-runner/src/connection.ts',
      text: "import { RunnerRegistry } from '../../../apps/server/src/orchestrator/runner-registry.js';",
      expect: 1,
    },
    {
      name: 'server-worker must not import server-vault directly',
      rel: 'apps/server/src/worker/a2a-runtime.ts',
      text: "import { validateOutboundUrl } from '../vault/ssrf.js';",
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
