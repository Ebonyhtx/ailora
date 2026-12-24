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
        const insertCapability = db.prepare(
          `INSERT INTO capability_grants (
             id, connector, destination, use_case, source_approval_id, granted_by_device_id,
             created_at, updated_at, revoked_at, use_count, last_used_at
           ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, NULL)`,
        );
        insertCapability.run(
          'cap_read_valid',
          'http',
          'Example.COM',
          'worker_web_fetch',
          nowIso,
          nowIso,
          3,
        );
        insertCapability.run(
          'cap_pkg_valid',
          'sandbox',
          'package:pnpm:left-pad@0123456789abcdef0123456789abcdef',
          'worker_package_install',
          nowIso,
          nowIso,
          1,
        );
        insertCapability.run(
          'cap_proj_valid',
          'sandbox',
          'goal:gol_mig:docs/a.md',
          'worker_shell_exec',
          nowIso,
          nowIso,
          2,
        );
        insertCapability.run(
          'cap_read_invalid',
          'http',
          'example.com/path',
          'worker_web_fetch',
          nowIso,
          nowIso,
          0,
        );
        insertCapability.run(
          'cap_pkg_invalid',
          'sandbox',
          'package:pnpm:Bad@notdigest',
          'worker_package_install',
          nowIso,
          nowIso,
          0,
        );
        insertCapability.run(
          'cap_unmapped',
          'browser',
          'site.example',
          'browser_send',
          nowIso,
          nowIso,
          0,
        );
        const insertPreapproval = db.prepare(
          `INSERT INTO approval_preapprovals (
             id, connector, destination, use_case, merchant, max_amount_usd, currency,
             constraints_json, expires_at, granted_by_device_id, revoked_at, created_at,
             routine_id, max_actions, used_count
           ) VALUES (?, ?, ?, ?, ?, ?, 'USD', '{}', ?, NULL, NULL, ?, ?, ?, ?)`,
        );
        const farFuture = '2099-01-01T00:00:00.000Z';
        insertPreapproval.run(
          'pre_read_valid',
          'http',
          'PRE.example.com',
          'worker_web_fetch',
          null,
          null,
          farFuture,
          nowIso,
          null,
          null,
          0,
        );
        insertPreapproval.run(
          'pre_routine_valid',
          'web',
          'routine.example',
          'worker_web_search',
          null,
          null,
          farFuture,
          nowIso,
          'rtn_mig',
          5,
          1,
        );
        insertPreapproval.run(
          'pre_read_invalid',
          'http',
          'bad host',
          'worker_web_fetch',
          null,
          null,
          farFuture,
          nowIso,
          null,
          null,
          0,
        );
        insertPreapproval.run(
          'pre_payment',
          'browser',
          'shop.example',
          'browser_purchase',
          'Bookshop',
          12,
          farFuture,
          nowIso,
          null,
          null,
          0,
        );
        const insertLegacyApproval = db.prepare(
          `INSERT INTO approvals (
             id, run_id, card_message_id, connector, destination, use_case, impact_summary,
             scope, risk_tier, status, expires_at, created_at, decided_at
           ) VALUES (?, 'run_mig_grant', ?, 'http', 'legacy.example', 'worker_web_fetch',
                     'Legacy approval', ?, 'medium', ?, ?, ?, ?)`,
        );
        insertLegacyApproval.run(
          'apr_mig_once',
          'msg_mig_once',
          'once',
          'approved',
          farFuture,
          nowIso,
          nowIso,
        );
        insertLegacyApproval.run(
          'apr_mig_run',
          'msg_mig_run',
          'run',
          'approved',
          farFuture,
          nowIso,
          nowIso,
        );
        insertLegacyApproval.run(
          'apr_mig_always',
          'msg_mig_always',
          'always',
          'pending',
          null,
          nowIso,
          null,
        );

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
          '0046',
          '0047',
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
        // ADR-0083 migration 0046 moves legacy browser session grants into the unified site ledger.
        const migratedSite = db
          .prepare(
            "SELECT kind, scope_json, constraints_json, expires_at, source_kind FROM autonomy_grants WHERE id = 'ag_mig_bsg_bsg_mig_1'",
          )
          .get() as
          | {
              kind: string;
              scope_json: string;
              constraints_json: string;
              expires_at: string | null;
              source_kind: string;
            }
          | undefined;
        expect(migratedSite).toBeDefined();
        expect(migratedSite?.kind).toBe('site');
        expect(migratedSite?.source_kind).toBe('legacy_migration');
        expect(JSON.parse(migratedSite!.scope_json)).toEqual({
          connector: 'browser',
          origin: 'https://example.com',
        });
        expect(JSON.parse(migratedSite!.constraints_json)).toEqual({
          run_id: 'run_mig_grant',
          legacy_action_class: 'click',
        });
        expect(migratedSite?.expires_at).toBe('2026-12-19T10:00:00.000Z');

        const grantRows = db
          .prepare(
            `SELECT id, kind, scope_json, constraints_json, source_kind, used_count,
                    expires_at, max_actions, revoked_at
             FROM autonomy_grants ORDER BY id`,
          )
          .all() as Array<{
          id: string;
          kind: string;
          scope_json: string;
          constraints_json: string;
          source_kind: string;
          used_count: number;
          expires_at: string | null;
          max_actions: number | null;
          revoked_at: string | null;
        }>;
        const grantById = new Map(grantRows.map((row) => [row.id, row]));
        expect(JSON.parse(grantById.get('ag_mig_cap_cap_read_valid')!.scope_json)).toEqual({
          connector: 'http',
          destinations: ['example.com'],
        });
        expect(grantById.get('ag_mig_cap_cap_read_valid')).toMatchObject({
          kind: 'read_source',
          source_kind: 'legacy_migration',
          used_count: 3,
          revoked_at: null,
        });
        expect(JSON.parse(grantById.get('ag_mig_cap_cap_pkg_valid')!.scope_json)).toEqual({
          project_key: '',
          package_identity: 'package:pnpm:left-pad@0123456789abcdef0123456789abcdef',
        });
        expect(grantById.get('ag_mig_cap_cap_pkg_valid')?.kind).toBe('package_set');
        expect(JSON.parse(grantById.get('ag_mig_cap_cap_proj_valid')!.scope_json)).toEqual({
          target_kind: 'goal_workspace',
          goal_id: 'gol_mig',
          base_rel_path: 'docs/a.md',
        });
        expect(grantById.get('ag_mig_cap_cap_proj_valid')?.kind).toBe('project');
        expect(grantById.has('ag_mig_cap_cap_read_invalid')).toBe(false);
        expect(grantById.has('ag_mig_cap_cap_pkg_invalid')).toBe(false);
        expect(grantById.has('ag_mig_cap_cap_unmapped')).toBe(false);

        const migratedPre = grantById.get('ag_mig_pre_pre_read_valid')!;
        expect(JSON.parse(migratedPre.scope_json)).toEqual({
          connector: 'http',
          destinations: ['pre.example.com'],
        });
        expect(JSON.parse(migratedPre.constraints_json)).toEqual({});
        expect(migratedPre).toMatchObject({
          kind: 'read_source',
          source_kind: 'legacy_migration',
          expires_at: '2099-01-01T00:00:00.000Z',
        });
        const migratedRoutinePre = grantById.get('ag_mig_pre_pre_routine_valid')!;
        expect(JSON.parse(migratedRoutinePre.scope_json)).toEqual({
          connector: 'web',
          destinations: ['routine.example'],
        });
        expect(JSON.parse(migratedRoutinePre.constraints_json)).toEqual({ routine_id: 'rtn_mig' });
        expect(migratedRoutinePre).toMatchObject({ max_actions: 5, used_count: 1 });
        expect(grantById.has('ag_mig_pre_pre_read_invalid')).toBe(false);
        expect(grantById.has('ag_mig_pre_pre_payment')).toBe(false);

        const skipped = db
          .prepare(
            "SELECT target_ref FROM audit_logs WHERE action = 'autonomy_grant.migration_skipped'",
          )
          .all() as Array<{ target_ref: string | null }>;
        const skippedRefs = new Set(skipped.map((row) => row.target_ref));
        expect(skippedRefs.has('capability_grants:cap_read_invalid')).toBe(true);
        expect(skippedRefs.has('capability_grants:cap_pkg_invalid')).toBe(true);
        expect(skippedRefs.has('capability_grants:cap_unmapped')).toBe(true);
        expect(skippedRefs.has('approval_preapprovals:pre_read_invalid')).toBe(true);
        expect(
          (
            db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'autonomy_grant.migrated'",
              )
              .get() as {
              cnt: number;
            }
          ).cnt,
        ).toBe(1);
        const legacyApprovals = db
          .prepare('SELECT id, status, scope FROM approvals ORDER BY id')
          .all() as Array<{ id: string; status: string; scope: string }>;
        expect(legacyApprovals).toEqual([
          { id: 'apr_mig_always', status: 'expired', scope: 'always' },
          { id: 'apr_mig_once', status: 'approved', scope: 'once' },
          { id: 'apr_mig_run', status: 'expired', scope: 'run' },
        ]);
        const legacyScopeAudits = db
          .prepare(
            "SELECT target_ref FROM audit_logs WHERE action = 'approval.legacy_scope_expired' ORDER BY target_ref",
          )
          .all() as Array<{ target_ref: string | null }>;
        expect(legacyScopeAudits.map((row) => row.target_ref)).toEqual([
          'apr_mig_always',
          'apr_mig_run',
        ]);
        const preRows = db
          .prepare('SELECT id, revoked_at FROM approval_preapprovals ORDER BY id')
          .all() as Array<{ id: string; revoked_at: string | null }>;
        const preById = new Map(preRows.map((row) => [row.id, row.revoked_at]));
        expect(preById.get('pre_read_valid')).not.toBeNull();
        expect(preById.get('pre_routine_valid')).not.toBeNull();
        expect(preById.get('pre_read_invalid')).not.toBeNull();
        expect(preById.get('pre_payment')).toBeNull();
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('capability_grants','browser_session_grants')",
            )
            .get(),
        ).toEqual({ cnt: 0 });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'approval_preapprovals'",
            )
            .get(),
        ).toEqual({ cnt: 1 });
        expect(
          (
            db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
              value: string;
            }
          ).value,
        ).toBe('0047');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
