#!/usr/bin/env node
/**
 * Guards the compact root AGENTS.md index (ADR-0069 / C2):
 * - AGENTS.md stays below the hard 24 KB size cap (target < 20 KB);
 * - all required docs/core topic files exist and are linked from AGENTS.md;
 * - critical hard-constraint anchors remain present across AGENTS.md + docs/core/*.md.
 * Run with --self-test to exercise both passing and failing fixtures.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_AGENTS_BYTES = 24 * 1024;
export const CORE_DOC_FILES = [
  '01-agent-boundaries.md',
  '02-server-elements.md',
  '03-security-privacy.md',
  '04-tech-stack.md',
  '05-ui-ux.md',
  '06-verification-gates.md',
];
export const REQUIRED_ANCHORS = [
  "AgentRole = 'main' | 'worker' | 'verifier'",
  'MAX_SUBAGENT_DEPTH = 1',
  '15 conversation tools',
  '31 workspace/sandbox/browser/MCP/checkpoint tools',
  '11 clean-room evaluator tools',
  'none | surface_only | independent_eval',
  '2026-12-20.v1',
  'R-NONE-01',
  'R-SURFACE-01',
  'R-EVAL-01',
  'R-EVAL-EXT-01',
  'R-EVAL-FC-01',
  'CARRIER_CHECK_CATALOG_VERSION',
  'carrier.file_readable',
  'carrier.bundle_manifest_valid',
  'light/standard/deep',
  'EVAL_FUSE_REPEAT_WINDOW = 20',
  'EVAL_FUSE_REPEAT_LIMIT = 3',
  'EVAL_FUSE_COMPACTION_LIMIT = 2',
  'SUM(model_usage.cost_usd) <= run.max_cost_usd',
  'additional_budget_usd',
  'evaluator_evidence_v1',
  'submit_verdict',
  'WORKER_FAILURE_RETRY_MAX = 1',
  'MAIN_ACCEPTANCE_TIMEOUT_MS = 60_000',
  'MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS = 600',
  'WORKER_HEARTBEAT_INTERVAL_MS = 30_000',
  'WORKER_STALL_TIMEOUT_MS = 120_000',
  'approval/',
  'vault.enc',
  'cred://',
  'audit_logs',
  'untrusted-content.ts',
  'sandbox-broker',
  '--network=none',
  'server-config',
  'server-db',
  'server-llm',
  'server-vault',
  'server-approval',
  'server-capabilities',
  'server-worker',
  'server-watch',
  'server-orchestrator',
  'server-steward',
  'server-interaction',
  'pnpm build && pnpm typecheck && pnpm lint && pnpm test',
  'pnpm verify',
  'node scripts/check-public-repo.mjs',
  'node scripts/check-boundaries.mjs',
  'node scripts/check-foundation.mjs',
  'node scripts/check-agents-docs.mjs --self-test',
  'pnpm e2e:phase2',
  'pnpm e2e:agent',
  'pnpm eval',
];

export function checkAgentsDocs(root) {
  const errors = [];
  const agentsPath = join(root, 'AGENTS.md');
  if (!existsSync(agentsPath)) {
    return { ok: false, bytes: 0, errors: ['AGENTS.md is missing'], files: [] };
  }
  const agents = readFileSync(agentsPath, 'utf8');
  const bytes = Buffer.byteLength(agents, 'utf8');
  if (bytes >= MAX_AGENTS_BYTES) {
    errors.push(`AGENTS.md is ${bytes} bytes; must stay below ${MAX_AGENTS_BYTES} bytes (24 KiB)`);
  }
  const files = [agents];
  for (const file of CORE_DOC_FILES) {
    const rel = `docs/core/${file}`;
    const full = join(root, rel);
    if (!existsSync(full)) {
      errors.push(`missing core doc: ${rel}`);
      continue;
    }
    if (!agents.includes(`docs/core/${file}`)) {
      errors.push(`AGENTS.md does not link ${rel}`);
    }
    files.push(readFileSync(full, 'utf8'));
  }
  const combined = files.join('\n');
  for (const anchor of REQUIRED_ANCHORS) {
    if (!combined.includes(anchor)) {
      errors.push(`missing hard-constraint anchor: ${anchor}`);
    }
  }
  return { ok: errors.length === 0, bytes, errors, files: CORE_DOC_FILES };
}

function runSelfTest() {
  const root = resolve(process.cwd());
  const temp = mkdtempSync(join(tmpdir(), 'ailora-agents-docs-'));
  const cases = [];
  try {
    const seed = (dir) => {
      mkdirSync(join(dir, 'docs', 'core'), { recursive: true });
      copyFileSync(join(root, 'AGENTS.md'), join(dir, 'AGENTS.md'));
      for (const file of CORE_DOC_FILES) {
        copyFileSync(join(root, 'docs', 'core', file), join(dir, 'docs', 'core', file));
      }
    };
    const fixture = (name) => {
      const dir = join(temp, name);
      seed(dir);
      return dir;
    };

    const validDir = fixture('valid');
    const valid = checkAgentsDocs(validDir);
    if (!valid.ok) throw new Error(`valid fixture rejected: ${valid.errors.join('; ')}`);
    cases.push('valid fixture passes');

    const oversizedDir = fixture('oversized');
    writeFileSync(
      join(oversizedDir, 'AGENTS.md'),
      `${readFileSync(join(oversizedDir, 'AGENTS.md'), 'utf8')}\n${'x'.repeat(MAX_AGENTS_BYTES)}\n`,
      'utf8',
    );
    const oversized = checkAgentsDocs(oversizedDir);
    if (oversized.ok || !oversized.errors.some((e) => e.includes('AGENTS.md is'))) {
      throw new Error('oversized fixture should fail the 24 KiB cap');
    }
    cases.push('oversized AGENTS.md fails');

    const missingAnchorDir = fixture('missing-anchor');
    for (const file of ['AGENTS.md', ...CORE_DOC_FILES.map((f) => `docs/core/${f}`)]) {
      const full = join(missingAnchorDir, file);
      const text = readFileSync(full, 'utf8')
        .split('MAX_SUBAGENT_DEPTH = 1')
        .join('MAX_SUBAGENT_DEPTH');
      writeFileSync(full, text, 'utf8');
    }
    const missingAnchor = checkAgentsDocs(missingAnchorDir);
    if (
      missingAnchor.ok ||
      !missingAnchor.errors.some((e) => e.includes('MAX_SUBAGENT_DEPTH = 1'))
    ) {
      throw new Error('missing anchor fixture should fail');
    }
    cases.push('missing hard-constraint anchor fails');

    const missingDocDir = fixture('missing-doc');
    rmSync(join(missingDocDir, 'docs', 'core', '03-security-privacy.md'));
    const missingDoc = checkAgentsDocs(missingDocDir);
    if (missingDoc.ok || !missingDoc.errors.some((e) => e.includes('missing core doc'))) {
      throw new Error('missing core doc fixture should fail');
    }
    cases.push('missing core doc fails');

    const unlinkedDir = fixture('unlinked');
    writeFileSync(
      join(unlinkedDir, 'AGENTS.md'),
      readFileSync(join(unlinkedDir, 'AGENTS.md'), 'utf8')
        .split('docs/core/05-ui-ux.md')
        .join('docs/core/ui'),
      'utf8',
    );
    const unlinked = checkAgentsDocs(unlinkedDir);
    if (
      unlinked.ok ||
      !unlinked.errors.some((e) => e.includes('does not link docs/core/05-ui-ux.md'))
    ) {
      throw new Error('unlinked core doc fixture should fail');
    }
    cases.push('unlinked core doc fails');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log(`[agents-docs] self-test OK (${cases.length} cases)`);
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
  } else {
    const result = checkAgentsDocs(process.cwd());
    if (!result.ok) {
      console.error(`[agents-docs] FAILED: ${result.errors.length} issue(s)`);
      for (const error of result.errors) console.error(`- ${error}`);
      process.exit(1);
    }
    const agentsBytes = statSync(join(process.cwd(), 'AGENTS.md')).size;
    console.log(
      `[agents-docs] OK: AGENTS.md ${agentsBytes} bytes (< ${MAX_AGENTS_BYTES}), ${result.files.length} core docs, ${REQUIRED_ANCHORS.length} anchors`,
    );
  }
}
