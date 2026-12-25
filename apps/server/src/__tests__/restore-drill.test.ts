import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { appendAuditLog, openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';

const scriptPath = fileURLToPath(new URL('../../../../scripts/restore-drill.mjs', import.meta.url));

function runScript(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function createFixtureDb(
  dbPath: string,
  options?: { readonly orphanFk?: boolean; readonly omitClaims?: boolean },
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY);
      CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
      CREATE TABLE claims (id TEXT PRIMARY KEY);
    `);
    if (options?.omitClaims) {
      db.exec('DROP TABLE claims;');
    }
    db.exec(`
      INSERT INTO threads(id) VALUES ('t1'), ('t2');
      INSERT INTO audit_logs(id) VALUES ('a1'), ('a2'), ('a3');
    `);
    if (!options?.omitClaims) db.exec("INSERT INTO claims(id) VALUES ('c1');");
    if (options?.orphanFk) {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE orphan_refs (thread_id TEXT REFERENCES threads(id));
        INSERT INTO orphan_refs(thread_id) VALUES ('missing_thread');
      `);
    }
  } finally {
    db.close();
  }
}

describe('restore drill script (ADR-0068)', () => {
  it('self-test passes and reports no database content', () => {
    const result = runScript(['--self-test']);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      self_test: true,
      integrity: 'ok',
      foreign_keys: 'ok',
      cleaned: true,
      checks: {
        valid_database: true,
        corrupt_database_rejected: true,
        foreign_key_violation_rejected: true,
        live_wal_snapshot: true,
      },
    });
    expect(result.stdout).not.toContain('t1');
    expect(result.stdout).not.toContain('c1');
  });

  it('verifies a valid SQLite snapshot and reports aggregate counts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-test-'));
    try {
      const dbPath = join(dir, 'ailora.db');
      createFixtureDb(dbPath);
      const result = runScript(['--db', dbPath]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        ok: true,
        mode: 'sqlite_file',
        integrity: 'ok',
        foreign_keys: 'ok',
        counts: { threads: 2, claims: 1, audit_logs: 3 },
        cleaned: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes a transaction-consistent snapshot of a live WAL-mode database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-test-'));
    const dbPath = join(dir, 'live-wal.db');
    const live = new DatabaseSync(dbPath);
    try {
      live.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE threads (id TEXT PRIMARY KEY);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
        CREATE TABLE claims (id TEXT PRIMARY KEY);
        INSERT INTO threads(id) VALUES ('t1'), ('t2');
        INSERT INTO audit_logs(id) VALUES ('a1'), ('a2'), ('a3');
        INSERT INTO claims(id) VALUES ('c1');
      `);
      // Keep the writer connection open so the rows live only in the WAL when the drill runs.
      const result = runScript(['--db', dbPath]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        ok: true,
        mode: 'sqlite_file',
        integrity: 'ok',
        foreign_keys: 'ok',
        counts: { threads: 2, claims: 1, audit_logs: 3 },
        cleaned: true,
      });
    } finally {
      live.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails nonzero for corrupt, foreign-key-violating, and missing-schema databases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-test-'));
    try {
      const corruptPath = join(dir, 'corrupt.db');
      writeFileSync(corruptPath, Buffer.from('not a sqlite database'));
      const corrupt = runScript(['--db', corruptPath]);
      expect(corrupt.status).not.toBe(0);
      expect(JSON.parse(corrupt.stderr)).toMatchObject({ ok: false });

      const fkPath = join(dir, 'fk.db');
      createFixtureDb(fkPath, { orphanFk: true });
      const fk = runScript(['--db', fkPath]);
      expect(fk.status).not.toBe(0);
      expect(JSON.parse(fk.stderr).error).toContain('foreign_key_check');

      const missingSchemaPath = join(dir, 'missing-schema.db');
      createFixtureDb(missingSchemaPath, { omitClaims: true });
      const missingSchema = runScript(['--db', missingSchemaPath]);
      expect(missingSchema.status).not.toBe(0);
      expect(JSON.parse(missingSchema.stderr).error).toContain('claims');

      const missing = runScript(['--db', join(dir, 'does-not-exist.db')]);
      expect(missing.status).not.toBe(0);
      expect(JSON.parse(missing.stderr)).toMatchObject({ ok: false });

      const noArgs = runScript([]);
      expect(noArgs.status).not.toBe(0);
      expect(JSON.parse(noArgs.stderr).error).toContain('--db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the Litestream config is missing', () => {
    const result = runScript(['--litestream-config', join(tmpdir(), 'ailora-no-such-config.yml')]);
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stderr).error).toContain('Litestream config');
  });

  it('verifies a real migrated baseline database in WAL mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-baseline-'));
    const dbPath = join(dir, 'ailora.db');
    const db = openAiloraDatabase({ dbPath });
    try {
      runMigrations(db);
      const now = '2026-12-26T00:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO claims (
             id, topic, tier, text, salience, sensitivity, source_quote, status,
             version, last_accessed_at, created_at, updated_at
           ) VALUES ('clm_drill_1', 'fact', 'core', 'Restore drill claim', 0.8,
                     'normal', 'quote', 'active', 1, ?, ?, ?)`,
        ).run(now, now, now);
        appendAuditLog(db, {
          actor: 'test',
          plane: 'db',
          action: 'restore.drill.fixture',
          targetRef: 'thread_main',
          timestamp: now,
        });
      });
      const result = runScript(['--db', dbPath]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        ok: true,
        mode: 'sqlite_file',
        integrity: 'ok',
        foreign_keys: 'ok',
        counts: { threads: 1, claims: 1, audit_logs: 1 },
        cleaned: true,
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
