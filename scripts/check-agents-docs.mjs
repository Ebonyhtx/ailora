#!/usr/bin/env node
/**
 * Guards the compact root AGENTS.md index (ADR-0069 / C2):
 * - AGENTS.md stays below the hard 24 KB size cap;
 * - all required docs/core topic files exist and are linked from AGENTS.md.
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
    if (readFileSync(full, 'utf8').trim().length === 0) {
      errors.push(`empty core doc: ${rel}`);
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

    const emptyDocDir = fixture('empty-doc');
    writeFileSync(join(emptyDocDir, 'docs', 'core', '01-agent-boundaries.md'), '   \n', 'utf8');
    const emptyDoc = checkAgentsDocs(emptyDocDir);
    if (emptyDoc.ok || !emptyDoc.errors.some((e) => e.includes('empty core doc'))) {
      throw new Error('empty core doc fixture should fail');
    }
    cases.push('empty core doc fails');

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
      `[agents-docs] OK: AGENTS.md ${agentsBytes} bytes (< ${MAX_AGENTS_BYTES}), ${result.files.length} core docs verified`,
    );
  }
}
