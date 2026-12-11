#!/usr/bin/env node
/**
 * Public-repository commit-history hygiene gate.
 * Scans added lines in new commits so credentials or private paths never enter git history.
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { isAllowed, RULES, SKIP_FILES } from './check-public-repo.mjs';

const args = process.argv.slice(2);
const all = args.includes('--all');
const range = all ? '--all' : (args.find((arg) => !arg.startsWith('--')) ?? 'HEAD~1..HEAD');

let log;
try {
  log = execFileSync(
    'git',
    ['log', '--format=@@@%H %s', '-p', '--unified=0', ...(all ? ['--all'] : [range])],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );
} catch (error) {
  if (range === 'HEAD~1..HEAD') {
    console.log('[public-history] No parent commit for HEAD~1..HEAD; skipping.');
    process.exit(0);
  }
  console.error(`[public-history] git log failed: ${error.message}`);
  process.exit(1);
}

const violations = [];
let commit = '';
let file = '';

for (const raw of log.split('\n')) {
  if (raw.startsWith('@@@')) {
    commit = raw.slice(3);
    file = '';
    continue;
  }
  if (raw.startsWith('+++ b/')) {
    file = raw.slice(6);
    continue;
  }
  if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
  if (SKIP_FILES.has(file)) continue;
  const text = raw.slice(1);
  if (isAllowed(text)) continue;
  for (const rule of RULES) {
    if (rule.re.test(text)) {
      violations.push({
        commit,
        file: file || '(commit diff)',
        rule: rule.name,
        text: text.trim().slice(0, 200),
      });
      break;
    }
  }
}

if (violations.length === 0) {
  console.log(`[public-history] OK: ${all ? 'all history' : range}`);
} else {
  console.error(`[public-history] FAILED: ${violations.length} violation(s) in ${range}.\n`);
  for (const v of violations.slice(0, 80)) {
    console.error(`- ${v.commit} ${v.file} [${v.rule}]`);
    if (v.text) console.error(`    ${v.text}`);
  }
  process.exitCode = 1;
}

export const _historyChecked = pathToFileURL(process.argv[1] ?? '').href;
