#!/usr/bin/env node
/**
 * User-facing copy guard (ADR-0081 §2.5).
 *
 * Scans typed copy dictionaries and JSX user-facing text/attributes/expressions for
 * forbidden engineering vocabulary and raw internal identifiers that belong only in
 * the folded provenance layer (ReceiptDrawer details, logs, diagnostics).
 *
 * Technical terms users must type (API Key, HTTPS, sha256, origin) and the folded L3
 * provenance view are intentionally out of scope; `containsInternalFailureLeak`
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
  /\b(?:verified_pass|surface_only_unverified|env_unavailable|budget_checkpoint|verifier_unavailable|needs_attention|awaiting_user|queued_outbox)\b/;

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

function isCopyPath(file) {
  const norm = file.replace(/\\/g, '/');
  return (
    norm.includes('/lib/copy/') ||
    norm.endsWith('/lib/i18n.ts') ||
    norm.startsWith('lib/copy/') ||
    norm === 'lib/i18n.ts'
  );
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

function nearestJsxAttribute(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isJsxAttribute(cur)) return cur.name.getText();
    if (ts.isSourceFile(cur)) return null;
    cur = cur.parent;
  }
  return null;
}

function isInternalCodeLiteral(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && (parent.left === node || parent.right === node)) {
    const op = parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken ||
      op === ts.SyntaxKind.InKeyword ||
      op === ts.SyntaxKind.InstanceOfKeyword
    ) {
      return true;
    }
  }
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return true;
  if (ts.isCaseClause(parent) && parent.expression === node) return true;
  return false;
}

function insideJsxExpression(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isJsxExpression(cur)) return true;
    if (ts.isSourceFile(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function isTemplateChunk(node) {
  return (
    node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
    node.kind === ts.SyntaxKind.TemplateHead ||
    node.kind === ts.SyntaxKind.TemplateMiddle ||
    node.kind === ts.SyntaxKind.TemplateTail
  );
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

export function analyzeSource(file, source) {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings = [];
  const copyFile = isCopyPath(file);

  const visit = (node) => {
    if (ts.isStringLiteral(node) || isTemplateChunk(node)) {
      if (isTypePosition(node)) return;
      if (propertyNameOf(node) !== null) return;
      if (copyFile) {
        checkText(node.text, file, findings, sf, node);
        return;
      }
      if (ts.isJsxAttribute(node.parent)) {
        const attr = node.parent.name.getText();
        if (USER_FACING_ATTRIBUTES.has(attr)) {
          checkText(node.text, file, findings, sf, node);
        }
        return;
      }
      if (insideJsxExpression(node)) {
        const attr = nearestJsxAttribute(node);
        if (attr && !USER_FACING_ATTRIBUTES.has(attr)) return;
        if (isInternalCodeLiteral(node)) return;
        checkText(node.text, file, findings, sf, node);
      }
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

export function analyzeFile(file) {
  return analyzeSource(file, readFileSync(file, 'utf8'));
}

function selfTest() {
  const cases = [
    [
      'copy dictionary backend term',
      'apps/web/src/lib/copy/fixture.ts',
      'export const copy = { label: "Fast Path is running" };',
      true,
    ],
    [
      'copy dictionary raw identifier',
      'apps/web/src/lib/copy/fixture.ts',
      'export const copy = { label: "run_abc123 failed" };',
      true,
    ],
    [
      'copy dictionary template interpolation',
      'apps/web/src/lib/copy/fixture.ts',
      'export const copy = (name: string) => ({ label: `Prompt Cache ${name}` });',
      true,
    ],
    [
      'copy dictionary safe copy',
      'apps/web/src/lib/copy/fixture.ts',
      'export const copy = { label: "正在慢慢整理" };',
      false,
    ],
    [
      'JSX text banned term',
      'apps/web/src/components/Fixture.tsx',
      'export const C = () => <div>Fast Path</div>;',
      true,
    ],
    [
      'JSX expression raw status',
      'apps/web/src/components/Fixture.tsx',
      'export const C = ({ ok }: { ok: boolean }) => <div>{ok ? "env_unavailable" : "ok"}</div>;',
      true,
    ],
    [
      'JSX template literal in expression',
      'apps/web/src/components/Fixture.tsx',
      'export const C = ({ id }: { id: string }) => <div>{`run_abc123 ${id}`}</div>;',
      true,
    ],
    [
      'JSX user-facing attribute',
      'apps/web/src/components/Fixture.tsx',
      'export const C = () => <button title="run_abc123">x</button>;',
      true,
    ],
    [
      'JSX comparison literal is ignored',
      'apps/web/src/components/Fixture.tsx',
      'export const C = ({ kind }: { kind: string }) => <div>{kind === "run_alert" ? "x" : "y"}</div>;',
      false,
    ],
    [
      'internal comparison outside JSX is ignored',
      'apps/web/src/components/Fixture.tsx',
      'export const C = ({ kind }: { kind: string }) => (kind === "run_alert" ? 1 : 0);',
      false,
    ],
    [
      'className expression is ignored',
      'apps/web/src/components/Fixture.tsx',
      'export const C = ({ x }: { x: boolean }) => <div className={x ? "run_alert" : "x"} />;',
      false,
    ],
  ];
  for (const [name, file, source, shouldFail] of cases) {
    const findings = analyzeSource(file, source);
    if (findings.length > 0 !== shouldFail) {
      throw new Error(`self-test failed (${name}): ${findings.join('; ') || 'no findings'}`);
    }
  }
  console.log(`[user-copy] self-test OK (${cases.length} cases)`);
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
