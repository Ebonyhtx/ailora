import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AiloraError } from '@ailora/protocol';
import { flushSearchIndex } from './search-index.js';
import { withImmediateTx } from './tx.js';

export interface AppliedMigration {
  readonly version: string;
  readonly sha256: string;
  readonly appliedAt: string;
}

function resolveDefaultMigrationsDir(): string {
  const adjacent = fileURLToPath(new URL('./migrations', import.meta.url));
  if (existsSync(adjacent)) {
    return adjacent;
  }
  const sourceFallback = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
  return sourceFallback;
}

function applyMigrationMetadata(db: DatabaseSync, version: string, appliedAt: string): void {
  if (version === '0001') {
    const metaStmt = db.prepare(
      'INSERT OR IGNORE INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)',
    );
    metaStmt.run('schema_version', '0001', appliedAt);
    metaStmt.run('embedding_model', 'default-local', appliedAt);
    metaStmt.run('embedding_dim', '768', appliedAt);

    const today = appliedAt.slice(0, 10);
    db.prepare(
      `INSERT OR IGNORE INTO user_state
       (id, focus_mode, timezone, locale, memory_paused, interruption_budget_daily, interrupts_today, budget_reset_date, updated_at)
       VALUES (1, 'life', 'UTC', 'zh-CN', 0, 3, 0, ?, ?)`,
    ).run(today, appliedAt);

    db.prepare(
      `INSERT OR IGNORE INTO threads (id, kind, title, pinned, created_at, updated_at)
       VALUES ('thread_main', 'main', 'Ailora', 1, ?, ?)`,
    ).run(appliedAt, appliedAt);
    return;
  }
  if (/^\d{4}$/.test(version)) {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES ('schema_version', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(version, appliedAt);
  }
}

function registerMigrationFunctions(db: DatabaseSync): void {
  // Migration-only deterministic helper for SQL backfills. Node's built-in SQLite has no
  // sha3()/digest function, so 0037 computes episode_hash via this scalar function; the
  // TypeScript writer uses the identical canonical preimage and UTF-8 byte lengths.
  db.function('ailora_sha256_hex', { deterministic: true }, (value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value);
    return createHash('sha256').update(text, 'utf8').digest('hex');
  });
}

/**
 * Runs one migration atomically. Table-rebuild migrations that must temporarily disable foreign
 * keys (so DROP TABLE does not cascade-delete child rows) declare `-- @requires-foreign-keys-off`
 * in their SQL: the runner disables FKs outside the transaction, runs the migration and
 * `PRAGMA foreign_key_check` inside it, and restores FK enforcement afterwards. Additive
 * migrations that want the same check while keeping FK enforcement declare
 * `-- @verify-foreign-keys`.
 */
function applyMigrationSql(
  db: DatabaseSync,
  input: {
    readonly version: string;
    readonly sql: string;
    readonly sha256: string;
    readonly appliedAt: string;
    readonly insertMigrationStmt: ReturnType<DatabaseSync['prepare']>;
  },
): void {
  const requiresForeignKeysOff = input.sql.includes('@requires-foreign-keys-off');
  const verifyForeignKeys = requiresForeignKeysOff || input.sql.includes('@verify-foreign-keys');

  const runStatements = (): void => {
    db.exec(input.sql);
    if (verifyForeignKeys) {
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0) {
        throw new AiloraError(
          'ERR_TX_INVARIANT',
          `Migration ${input.version} failed foreign_key_check`,
          { details: { violations: violations.slice(0, 10) } },
        );
      }
    }
    input.insertMigrationStmt.run(input.version, input.sha256, input.appliedAt);
    applyMigrationMetadata(db, input.version, input.appliedAt);
  };

  if (!requiresForeignKeysOff) {
    withImmediateTx(db, runStatements);
    return;
  }

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      runStatements();
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Transaction may already be rolled back by SQLite.
      }
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

/**
 * Forward-only immutable SQL migration runner verifying SHA-256 checksums of shipped migrations.
 */
export function runMigrations(
  db: DatabaseSync,
  migrationsDir: string = resolveDefaultMigrationsDir(),
): readonly AppliedMigration[] {
  registerMigrationFunctions(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();

  const existingStmt = db.prepare(
    'SELECT version, sha256, applied_at FROM schema_migrations WHERE version = ?',
  );
  const insertMigrationStmt = db.prepare(
    'INSERT INTO schema_migrations (version, sha256, applied_at) VALUES (?, ?, ?)',
  );

  const newlyApplied: AppliedMigration[] = [];

  for (const filename of files) {
    const version = filename.slice(0, 4);
    const sql = readFileSync(join(migrationsDir, filename), 'utf8');
    const sha256 = createHash('sha256').update(sql, 'utf8').digest('hex');

    const existing = existingStmt.get(version) as
      { version: string; sha256: string; applied_at: string } | undefined;

    if (existing) {
      if (existing.sha256 !== sha256) {
        throw new AiloraError(
          'ERR_TX_INVARIANT',
          `Immutable migration ${filename} (${version}) was modified after application`,
          { details: { expected: existing.sha256, actual: sha256 } },
        );
      }
      continue;
    }

    const appliedAt = new Date().toISOString();
    applyMigrationSql(db, { version, sql, sha256, appliedAt, insertMigrationStmt });
    newlyApplied.push({ version, sha256, appliedAt });
  }

  // ADR-0077: drain any trigger-queued CJK search projection rows (including the
  // migration-0043 backfill) before the database is handed back to callers.
  flushSearchIndex(db);

  return newlyApplied;
}
