#!/usr/bin/env node
/**
 * ADR-0043 compatibility cutover CLI (one-time backfill/archive/verify).
 *
 * Usage:
 *   node scripts/compat-cutover.mjs --db <path> --status
 *   node scripts/compat-cutover.mjs --db <path> --backfill
 *   node scripts/compat-cutover.mjs --db <path> --verify
 *
 * Requires `pnpm build` first. The module is allowlisted as a migration tool and never acts
 * as a runtime read adapter.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const dist = (relative) => import(pathToFileURL(resolve(ROOT, 'apps/server/dist', relative)).href);

function parseArgs(argv) {
  const args = { db: null, status: false, backfill: false, verify: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') {
      args.db = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--status') args.status = true;
    else if (arg === '--backfill') args.backfill = true;
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/compat-cutover.mjs --db <path> [--status | --backfill | --verify]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.db) {
    console.error('Missing required --db <path>');
    process.exit(2);
  }
  if (!args.status && !args.backfill && !args.verify) {
    args.status = true;
  }
  const { openAiloraDatabase, runMigrations } = await dist('db/index.js');
  const { getCompatCutoverStatus, runCompatCutover, verifyCompatCutoverData } =
    await dist('interaction/index.js');

  const db = openAiloraDatabase({ dbPath: resolve(args.db) });
  try {
    if (args.status) {
      const status = getCompatCutoverStatus(db);
      console.log(JSON.stringify({ ok: true, action: 'status', status }, null, 2));
    }
    if (args.backfill) {
      runMigrations(db);
      const result = runCompatCutover(db);
      console.log(JSON.stringify({ ok: true, action: 'backfill', result }, null, 2));
    }
    if (args.verify) {
      verifyCompatCutoverData(db);
      const status = getCompatCutoverStatus(db);
      console.log(JSON.stringify({ ok: true, action: 'verify', status }, null, 2));
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
