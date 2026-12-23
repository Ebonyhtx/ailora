import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';

describe('0035 vault origin and browser hardening migration', () => {
  it('canonicalizes safe legacy origins, drops invalid ones and backfills grant expiry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-mig-0035-'));
    try {
      const sourceDir = join(process.cwd(), 'src/db/migrations');
      const legacyDir = join(dir, 'migrations-0034');
      mkdirSync(legacyDir, { recursive: true });
      for (const name of readdirSync(sourceDir)
        .filter((file) => /^\d{4}_.+\.sql$/.test(file))
        .sort()) {
        if (Number.parseInt(name.slice(0, 4), 10) >= 35) continue;
        writeFileSync(join(legacyDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
      }

      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db, legacyDir);
        const nowIso = '2026-12-18T10:00:00.000Z';
        const insertVault = db.prepare(
          `INSERT INTO personal_vault_items (
             id, name, site_url, username, credential_handle, notes, created_at, updated_at
           ) VALUES (?, ?, ?, 'user', ?, NULL, ?, ?)`,
        );
        const rows: ReadonlyArray<readonly [string, string]> = [
          ['p_default_https', 'HTTPS://Example.COM:443/login?x=1'],
          ['p_default_http', 'HTTP://Example.com:80/a'],
          ['p_path', 'https://www.GitHub.com/account?v=1#section'],
          ['p_userinfo', 'https://user:pass@example.com/path'],
          ['p_wildcard', 'https://*.example.com/'],
          ['p_empty_host', 'https://'],
          ['p_space', 'https://exa mple.com/'],
          ['p_tab', 'https://exa\tmple.com/'],
          ['p_bare', 'github.com'],
        ];
        for (const [id, siteUrl] of rows) {
          insertVault.run(id, id, siteUrl, `cred://${id}`, nowIso, nowIso);
        }
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, mode, title, status, durability,
             max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
           ) VALUES ('run_mig_grant', 'thread_main', 'react', 'Migration grant run', 'running',
                     'async', 12, 2.0, 60000, 'idem-run_mig_grant', 'tr-run_mig_grant', ?, ?)`,
        ).run(nowIso, nowIso);
        db.prepare(
          `INSERT INTO browser_session_grants (
             id, run_id, site, action_class, source_approval_id, granted_by_device_id,
             created_at, revoked_at
           ) VALUES ('bsg_mig_1', 'run_mig_grant', 'https://example.com', 'click', NULL, NULL, ?, NULL)`,
        ).run(nowIso);

        const applied = runMigrations(db);
        expect(applied.map((migration) => migration.version)).toEqual([
          '0035',
          '0036',
          '0037',
          '0038',
          '0039',
          '0040',
          '0041',
          '0042',
          '0043',
          '0044',
          '0045',
        ]);

        const origins = new Map(
          (
            db.prepare('SELECT id, origin FROM personal_vault_items').all() as Array<{
              id: string;
              origin: string | null;
            }>
          ).map((row) => [row.id, row.origin]),
        );
        expect(origins.get('p_default_https')).toBe('https://example.com');
        expect(origins.get('p_default_http')).toBe('http://example.com');
        expect(origins.get('p_path')).toBe('https://www.github.com');
        expect(origins.get('p_userinfo')).toBeNull();
        expect(origins.get('p_wildcard')).toBeNull();
        expect(origins.get('p_empty_host')).toBeNull();
        expect(origins.get('p_space')).toBeNull();
        expect(origins.get('p_tab')).toBeNull();
        expect(origins.get('p_bare')).toBeNull();
        expect(
          (
            db
              .prepare("SELECT expires_at FROM browser_session_grants WHERE id = 'bsg_mig_1'")
              .get() as { expires_at: string | null }
          ).expires_at,
        ).toBe('2026-12-19T10:00:00.000Z');
        expect(
          (
            db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
              value: string;
            }
          ).value,
        ).toBe('0045');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
