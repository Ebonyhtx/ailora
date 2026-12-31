#!/usr/bin/env node
/**
 * Restore drill for Ailora SQLite backups (ADR-0068).
 * Verifies a local database snapshot or a Litestream-restored copy in a temporary directory:
 * PRAGMA integrity_check, PRAGMA foreign_key_check, and row counts for threads/claims/audit_logs.
 * `--db` opens the source through `node:sqlite` and takes a transaction-consistent `VACUUM INTO`
 * snapshot, so it is safe while a WAL-mode core is running. The temporary directory is always
 * removed in finally; JSON output never includes row content.
 *
 * Usage:
 *   node scripts/restore-drill.mjs --db /path/to/ailora.db
 *   node scripts/restore-drill.mjs --litestream-config deploy/litestream.yml \
 *     [--litestream-db-path /var/lib/ailora/data/ailora.db] [--litestream-bin litestream]
 *   node scripts/restore-drill.mjs --self-test
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const REQUIRED_TABLES = ['threads', 'claims', 'audit_logs'];
const DEFAULT_LITESTREAM_DB_PATH = '/var/lib/ailora/data/ailora.db';
const MAX_ERROR_CHARS = 400;

const SENSITIVE_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'LITESTREAM_ACCESS_KEY_ID',
  'LITESTREAM_SECRET_ACCESS_KEY',
  'LITESTREAM_REPLICA_URL',
];

/**
 * Removes credentials/userinfo and known secret env values from CLI error output before it is
 * clipped into JSON (ADR-0068: restore drill output never prints passphrases or replica creds).
 * @param {unknown} text
 */
export function redactClientErrorText(text) {
  let out = String(text ?? '');
  for (const key of SENSITIVE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length >= 4) {
      out = out.split(value).join('[redacted]');
    }
  }
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
  out = out.replace(
    /([?&](?:sig|signature|token|access_token|secret|password|x-amz-signature|x-amz-credential)=)[^&\s]+/gi,
    '$1[redacted]',
  );
  return out;
}

function clipError(text) {
  const clean = redactClientErrorText(text).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_ERROR_CHARS ? `${clean.slice(0, MAX_ERROR_CHARS)}...` : clean;
}

/**
 * Validates one SQLite file and returns only aggregate metadata (no row content).
 * Supports both ADR-0123 (0010+) databases and older pre-0010 backups containing historical
 * `runs(agent_role='verifier')` rows and lacking `thread_inbox`/`agent_messages` tables.
 * @param {string} dbPath
 * @returns {{
 *   integrity: 'ok',
 *   foreign_keys: 'ok',
 *   counts: Record<string, number>,
 *   schema_compat: {
 *     has_thread_inbox: boolean,
 *     has_agent_messages: boolean,
 *     historical_verifier_runs: number,
 *   }
 * }}
 */
export function verifySqliteFile(dbPath) {
  if (!existsSync(dbPath)) {
    throw new Error('database file does not exist');
  }
  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    throw new Error(`could not open SQLite database: ${clipError(err?.message ?? err)}`);
  }
  try {
    let integrityRows;
    try {
      integrityRows = db.prepare('PRAGMA integrity_check').all();
    } catch (err) {
      throw new Error(`PRAGMA integrity_check failed: ${clipError(err?.message ?? err)}`);
    }
    const integrity = integrityRows.map((row) => String(Object.values(row)[0] ?? '').trim());
    if (integrity.length === 0 || integrity.some((value) => value.toLowerCase() !== 'ok')) {
      throw new Error(`integrity_check failed: ${clipError(integrity.slice(0, 5).join('; '))}`);
    }

    let foreignKeyViolations;
    try {
      foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
    } catch (err) {
      throw new Error(`PRAGMA foreign_key_check failed: ${clipError(err?.message ?? err)}`);
    }
    if (foreignKeyViolations.length > 0) {
      throw new Error(`foreign_key_check found ${foreignKeyViolations.length} violation(s)`);
    }

    /** @type {Record<string, number>} */
    const counts = {};
    for (const table of REQUIRED_TABLES) {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get();
        counts[table] = Number(row?.cnt ?? 0);
      } catch (err) {
        throw new Error(
          `required table "${table}" is missing or unreadable: ${clipError(err?.message ?? err)}`,
        );
      }
    }

    const tableExists = (name) =>
      Boolean(
        db
          .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
          .get(name),
      );
    const hasThreadInbox = tableExists('thread_inbox');
    const hasAgentMessages = tableExists('agent_messages');
    let historicalVerifierRuns = 0;
    if (tableExists('runs')) {
      try {
        const cols = db.prepare('PRAGMA table_info(runs)').all();
        if (cols.some((col) => col.name === 'agent_role')) {
          const row = db
            .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'")
            .get();
          historicalVerifierRuns = Number(row?.cnt ?? 0);
        }
      } catch {
        historicalVerifierRuns = 0;
      }
    }
    return {
      integrity: 'ok',
      foreign_keys: 'ok',
      counts,
      schema_compat: {
        has_thread_inbox: hasThreadInbox,
        has_agent_messages: hasAgentMessages,
        historical_verifier_runs: historicalVerifierRuns,
      },
    };
  } finally {
    try {
      db.close();
    } catch {
      // Closing a read-only probe is best-effort.
    }
  }
}

