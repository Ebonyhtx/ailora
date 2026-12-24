import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/index.js';

const NOW = '2026-12-20T00:00:00.000Z';

function expectSqlReject(
  db: DatabaseSync,
  sql: string,
  params: readonly SQLInputValue[] = [],
): void {
  expect(() => db.prepare(sql).run(...params)).toThrow();
}

describe('ADR-0069 Phase 3 migration 0039 validation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('applies 0001→0039 preserving legacy rows and enforcing new CHECKs/views/indexes/triggers', () => {
    const migrationsSource = join(process.cwd(), 'src/db/migrations');
    const temp = mkdtempSync(join(tmpdir(), 'ailora-0039-test-'));
    tempDirs.push(temp);
    const migrationsDir = join(temp, 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
    const allMigrations = readdirSync(migrationsSource)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    expect(allMigrations.some((name) => name.startsWith('0039_'))).toBe(true);
    for (const name of allMigrations) {
      if (
        name.startsWith('0039_') ||
        name.startsWith('0040_') ||
        name.startsWith('0041_') ||
        name.startsWith('0042_') ||
        name.startsWith('0043_') ||
        name.startsWith('0044_') ||
        name.startsWith('0045_') ||
        name.startsWith('0046_') ||
        name.startsWith('0047_')
      )
        continue;
      copyFileSync(join(migrationsSource, name), join(migrationsDir, name));
    }

    const db = new DatabaseSync(':memory:');
    try {
      runMigrations(db, migrationsDir);
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0038');

      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           route_human_checkpoint_required, route_human_checkpoint_reasons_json,
           brief_version, created_at, updated_at
         ) VALUES (?, 'thread_main', ?, ?, ?, 'react', 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'run_legacy_passed',
        'idem_legacy_passed',
        'tr_legacy_passed',
        'Legacy Passed',
        'passed',
        'check_only',
        'R-SIMPLE-01',
        '2026-12-17.v1',
        0,
        '[]',
        3,
        NOW,
        NOW,
      );
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           route_human_checkpoint_required, route_human_checkpoint_reasons_json,
           created_at, updated_at
         ) VALUES (?, 'thread_main', ?, ?, ?, 'react', 'completed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'run_legacy_human',
        'idem_legacy_human',
        'tr_legacy_human',
        'Legacy Human',
        'failed',
        'human_checkpoint',
        'R-HUMAN-01',
        '2026-12-17.v1',
        1,
        '["declared_human_criteria"]',
        NOW,
        NOW,
      );
      const legacyRowid = (
        db.prepare('SELECT rowid FROM runs WHERE id = ?').get('run_legacy_passed') as {
          rowid: number;
        }
      ).rowid;

      db.prepare(
        `INSERT INTO run_brief_revisions (
           id, run_id, version, brief_json, acceptance_criteria_json, verification_route,
           route_rule_id, route_criterion_check_ids_json, route_reason_codes_json,
           route_mapping_version, route_human_checkpoint_required,
           route_human_checkpoint_reasons_json, cause, created_by, created_at
         ) VALUES (?, ?, 1, '{}', '[]', ?, ?, '[]', '[]', ?, 0, '[]', 'initial', 'system:test', ?)`,
      ).run('rbr_legacy', 'run_legacy_passed', 'check_only', 'R-SIMPLE-01', '2026-12-17.v1', NOW);
      db.prepare(
        `INSERT INTO task_acceptance_state (
           root_run_id, repair_attempts, repair_cost_usd, worker_failure_retries,
           idempotency_keys_json, paused_reason, last_failure_class, updated_at
         ) VALUES (?, 2, 0.5, 1, '["repair:legacy"]', 'billing_quota', 'verifier_unavailable', ?)`,
      ).run('run_legacy_passed', NOW);
      db.prepare(
        `INSERT INTO acceptance_decisions (
           id, run_id, handoff_id, action, safe_summary_key, attempt, cost_usd, created_at
         ) VALUES (?, ?, ?, ?, ?, 2, 0.5, ?)`,
      ).run(
        'dec_legacy',
        'run_legacy_passed',
        'hoff_legacy',
        'report_verifier_unavailable',
        'verifier_unavailable',
        NOW,
      );
      db.prepare(
        `INSERT INTO plugins (
           name, display_name, source_type, manifest_sha256, status, installed_at, updated_at
         ) VALUES ('legacy-plugin', 'Legacy Plugin', 'upload', ?, 'ready', ?, ?)`,
      ).run('a'.repeat(64), NOW, NOW);
      db.prepare(
        `INSERT INTO plugin_components (
           plugin_name, component_type, component_key, source_path, display_name, digest,
           status, created_at, updated_at
         ) VALUES ('legacy-plugin', 'skill', 'legacy-skill', 'skills/legacy/SKILL.md',
           'Legacy Skill', ?, 'ready', ?, ?)`,
      ).run('b'.repeat(64), NOW, NOW);

      copyFileSync(
        join(migrationsSource, '0039_clean_room_evaluator.sql'),
        join(migrationsDir, '0039_clean_room_evaluator.sql'),
      );
      runMigrations(db, migrationsDir);

      expect(
        db.prepare("SELECT version FROM schema_migrations WHERE version = '0039'").get(),
      ).toBeTruthy();
      expect(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
            value: string;
          }
        ).value,
      ).toBe('0039');

      const legacyRun = db
        .prepare(
          `SELECT rowid, acceptance_status, verification_route, route_rule_id,
                  route_mapping_version, brief_version
           FROM runs WHERE id = 'run_legacy_passed'`,
        )
        .get() as Record<string, unknown>;
      expect(legacyRun['rowid']).toBe(legacyRowid);
      expect(legacyRun['acceptance_status']).toBe('passed');
      expect(legacyRun['verification_route']).toBe('check_only');
      expect(legacyRun['brief_version']).toBe(3);
      const legacyHuman = db
        .prepare(
          `SELECT verification_route, route_human_checkpoint_required,
                  route_human_checkpoint_reasons_json
           FROM runs WHERE id = 'run_legacy_human'`,
        )
        .get() as Record<string, unknown>;
      expect(legacyHuman['verification_route']).toBe('human_checkpoint');
      expect(legacyHuman['route_human_checkpoint_required']).toBe(1);

      const legacyState = db
        .prepare(
          `SELECT repair_attempts, repair_cost_usd, worker_failure_retries, paused_reason,
                  last_failure_class, infra_retries, defect_repair_attempts,
                  human_changes_requested_count, evaluator_budget_json
           FROM task_acceptance_state WHERE root_run_id = 'run_legacy_passed'`,
        )
        .get() as Record<string, unknown>;
      expect(legacyState).toMatchObject({
        repair_attempts: 2,
        repair_cost_usd: 0.5,
        worker_failure_retries: 1,
        paused_reason: 'billing_quota',
        last_failure_class: 'verifier_unavailable',
        infra_retries: 0,
        defect_repair_attempts: 0,
        human_changes_requested_count: 0,
        evaluator_budget_json: '{}',
      });
      expect(
        db
          .prepare(
            "SELECT action, safe_summary_key FROM acceptance_decisions WHERE id = 'dec_legacy'",
          )
          .get(),
      ).toEqual({
        action: 'report_verifier_unavailable',
        safe_summary_key: 'verifier_unavailable',
      });
      expect(
        db
          .prepare(
            `SELECT previous_approved_digest, previous_approved_at, trial_status,
                    trial_result_json, consecutive_failures
             FROM plugin_components WHERE plugin_name = 'legacy-plugin'`,
          )
          .get(),
      ).toEqual({
        previous_approved_digest: null,
        previous_approved_at: null,
        trial_status: null,
        trial_result_json: '{}',
        consecutive_failures: 0,
      });

      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           created_at, updated_at
         ) VALUES ('run_new_eval', 'thread_main', 'idem_new_eval', 'tr_new_eval', 'New Eval',
           'react', 'completed', 'verified_pass', 'independent_eval', 'R-EVAL-01',
           '2026-12-20.v1', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           route_human_checkpoint_required, route_human_checkpoint_reasons_json,
           created_at, updated_at
         ) VALUES ('run_new_surface', 'thread_main', 'idem_new_surface', 'tr_new_surface',
           'New Surface', 'react', 'completed', 'surface_only_unverified', 'surface_only',
           'R-SURFACE-01', '2026-12-20.v1', 1, '["external_commitment"]', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           created_at, updated_at
         ) VALUES ('run_new_env', 'thread_main', 'idem_new_env', 'tr_new_env', 'New Env',
           'react', 'awaiting_user', 'env_unavailable', 'independent_eval', 'R-EVAL-EXT-01',
           '2026-12-20.v1', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO run_brief_revisions (
           id, run_id, version, verification_route, route_rule_id, route_mapping_version,
           cause, created_by, created_at
         ) VALUES ('rbr_new_eval', 'run_new_eval', 1, 'independent_eval', 'R-EVAL-01',
           '2026-12-20.v1', 'initial', 'system:test', ?)`,
      ).run(NOW);
      db.prepare(
        `INSERT INTO task_acceptance_state (
           root_run_id, infra_retries, defect_repair_attempts,
           human_changes_requested_count, evaluator_budget_json, paused_reason,
           last_failure_class, updated_at
         ) VALUES ('run_new_eval', 4, 7, 2, '{"tier":"standard"}', 'env_unavailable',
           'oscillation_detected', ?)`,
      ).run(NOW);
      db.prepare(
        "UPDATE task_acceptance_state SET paused_reason = 'budget_checkpoint', last_failure_class = 'env_unavailable' WHERE root_run_id = 'run_new_eval'",
      ).run();
      db.prepare(
        "UPDATE task_acceptance_state SET paused_reason = 'oscillation_detected', last_failure_class = 'infra_error' WHERE root_run_id = 'run_new_eval'",
      ).run();
      db.prepare(
        "UPDATE task_acceptance_state SET paused_reason = 'infra_error', last_failure_class = 'evaluator_unavailable' WHERE root_run_id = 'run_new_eval'",
      ).run();
      for (const [action, safeKey] of [
        ['report_env_unavailable', 'env_unavailable'],
        ['pause_budget', 'budget_checkpoint'],
        ['human_changes_requested', 'human_changes_requested'],
        ['deliver', 'surface_only_unverified'],
      ] as const) {
        db.prepare(
          `INSERT INTO acceptance_decisions (
             id, run_id, handoff_id, action, safe_summary_key, attempt, cost_usd, created_at
           ) VALUES (?, 'run_new_eval', 'hoff_new', ?, ?, 0, 0, ?)`,
        ).run(`dec_new_${action}_${safeKey}`, action, safeKey, NOW);
      }
      db.prepare(
        `UPDATE plugin_components
         SET previous_approved_digest = ?, previous_approved_at = ?, trial_status = 'passed'
         WHERE plugin_name = 'legacy-plugin'`,
      ).run('c'.repeat(64), NOW);
      db.prepare(
        `UPDATE plugin_components
         SET trial_result_json = '{"samples":3}', consecutive_failures = 3
         WHERE plugin_name = 'legacy-plugin'`,
      ).run();

      expectSqlReject(
        db,
        `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           created_at, updated_at)
         VALUES ('run_bad_route', 'thread_main', 'idem_bad_route', 'tr_bad', 'Bad', 'react',
           'completed', 'verified_pass', 'bogus_route', NULL, NULL, ?, ?)`,
        [NOW, NOW],
      );
      expectSqlReject(
        db,
        `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status,
           acceptance_status, verification_route, route_rule_id, route_mapping_version,
           created_at, updated_at)
         VALUES ('run_bad_status', 'thread_main', 'idem_bad_status', 'tr_bad2', 'Bad', 'react',
           'completed', 'bogus_status', 'independent_eval', 'R-EVAL-01', '2026-12-20.v1', ?, ?)`,
        [NOW, NOW],
      );
      expectSqlReject(
        db,
        "UPDATE task_acceptance_state SET infra_retries = -1 WHERE root_run_id = 'run_new_eval'",
      );
      expectSqlReject(
        db,
        "UPDATE task_acceptance_state SET paused_reason = 'bogus' WHERE root_run_id = 'run_new_eval'",
      );
      expectSqlReject(
        db,
        "INSERT INTO acceptance_decisions (id, run_id, handoff_id, action, safe_summary_key, created_at) VALUES ('dec_bad', 'run_new_eval', 'h', 'bogus_action', 'delivered', ?)",
        [NOW],
      );
      expectSqlReject(
        db,
        "UPDATE plugin_components SET trial_status = 'bogus' WHERE plugin_name = 'legacy-plugin'",
      );
      expectSqlReject(
        db,
        "UPDATE plugin_components SET consecutive_failures = -1 WHERE plugin_name = 'legacy-plugin'",
      );

      const activeColumns = (
        db
          .prepare("SELECT name FROM pragma_table_info('v_active_runs') ORDER BY cid")
          .all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(activeColumns).toEqual([
        'run_id',
        'thread_id',
        'title',
        'mode',
        'worker_adapter',
        'status',
        'current_round',
        'max_rounds',
        'max_cost_usd',
        'timeout_ms',
        'acceptance_criteria_json',
        'lease_owner',
        'lease_expires_at',
        'created_at',
        'updated_at',
        'step_count',
        'last_step_at',
        'latest_checkpoint_id',
        'latest_checkpoint_at',
      ]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{
        integrity_check: string;
      }>;
      expect(integrity).toHaveLength(1);
      expect(integrity[0]?.integrity_check).toBe('ok');
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name = '_migration_0039_assertions'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});
