import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AiloraError } from '@ailora/protocol';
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

/**
 * Forward-only immutable SQL migration runner verifying SHA-256 checksums of shipped migrations.
 */
export function runMigrations(
  db: DatabaseSync,
  migrationsDir: string = resolveDefaultMigrationsDir(),
): readonly AppliedMigration[] {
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
    withImmediateTx(db, () => {
      db.exec(sql);
      insertMigrationStmt.run(version, sha256, appliedAt);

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
      } else if (version === '0002') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0002', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0003') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0003', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0004') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0004', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0005') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0005', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0006') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0006', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0007') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0007', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0008') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0008', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0009') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0009', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0010') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0010', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0011') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0011', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0012') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0012', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0013') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0013', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0014') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0014', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0015') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0015', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0016') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0016', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0017') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0017', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0018') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0018', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      } else if (version === '0019') {
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('schema_version', '0019', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(appliedAt);
      }
    });

    newlyApplied.push({ version, sha256, appliedAt });
  }

  return newlyApplied;
}