function snapshotSqliteDb(dbPath, targetDbPath) {
  if (!existsSync(dbPath)) throw new Error('source database file does not exist');
  let source;
  try {
    source = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    throw new Error(`could not open source SQLite database: ${clipError(err?.message ?? err)}`);
  }
  try {
    const escapedTarget = targetDbPath.replace(/'/g, "''");
    source.exec(`VACUUM INTO '${escapedTarget}'`);
  } catch (err) {
    throw new Error(
      `could not create a consistent SQLite snapshot: ${clipError(err?.message ?? err)}`,
    );
  } finally {
    try {
      source.close();
    } catch {
      // Closing the source probe is best-effort.
    }
  }
}

function runLitestreamRestore(options, targetDbPath) {
  const configPath = options.litestreamConfig;
  if (!configPath || !existsSync(configPath)) {
    throw new Error('Litestream config file not found');
  }
  const bin = options.litestreamBin || process.env.LITESTREAM_BIN || 'litestream';
  const sourceDbPath = options.litestreamDbPath || DEFAULT_LITESTREAM_DB_PATH;
  const args = ['restore', '-config', configPath, '-o', targetDbPath, sourceDbPath];
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs,
    env: process.env,
  });
  if (result.error) {
    const code = /** @type {{ code?: string }} */ (result.error).code;
    throw new Error(
      code === 'ENOENT'
        ? `Litestream executable "${bin}" was not found; install Litestream or pass --litestream-bin`
        : `Litestream restore could not run: ${clipError(result.error.message)}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Litestream restore exited with code ${result.status}: ${clipError(result.stderr || result.stdout || '')}`,
    );
  }
  if (!existsSync(targetDbPath)) {
    throw new Error('Litestream restore completed without producing an output database');
  }
}

/**
 * @param {{
 *   dbPath?: string,
 *   litestreamConfig?: string,
 *   litestreamBin?: string,
 *   litestreamDbPath?: string,
 *   timeoutMs?: number,
 *   selfTest?: boolean
 * }} options
 */
