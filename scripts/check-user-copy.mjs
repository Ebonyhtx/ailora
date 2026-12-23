#!/usr/bin/env node
/**
 * User-facing copy guard (ADR-0082 §4.10).
 *
 * Scans typed copy dictionaries and JSX literals for forbidden engineering
 * vocabulary and raw internal identifiers that belong only in the folded
 * provenance layer (ReceiptDrawer details, logs, diagnostics).
 *
 * Technical terms users must type (API Key, HTTPS, sha256, origin) and the
 * folded L3 provenance view are intentionally out of scope; `containsInternalFailureLeak`
 * remains the server-side last-resort fail-closed guard.
 *
 * Usage:
 *   node scripts/check-user-copy.mjs [--self-test]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = join(ROOT, 'apps', 'web', 'src');

const COPY_DIR = join(WEB_SRC, 'lib', 'copy');
const COPY_EXTRA = new Set([join(WEB_SRC, 'lib', 'i18n.ts')]);

const BANNED_BACKEND_TERMS = [
  'fast path',
  'prompt cache',
  'durable run',
  'outbox',
  'sqlite',
  'fts5',
  'sidecar',
  'sandbox-broker',
  'sandbox broker',
  'boardbridge',
  'embeddings',
  'embedding',
  'model_usage',
  'event_log',
  'llm_providers',
];

const BANNED_IDENTIFIER_RE = /\b(?:run|msg|req|brd|clm|approval)_[a-zA-Z0-9]{4,}\b/;
const BANNED_STATUS_RE =
  /\b(?:verified_pass|surface_only_unverified|env_unavailable|needs_attention|awaiting_user|queued_outbox)\b/;

const USER_FACING_ATTRIBUTES = new Set([
  'title',
  'aria-label',
  'aria-description',
  'placeholder',
  'alt',
  'label',
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const rel = relative(WEB_SRC, full).split(sep).join('/');
      if (
        rel === '__tests__' ||
        rel.includes('/__tests__') ||
        rel === 'components/icons/lucide-animated'
      ) {
        continue;
      }
      walk(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function isCopyFile(file) {
  return file.startsWith(COPY_DIR + sep) || COPY_EXTRA.has(file);
}

function propertyNameOf(node) {
  const parent = node.parent;
  if (!parent) return null;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return parent.name.getText();
  }
  return null;
}

function isTypePosition(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isImportDeclaration(cur) ||
      ts.isExportDeclaration(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur)
    ) {
      return true;
    }
    if (ts.isSourceFile(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function jsxAttributeName(node) {
  const parent = node.parent;
  if (parent && ts.isJsxAttribute(parent)) {
    return parent.name.getText();
  }
  return null;
}

function checkText(text, file, findings, sourceFile, node) {
  const lower = text.toLowerCase();
  for (const term of BANNED_BACKEND_TERMS) {
    if (lower.includes(term)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push(
        `${relative(ROOT, file)}:${line + 1} contains engineering term "${term}": ${text.trim().slice(0, 80)}`,
      );
    }
  }
  if (BANNED_IDENTIFIER_RE.test(text) || BANNED_STATUS_RE.test(text)) {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    findings.push(
      `${relative(ROOT, file)}:${line + 1} exposes a raw internal identifier/status: ${text.trim().slice(0, 80)}`,
    );
  }
}

export function analyzeFile(file) {
  const source = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings = [];
  const copyFile = isCopyFile(file);

  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (isTypePosition(node)) return;
      if (propertyNameOf(node) !== null) return;
      if (copyFile) {
        checkText(node.text, file, findings, sf, node);
        return;
      }
      if (ts.isJsxAttribute(node.parent)) {
        const attr = jsxAttributeName(node);
        if (attr && USER_FACING_ATTRIBUTES.has(attr)) {
          checkText(node.text, file, findings, sf, node);
        }
        return;
      }
      // In component modules, string literals are usually internal comparisons/keys;
      // only JSX text and user-facing attributes carry display copy.
      return;
    }
    if (ts.isJsxText(node)) {
      checkText(node.getText(sf), file, findings, sf, node);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

function selfTest() {
  const cases = [
    ['export const copy = { label: "Fast Path is running" };', true],
    ['export const copy = { label: "正在慢慢整理" };', false],
    ['export const copy = { label: "run_abc123 failed" };', true],
    ['export const copy = { label: "env_unavailable" };', true],
    ['export const copy = { label: "Checking the connection" };', false],
  ];
  for (const [source, shouldFail] of cases) {
    const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
    const findings = [];
    const visit = (node) => {
      if (ts.isStringLiteral(node) && propertyNameOf(node) === null && !isTypePosition(node)) {
        checkText(node.text, 'fixture.ts', findings, sf, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (findings.length > 0 !== shouldFail) {
      throw new Error(`self-test failed for: ${source}`);
    }
  }
  console.log('[user-copy] self-test OK');
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}

const files = walk(WEB_SRC);
const findings = [];
for (const file of files) findings.push(...analyzeFile(file));

if (findings.length > 0) {
  console.error(`[user-copy] FAILED: ${findings.length} engineering-copy issue(s)`);
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}
console.log(
  `[user-copy] OK: ${files.length} web source files scanned, zero engineering-copy leaks.`,
);
