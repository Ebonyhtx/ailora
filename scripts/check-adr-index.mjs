#!/usr/bin/env node
/**
 * Guards the ADR ledger against drift:
 * - every docs/adr/NNNN-*.md file appears in ADR-INDEX.md;
 * - every ADR link in the index points at an existing file;
 * - ADR ids are unique.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.cwd());
const adrDir = join(root, 'docs', 'adr');
const indexPath = join(adrDir, 'ADR-INDEX.md');

if (!existsSync(indexPath)) {
  console.error('[adr-index] FAILED: docs/adr/ADR-INDEX.md is missing');
  process.exit(1);
}

const files = readdirSync(adrDir).filter((name) => /^\d{4}-.+\.md$/.test(name));
const indexText = readFileSync(indexPath, 'utf8');
const ids = new Map();
const errors = [];

for (const file of files) {
  const id = file.slice(0, 4);
  if (ids.has(id)) errors.push(`duplicate ADR id ${id}: ${ids.get(id)} and ${file}`);
  ids.set(id, file);
  if (!indexText.includes(`](${file})`)) errors.push(`ADR not linked from index: ${file}`);
}

for (const match of indexText.matchAll(/\]\((\d{4}-[^)\s]+\.md)\)/g)) {
  const linked = match[1];
  if (!existsSync(join(adrDir, linked))) errors.push(`index links to missing ADR: ${linked}`);
}

if (errors.length > 0) {
  console.error(`[adr-index] FAILED: ${errors.length} issue(s)`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`[adr-index] OK: ${files.length} ADR files linked from ADR-INDEX.md`);
