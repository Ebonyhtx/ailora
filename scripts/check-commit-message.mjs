#!/usr/bin/env node
/**
 * Public-repository commit-message gate:
 * enforces Conventional Commits framing, summary length, and zero internal markers or leaks.
 *
 * Usage:
 *   node scripts/check-commit-message.mjs <commit-msg-file>
 *   node scripts/check-commit-message.mjs --range <git-range>
 *   node scripts/check-commit-message.mjs --all
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { RULES, isAllowed } from './check-public-repo.mjs';

const TYPES = [
  'feat',
  'fix',
  'docs',
  'refactor',
  'test',
  'chore',
  'build',
  'ci',
  'perf',
  'style',
  'revert',
  'security',
];

const CONVENTIONAL = new RegExp(`^(${TYPES.join('|')})(\\([^()\\s]+\\))?!?: (.+)$`, 'u');
const BYPASS_PREFIXES = ['Merge ', 'Revert "', 'revert:', 'fixup!', 'squash!'];
const INTERNAL_MARKERS = [
  [/第\s*\d+\s*步/u, 'step marker'],
  [/收口/u, 'internal wrap-up note'],
  [/去品牌/u, 'internal de-branding note'],
  [/未发布/u, 'unreleased marker'],
  [/台账/u, 'internal ledger marker'],
  [/\bWIP\b/iu, 'WIP'],
  [/临时/u, 'temporary note'],
  [/占位/u, 'placeholder note'],
];
const MAX_SUMMARY_LENGTH = 72;

export function validateCommitMessage(rawMessage) {
  const errors = [];
  const lines = rawMessage.split(/\r?\n/u).filter((line) => !line.startsWith('#'));

  const firstLine = (lines[0] ?? '').replace(/\s+$/u, '');
  if (!firstLine) {
    errors.push('commit header cannot be empty');
    return errors;
  }

  if (!BYPASS_PREFIXES.some((prefix) => firstLine.startsWith(prefix))) {
    const match = CONVENTIONAL.exec(firstLine);
    if (!match) {
      errors.push('header must follow `<type>(<scope>)!: <summary>` with an allowed type');
    } else {
      const summary = match[3].trim();
      if (!summary) {
        errors.push('commit summary cannot be empty');
      } else {
        const len = [...summary].length;
        if (len > MAX_SUMMARY_LENGTH) {
          errors.push(`summary length ${len} exceeds ${MAX_SUMMARY_LENGTH} chars`);
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isAllowed(line)) continue;
    for (const [pattern, label] of INTERNAL_MARKERS) {
      if (pattern.test(line)) {
        errors.push(
          `line ${i + 1} contains internal process marker (${label}): ${line.trim().slice(0, 120)}`,
        );
        break;
      }
    }
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        errors.push(`line ${i + 1} matched [${rule.name}]: ${line.trim().slice(0, 120)}`);
        break;
      }
    }
  }

  return errors;
}

function main() {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const rangeIdx = args.indexOf('--range');
  const rangeArg = rangeIdx >= 0 ? args[rangeIdx + 1] : null;

  if (all || rangeArg) {
    const revArgs = all ? ['--all'] : [rangeArg];
    const raw = execFileSync('git', ['log', '--format=%H%x00%B%x1e', ...revArgs], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const records = raw
      .split('\x1e')
      .map((s) => s.trim())
      .filter(Boolean);
    const failures = [];
    for (const record of records) {
      const sep = record.indexOf('\0');
      if (sep < 0) continue;
      const hash = record.slice(0, sep);
      const body = record.slice(sep + 1);
      const errs = validateCommitMessage(body);
      if (errs.length > 0) {
        failures.push({ hash, header: body.split(/\r?\n/u)[0] ?? '', errs });
      }
    }
    if (failures.length > 0) {
      console.error(`[commit-msg] FAILED: ${failures.length} commit(s) violated message policy.\n`);
      for (const f of failures.slice(0, 40)) {
        console.error(`- ${f.hash.slice(0, 12)} ${f.header}`);
        for (const err of f.errs) console.error(`    ${err}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(`[commit-msg] OK: checked ${records.length} commit message(s).`);
    return;
  }

  const msgFile = args[0];
  if (!msgFile) {
    console.error(
      'Usage: node scripts/check-commit-message.mjs <commit-msg-file> | --range <rev> | --all',
    );
    process.exit(1);
  }
  const body = readFileSync(msgFile, 'utf8');
  const errs = validateCommitMessage(body);
  if (errs.length > 0) {
    console.error('[commit-msg] Rejected:\n');
    for (const err of errs) console.error(`  - ${err}`);
    console.error(
      '\nExpected: <type>(<scope>): <imperative summary <= 72 chars>, zero internal notes or leaks.',
    );
    process.exit(1);
  }
  console.log('[commit-msg] OK');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
