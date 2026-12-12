#!/usr/bin/env node
/**
 * Public-repository commit-history hygiene gate.
 * Scans full commit messages, added/renamed file paths, and added diff lines.
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  SKIP_FILES,
  checkLineRuleViolation,
  getPathHygieneViolation,
} from './check-public-repo.mjs';
import { validateCommitMessage } from './check-commit-message.mjs';

const args = process.argv.slice(2);
const all = args.includes('--all');
const range = all ? '--all' : (args.find((arg) => !arg.startsWith('--')) ?? 'HEAD~1..HEAD');
const revArgs = all ? ['--all'] : [range];

const violations = [];

try {
  const msgLog = execFileSync('git', ['log', '--format=%H%x00%B%x1e', ...revArgs], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  for (const record of msgLog
    .split('\x1e')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const sep = record.indexOf('\0');
    if (sep < 0) continue;
    const hash = record.slice(0, sep);
    const body = record.slice(sep + 1);
    const header = (body.split(/\r?\n/u)[0] ?? '').slice(0, 120);
    for (const err of validateCommitMessage(body)) {
      violations.push({
        commit: `${hash} ${header}`,
        file: '(commit-message)',
        rule: 'commit message policy',
        text: err,
      });
    }
  }
} catch (error) {
  if (range === 'HEAD~1..HEAD') {
    console.log('[public-history] No parent commit for HEAD~1..HEAD; skipping.');
    process.exit(0);
  }
  console.error(`[public-history] git log failed: ${error.message}`);
  process.exit(1);
}

let diffLog;
try {
  diffLog = execFileSync(
    'git',
    ['log', '--format=@@@COMMIT@@@%H %s', '-p', '--unified=0', ...revArgs],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );
} catch (error) {
  console.error(`[public-history] git log -p failed: ${error.message}`);
  process.exit(1);
}

let commit = '';
let file = '';

for (const raw of diffLog.split('\n')) {
  if (raw.startsWith('@@@COMMIT@@@')) {
    commit = raw.slice('@@@COMMIT@@@'.length);
    file = '';
    continue;
  }
  if (raw.startsWith('diff --git ')) {
    const match = raw.match(/^diff --git a\/.+ b\/(.+)$/);
    if (match) {
      const candidatePath = match[1];
      const pathRule = getPathHygieneViolation(candidatePath);
      if (pathRule) {
        violations.push({
          commit,
          file: candidatePath,
          rule: pathRule,
          text: candidatePath,
        });
      }
      file = candidatePath;
    }
    continue;
  }
  if (raw.startsWith('+++ b/')) {
    file = raw.slice(6);
    const pathRule = getPathHygieneViolation(file);
    if (pathRule) {
      violations.push({
        commit,
        file,
        rule: pathRule,
        text: file,
      });
    }
    continue;
  }
  if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
  if (SKIP_FILES.has(file)) continue;
  const text = raw.slice(1);
  const matchedRule = checkLineRuleViolation(file, text);
  if (matchedRule) {
    violations.push({
      commit,
      file: file || '(commit diff)',
      rule: matchedRule,
      text: text.trim().slice(0, 200),
    });
  }
}

const unique = [];
const seen = new Set();
for (const v of violations) {
  const key = `${v.commit}:${v.file}:${v.rule}:${v.text}`;
  if (!seen.has(key)) {
    seen.add(key);
    unique.push(v);
  }
}

if (unique.length === 0) {
  console.log(`[public-history] OK: ${all ? 'all history' : range}`);
} else {
  console.error(`[public-history] FAILED: ${unique.length} violation(s) in ${range}.\n`);
  for (const v of unique.slice(0, 80)) {
    console.error(`- ${v.commit} ${v.file} [${v.rule}]`);
    if (v.text) console.error(`    ${v.text}`);
  }
  process.exitCode = 1;
}

export const _historyChecked = pathToFileURL(process.argv[1] ?? '').href;