export function runRestoreDrill(options = {}) {
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-restore-drill-'));
  let summary = null;
  let failure = null;
  try {
    if (options.selfTest) {
      const validPath = join(tempRoot, 'valid.db');
      const fixture = new DatabaseSync(validPath);
      fixture.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY);
        CREATE TABLE claims (id TEXT PRIMARY KEY);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
        INSERT INTO threads(id) VALUES ('t1'), ('t2');
        INSERT INTO claims(id) VALUES ('c1');
        INSERT INTO audit_logs(id) VALUES ('a1'), ('a2'), ('a3');
      `);
      fixture.close();
      const valid = verifySqliteFile(validPath);
      if (
        valid.counts.threads !== 2 ||
        valid.counts.claims !== 1 ||
        valid.counts.audit_logs !== 3
      ) {
        throw new Error('self-test valid fixture counts mismatch');
      }

      const walPath = join(tempRoot, 'live-wal.db');
      const walCopyPath = join(tempRoot, 'live-wal-copy.db');
      const liveWalDb = new DatabaseSync(walPath);
      liveWalDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE threads (id TEXT PRIMARY KEY);
        CREATE TABLE claims (id TEXT PRIMARY KEY);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
        INSERT INTO threads(id) VALUES ('t1'), ('t2');
        INSERT INTO claims(id) VALUES ('c1');
        INSERT INTO audit_logs(id) VALUES ('a1'), ('a2'), ('a3');
      `);
      try {
        snapshotSqliteDb(walPath, walCopyPath);
        const walValid = verifySqliteFile(walCopyPath);
        if (
          walValid.counts.threads !== 2 ||
          walValid.counts.claims !== 1 ||
          walValid.counts.audit_logs !== 3
        ) {
          throw new Error('self-test live WAL snapshot counts mismatch');
        }
      } finally {
        liveWalDb.close();
      }

      const badPath = join(tempRoot, 'bad.db');
      const badDb = new DatabaseSync(badPath);
      badDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY);');
      badDb.close();
      // Corrupt/truncated database bytes are rejected by integrity_check.
      writeFileSync(badPath, Buffer.from('not a sqlite database'));
      let badRejected = false;
      try {
        verifySqliteFile(badPath);
      } catch {
        badRejected = true;
      }
      if (!badRejected) throw new Error('self-test failed to reject corrupt database');

      const fkPath = join(tempRoot, 'fk.db');
      const fkDb = new DatabaseSync(fkPath);
      fkDb.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE threads (id TEXT PRIMARY KEY);
        CREATE TABLE claims (id TEXT PRIMARY KEY);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
        CREATE TABLE orphan_refs (thread_id TEXT REFERENCES threads(id));
        INSERT INTO orphan_refs(thread_id) VALUES ('missing_thread');
      `);
      fkDb.close();
      let fkRejected = false;
      try {
        verifySqliteFile(fkPath);
      } catch {
        fkRejected = true;
      }
      if (!fkRejected) throw new Error('self-test failed to reject foreign-key violation');

      const redactedSample = redactClientErrorText(
        'failed https://user:supersecret@replica.example.test/db?token=abc123',
      );
      if (redactedSample.includes('supersecret') || redactedSample.includes('abc123')) {
        throw new Error('self-test redaction failed');
      }
      const savedAwsSecret = process.env['AWS_SECRET_ACCESS_KEY'];
      process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value-12345';
      try {
        if (
          redactClientErrorText('stderr test-secret-value-12345').includes(
            'test-secret-value-12345',
          )
        ) {
          throw new Error('self-test env secret redaction failed');
        }
      } finally {
        if (savedAwsSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
        else process.env['AWS_SECRET_ACCESS_KEY'] = savedAwsSecret;
      }
      const legacyVerifierPath = join(tempRoot, 'legacy-verifier.db');
      const legacyDb = new DatabaseSync(legacyVerifierPath);
      legacyDb.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY);
        CREATE TABLE claims (id TEXT PRIMARY KEY);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
        CREATE TABLE runs (id TEXT PRIMARY KEY, thread_id TEXT REFERENCES threads(id), agent_role TEXT);
        INSERT INTO threads(id) VALUES ('thread_main');
        INSERT INTO claims(id) VALUES ('c1');
        INSERT INTO audit_logs(id) VALUES ('a1');
        INSERT INTO runs(id, thread_id, agent_role) VALUES ('run_ver_1', 'thread_main', 'verifier');
      `);
      legacyDb.close();
      const legacyVerified = verifySqliteFile(legacyVerifierPath);
      if (
        legacyVerified.schema_compat.has_thread_inbox !== false ||
        legacyVerified.schema_compat.has_agent_messages !== false ||
        legacyVerified.schema_compat.historical_verifier_runs !== 1
      ) {
        throw new Error('self-test legacy pre-0010 verifier DB compatibility check failed');
      }

      summary = {
        ok: true,
        self_test: true,
        integrity: 'ok',
        foreign_keys: 'ok',
        checks: {
          valid_database: true,
          corrupt_database_rejected: true,
          foreign_key_violation_rejected: true,
          error_redaction: true,
          live_wal_snapshot: true,
          legacy_pre_0010_verifier_compat: true,
        },
      };
    } else {
      if (options.dbPath && options.litestreamConfig) {
        throw new Error('pass either --db or --litestream-config, not both');
      }
      if (!options.dbPath && !options.litestreamConfig) {
        throw new Error('one of --db or --litestream-config is required');
      }
      const targetDbPath = join(tempRoot, 'ailora.db');
      let mode;
      if (options.litestreamConfig) {
        runLitestreamRestore(options, targetDbPath);
        mode = 'litestream';
      } else {
        snapshotSqliteDb(resolve(options.dbPath), targetDbPath);
        mode = 'sqlite_file';
      }
      const verified = verifySqliteFile(targetDbPath);
      summary = { ok: true, mode, ...verified };
    }
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch (err) {
      if (!failure) {
        failure = new Error(
          `restore drill temporary directory cleanup failed: ${clipError(err?.message ?? err)}`,
        );
      }
    }
  }
  if (failure) throw failure;
  return {
    ...summary,
    cleaned: !existsSync(tempRoot),
    duration_ms: Math.max(0, Date.now() - startedAt),
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') {
      options.selfTest = true;
    } else if (
      arg === '--db' ||
      arg === '--litestream-config' ||
      arg === '--litestream-bin' ||
      arg === '--litestream-db-path' ||
      arg === '--timeout-ms'
    ) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      i += 1;
      if (arg === '--db') options.dbPath = value;
      else if (arg === '--litestream-config') options.litestreamConfig = value;
      else if (arg === '--litestream-bin') options.litestreamBin = value;
      else if (arg === '--litestream-db-path') options.litestreamDbPath = value;
      else {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('invalid --timeout-ms');
        options.timeoutMs = Math.trunc(parsed);
      }
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    'Usage:',
    '  node scripts/restore-drill.mjs --db <sqlite-file>',
    '  node scripts/restore-drill.mjs --litestream-config <file> [--litestream-db-path <path>] [--litestream-bin <bin>] [--timeout-ms <ms>]',
    '  node scripts/restore-drill.mjs --self-test',
  ].join('\n');
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    if (!options.timeoutMs) options.timeoutMs = 120_000;
    const summary = runRestoreDrill(options);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ok: false, error: clipError(message) })}\n`);
    process.exitCode = 1;
  }
}

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && modulePath.toLowerCase() === invokedPath.toLowerCase()) {
  main();
}
