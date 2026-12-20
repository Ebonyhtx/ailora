-- @requires-foreign-keys-off
-- Ailora SQLite Forward Migration (0039_clean_room_evaluator.sql)
-- ADR-0069 Phase 3: Clean-Room Evaluator, honest four-state acceptance, elastic budgets,
-- plugin trial/rollback/auto-quarantine and read-only compatibility for legacy rows.
--
-- Notes:
-- 1) Rebuilds `runs`, `run_brief_revisions`, `task_acceptance_state` and
--    `acceptance_decisions` because closed CHECK constraints expand. Existing rowids, all
--    columns, rows and indexes are preserved. Foreign keys are disabled outside the migration
--    transaction via `@requires-foreign-keys-off`; migrate.ts runs `PRAGMA foreign_key_check`
--    inside the same transaction after the SQL executes and restores FK enforcement afterward.
-- 2) Legacy route values stay in CHECK for historical read-only rows:
--    `check_only`, `check_plus_verifier`, `external_commitment`, `human_checkpoint`.
--    New writes use only `none`, `surface_only`, `independent_eval` with mapping version
--    `2026-12-20.v1` and rule ids `R-NONE-01`, `R-SURFACE-01`, `R-EVAL-01`,
--    `R-EVAL-EXT-01`, `R-EVAL-FC-01` (legacy rule ids remain allowed for old rows).
-- 3) Honest acceptance status adds `verified_pass`, `surface_only_unverified`, `env_unavailable`
--    (plus `failed`, which already existed). Legacy `unknown`, `passed`, `not_applicable` stay
--    readable; migration does NOT rewrite legacy `passed` to `verified_pass` — Phase 3 code must
--    present/interpret old `passed` as read-only legacy state, never as verified_pass.
-- 4) Human gate is orthogonal to route. Existing columns
--    `route_human_checkpoint_required` / `route_human_checkpoint_reasons_json` are retained as
--    the physical storage for human-gate fields (no duplicate columns, no compatibility adapter);
--    the protocol exposes `human_checkpoint_required` / `human_checkpoint_reasons` in Phase 3.
-- 5) `task_acceptance_state`: legacy `repair_attempts` / `worker_failure_retries` values and
--    columns are preserved; hard CHECK caps are removed (code-level retry policy/budgets own
--    caps). New counters `infra_retries`, `defect_repair_attempts`,
--    `human_changes_requested_count` and `evaluator_budget_json` are additive in the rebuild.
-- 6) `acceptance_decisions`: expands action/safe_summary_key CHECKs; old values remain valid
--    for historical rows, new code writes the new keys listed below.
-- 7) `plugin_components`: additive columns (no rebuild): previous_approved_digest,
--    previous_approved_at, trial_status, trial_result_json, consecutive_failures. The
--    hard-coded threshold `consecutive_failures >= 3 -> quarantined (+ audit)` and manual
--    recovery reset to 0 are enforced by PluginService (single transaction with audit/event
--    log); the DB stores the counter/columns without a hidden trigger.
-- 8) Backup/restore: plugin_components snapshots use SELECT *, so new columns are included
--    automatically; restore must preserve/reject new fields only via the existing restore
--    path and tolerate older backups lacking them. Day-0 reset deletes plugin_components/
--    runs/task_acceptance_state/acceptance_decisions rows (all new columns disappear with
--    rows; no new tables or on-disk paths). No new tables are introduced by this migration.
-- 9) sqlite_master assertions at the end use a TEMP table with CHECK(ok = 1); any missing
--    view/index/trigger/table shape or FK violation rolls back the whole migration. The temp
--    table is dropped before commit and never enters the main schema.

-- ============================================================================
-- 1. Rebuild `runs` (new route/rule/mapping/acceptance CHECKs; preserve rowid + rows)
-- ============================================================================

CREATE TABLE runs_clean_room_new (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  trace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('sop', 'react')),
  sop_id TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted',
    'completed', 'failed', 'cancelled', 'escalated'
  )),
  current_round INTEGER NOT NULL DEFAULT 0,
  max_rounds INTEGER NOT NULL DEFAULT 12,
  max_cost_usd REAL NOT NULL DEFAULT 1.0,
  timeout_ms INTEGER NOT NULL DEFAULT 3600000,
  durability TEXT NOT NULL DEFAULT 'async' CHECK (durability IN ('async', 'exit', 'sync')),
  credential_scope_json TEXT NOT NULL DEFAULT '[]',
  parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  forked_from_checkpoint_id TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  worker_adapter TEXT NOT NULL DEFAULT 'builtin'
    CHECK (worker_adapter IN ('builtin', 'codex', 'claude_code', 'acp', 'http_agent')),
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  dispatch_mode TEXT NOT NULL DEFAULT 'auto'
    CHECK (dispatch_mode IN ('auto', 'steer', 'queue')),
  summary_md TEXT,
  worker_id TEXT,
  worker_label TEXT,
  worker_role TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0,
  acceptance_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (acceptance_status IN (
      'unknown', 'passed', 'not_applicable', 'failed',
      'verified_pass', 'surface_only_unverified', 'env_unavailable'
    )),
  routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  agent_role TEXT NOT NULL DEFAULT 'worker'
    CHECK (agent_role IN ('worker', 'coordinator', 'verifier')),
  verification_route TEXT NOT NULL DEFAULT 'none'
    CHECK (verification_route IN (
      'none', 'surface_only', 'independent_eval',
      'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
    )),
  route_rule_id TEXT
    CHECK (route_rule_id IS NULL OR route_rule_id IN (
      'R-NONE-01', 'R-SURFACE-01', 'R-EVAL-01', 'R-EVAL-EXT-01', 'R-EVAL-FC-01',
      'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01', 'R-HUMAN-01'
    )),
  route_artifact_kind TEXT,
  route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_criterion_check_ids_json)),
  route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_reason_codes_json)),
  route_mapping_version TEXT
    CHECK (route_mapping_version IS NULL OR route_mapping_version IN (
      '2026-12-16.v1', '2026-12-17.v1', '2026-12-20.v1'
    )),
  verification_brief_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(verification_brief_json)),
  recovery_state_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(recovery_state_json)),
  route_human_checkpoint_required INTEGER NOT NULL DEFAULT 0
    CHECK (route_human_checkpoint_required IN (0, 1)),
  route_human_checkpoint_reasons_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_human_checkpoint_reasons_json)),
  brief_version INTEGER NOT NULL DEFAULT 1 CHECK (brief_version >= 1)
) STRICT;

INSERT INTO runs_clean_room_new (
  rowid, id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
  current_round, max_rounds, max_cost_usd, timeout_ms, durability, credential_scope_json,
  parent_run_id, forked_from_checkpoint_id, lease_owner, lease_expires_at, created_at,
  updated_at, completed_at, worker_adapter, acceptance_criteria_json, dispatch_mode,
  summary_md, worker_id, worker_label, worker_role, plan_version, acceptance_status,
  routine_id, goal_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
  route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
  verification_brief_json, recovery_state_json, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, brief_version
)
SELECT
  rowid, id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
  current_round, max_rounds, max_cost_usd, timeout_ms, durability, credential_scope_json,
  parent_run_id, forked_from_checkpoint_id, lease_owner, lease_expires_at, created_at,
  updated_at, completed_at, worker_adapter, acceptance_criteria_json, dispatch_mode,
  summary_md, worker_id, worker_label, worker_role, plan_version, acceptance_status,
  routine_id, goal_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
  route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
  verification_brief_json, recovery_state_json, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, brief_version
FROM runs;

DROP VIEW IF EXISTS v_active_runs;
DROP TABLE runs;
ALTER TABLE runs_clean_room_new RENAME TO runs;

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_routine ON runs(routine_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_goal ON runs(goal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_route_metrics
  ON runs(verification_route, route_rule_id, route_mapping_version, created_at);

CREATE VIEW v_active_runs AS
SELECT
  r.id AS run_id,
  r.thread_id,
  r.title,
  r.mode,
  r.worker_adapter,
  r.status,
  r.current_round,
  r.max_rounds,
  r.max_cost_usd,
  r.timeout_ms,
  r.acceptance_criteria_json,
  r.lease_owner,
  r.lease_expires_at,
  r.created_at,
  r.updated_at,
  COALESCE(s.step_count, 0) AS step_count,
  s.last_step_at,
  c.checkpoint_id AS latest_checkpoint_id,
  c.created_at AS latest_checkpoint_at
FROM runs r
LEFT JOIN (
  SELECT
    run_id,
    COUNT(*) AS step_count,
    MAX(COALESCE(finished_at, started_at)) AS last_step_at
  FROM run_steps
  GROUP BY run_id
) s ON s.run_id = r.id
LEFT JOIN run_checkpoints c ON c.checkpoint_id = (
  SELECT c2.checkpoint_id
  FROM run_checkpoints c2
  WHERE c2.run_id = r.id
  ORDER BY c2.created_at DESC, c2.step_index DESC
  LIMIT 1
)
WHERE r.status IN (
  'queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'failed'
);

-- ============================================================================
-- 2. Rebuild `run_brief_revisions` (same new route/rule/mapping CHECKs; rows preserved)
-- ============================================================================

CREATE TABLE run_brief_revisions_clean_room_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  brief_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(brief_json)),
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_criteria_json)),
  verification_route TEXT NOT NULL CHECK (verification_route IN (
    'none', 'surface_only', 'independent_eval',
    'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
  )),
  route_rule_id TEXT CHECK (route_rule_id IS NULL OR route_rule_id IN (
    'R-NONE-01', 'R-SURFACE-01', 'R-EVAL-01', 'R-EVAL-EXT-01', 'R-EVAL-FC-01',
    'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01', 'R-HUMAN-01'
  )),
  route_artifact_kind TEXT,
  route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_criterion_check_ids_json)),
  route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_reason_codes_json)),
  route_mapping_version TEXT
    CHECK (route_mapping_version IS NULL OR route_mapping_version IN (
      '2026-12-16.v1', '2026-12-17.v1', '2026-12-20.v1'
    )),
  route_human_checkpoint_required INTEGER NOT NULL DEFAULT 0
    CHECK (route_human_checkpoint_required IN (0, 1)),
  route_human_checkpoint_reasons_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_human_checkpoint_reasons_json)),
  cause TEXT NOT NULL CHECK (cause IN ('initial', 'steer', 'override')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acked_at TEXT,
  ack_note TEXT,
  UNIQUE(run_id, version)
) STRICT;

INSERT INTO run_brief_revisions_clean_room_new (
  rowid, id, run_id, version, brief_json, acceptance_criteria_json, verification_route,
  route_rule_id, route_artifact_kind, route_criterion_check_ids_json,
  route_reason_codes_json, route_mapping_version, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, cause, created_by, created_at, acked_at, ack_note
)
SELECT
  rowid, id, run_id, version, brief_json, acceptance_criteria_json, verification_route,
  route_rule_id, route_artifact_kind, route_criterion_check_ids_json,
  route_reason_codes_json, route_mapping_version, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, cause, created_by, created_at, acked_at, ack_note
FROM run_brief_revisions;

DROP TABLE run_brief_revisions;
ALTER TABLE run_brief_revisions_clean_room_new RENAME TO run_brief_revisions;

CREATE INDEX IF NOT EXISTS idx_run_brief_revisions_run_version
  ON run_brief_revisions(run_id, version DESC);

-- ============================================================================
-- 3. Rebuild `task_acceptance_state` (new counters/budget + widened failure/pause CHECKs)
-- ============================================================================

CREATE TABLE task_acceptance_state_clean_room_new (
  root_run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (repair_attempts >= 0),
  repair_cost_usd REAL NOT NULL DEFAULT 0 CHECK (repair_cost_usd >= 0),
  worker_failure_retries INTEGER NOT NULL DEFAULT 0 CHECK (worker_failure_retries >= 0),
  idempotency_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(idempotency_keys_json)),
  paused_reason TEXT CHECK (paused_reason IS NULL OR paused_reason IN (
    'billing_quota', 'env_unavailable', 'oscillation_detected', 'budget_checkpoint',
    'infra_error', 'approval_required', 'human_changes_requested'
  )),
  last_failure_class TEXT CHECK (last_failure_class IS NULL OR last_failure_class IN (
    'deliverable_defect', 'missing_artifact', 'worker_failed', 'needs_user_decision',
    'approval_required', 'verifier_unavailable', 'billing_quota', 'transient_provider',
    'env_unavailable', 'oscillation_detected', 'budget_checkpoint', 'infra_error',
    'evaluator_unavailable', 'human_changes_requested'
  )),
  infra_retries INTEGER NOT NULL DEFAULT 0 CHECK (infra_retries >= 0),
  defect_repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (defect_repair_attempts >= 0),
  human_changes_requested_count INTEGER NOT NULL DEFAULT 0
    CHECK (human_changes_requested_count >= 0),
  evaluator_budget_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(evaluator_budget_json)),
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO task_acceptance_state_clean_room_new (
  rowid, root_run_id, repair_attempts, repair_cost_usd, worker_failure_retries,
  idempotency_keys_json, paused_reason, last_failure_class, infra_retries,
  defect_repair_attempts, human_changes_requested_count, evaluator_budget_json, updated_at
)
SELECT
  rowid, root_run_id, repair_attempts, repair_cost_usd, worker_failure_retries,
  idempotency_keys_json, paused_reason, last_failure_class, 0, 0, 0, '{}', updated_at
FROM task_acceptance_state;

DROP TABLE task_acceptance_state;
ALTER TABLE task_acceptance_state_clean_room_new RENAME TO task_acceptance_state;

-- ============================================================================
-- 4. Rebuild `acceptance_decisions` (expanded action + safe_summary_key CHECKs)
-- ============================================================================

CREATE TABLE acceptance_decisions_clean_room_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL,
  verification_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'deliver', 'repair', 'retry', 'degrade', 'ask_user', 'pause_billing',
    'report_verifier_unavailable',
    'report_env_unavailable', 'pause_budget', 'human_changes_requested'
  )),
  safe_summary_key TEXT NOT NULL CHECK (safe_summary_key IN (
    'delivered', 'delivered_interactive_app', 'delivered_with_warning',
    'repaired_delivered', 'degraded_delivered', 'delivery_failed',
    'verifier_unavailable', 'billing_pause', 'needs_user_decision',
    'approval_required', 'reminder_delivered',
    'surface_only_unverified', 'env_unavailable', 'human_changes_requested',
    'budget_checkpoint'
  )),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  presentation_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
) STRICT;

INSERT INTO acceptance_decisions_clean_room_new (
  rowid, id, run_id, handoff_id, verification_id, action, safe_summary_key,
  attempt, cost_usd, presentation_text, created_at
)
SELECT
  rowid, id, run_id, handoff_id, verification_id, action, safe_summary_key,
  attempt, cost_usd, presentation_text, created_at
FROM acceptance_decisions;

DROP TABLE acceptance_decisions;
ALTER TABLE acceptance_decisions_clean_room_new RENAME TO acceptance_decisions;

CREATE INDEX IF NOT EXISTS idx_acceptance_decisions_run
  ON acceptance_decisions(run_id, created_at DESC);

-- ============================================================================
-- 5. Additive plugin trial/rollback/quarantine counters on `plugin_components`
-- ============================================================================

ALTER TABLE plugin_components ADD COLUMN previous_approved_digest TEXT;
ALTER TABLE plugin_components ADD COLUMN previous_approved_at TEXT;
ALTER TABLE plugin_components ADD COLUMN trial_status TEXT
  CHECK (trial_status IS NULL OR trial_status IN ('pending', 'passed', 'failed', 'unavailable'));
ALTER TABLE plugin_components ADD COLUMN trial_result_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(trial_result_json));
ALTER TABLE plugin_components ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0
  CHECK (consecutive_failures >= 0);

CREATE INDEX IF NOT EXISTS idx_plugin_components_trial
  ON plugin_components(component_type, trial_status, status);

-- ============================================================================
-- 6. sqlite_master / foreign_key_check assertions (fail closed inside the migration tx)
-- ============================================================================

DROP TABLE IF EXISTS temp._migration_0039_assertions;
CREATE TEMP TABLE _migration_0039_assertions (
  name TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok = 1)
);

INSERT INTO _migration_0039_assertions (name, ok) VALUES
  ('foreign_key_check', NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)),
  ('view.v_active_runs.exists', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'v_active_runs'
  )),
  ('view.v_active_runs.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('v_active_runs') ORDER BY cid
    )
  ) = 'run_id,thread_id,title,mode,worker_adapter,status,current_round,max_rounds,max_cost_usd,timeout_ms,acceptance_criteria_json,lease_owner,lease_expires_at,created_at,updated_at,step_count,last_step_at,latest_checkpoint_id,latest_checkpoint_at'),
  ('view.v_run_cost.exists', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'v_run_cost'
  )),
  ('table.runs.columns', (SELECT COUNT(*) FROM pragma_table_info('runs')) = 44),
  ('table.run_brief_revisions.columns', (
    SELECT COUNT(*) FROM pragma_table_info('run_brief_revisions')
  ) = 18),
  ('table.task_acceptance_state.columns', (
    SELECT COUNT(*) FROM pragma_table_info('task_acceptance_state')
  ) = 12),
  ('table.task_acceptance_state.new_columns', (
    SELECT COUNT(*) FROM pragma_table_info('task_acceptance_state')
    WHERE name IN (
      'infra_retries', 'defect_repair_attempts',
      'human_changes_requested_count', 'evaluator_budget_json'
    )
  ) = 4),
  ('table.acceptance_decisions.columns', (
    SELECT COUNT(*) FROM pragma_table_info('acceptance_decisions')
  ) = 10),
  ('table.plugin_components.new_columns', (
    SELECT COUNT(*) FROM pragma_table_info('plugin_components')
    WHERE name IN (
      'previous_approved_digest', 'previous_approved_at', 'trial_status',
      'trial_result_json', 'consecutive_failures'
    )
  ) = 5),
  ('index.idx_runs_status', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_status'
  )),
  ('index.idx_runs_parent', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_parent'
  )),
  ('index.idx_runs_routine', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_routine'
  )),
  ('index.idx_runs_goal', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_goal'
  )),
  ('index.idx_runs_route_metrics', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_route_metrics'
  )),
  ('index.idx_run_brief_revisions_run_version', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index'
      AND tbl_name = 'run_brief_revisions' AND name = 'idx_run_brief_revisions_run_version'
  )),
  ('index.idx_acceptance_decisions_run', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index'
      AND tbl_name = 'acceptance_decisions' AND name = 'idx_acceptance_decisions_run'
  )),
  ('index.idx_plugin_components_plugin', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index'
      AND tbl_name = 'plugin_components' AND name = 'idx_plugin_components_plugin'
  )),
  ('index.idx_plugin_components_status', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index'
      AND tbl_name = 'plugin_components' AND name = 'idx_plugin_components_status'
  )),
  ('index.idx_plugin_components_trial', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index'
      AND tbl_name = 'plugin_components' AND name = 'idx_plugin_components_trial'
  )),
  ('trigger.trg_audit_logs_no_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_audit_logs_no_update'
  )),
  ('trigger.trg_audit_logs_no_delete', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_audit_logs_no_delete'
  )),
  ('trigger.trg_thread_episodes_no_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_thread_episodes_no_update'
  )),
  ('trigger.trg_thread_episodes_no_direct_delete', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_thread_episodes_no_direct_delete'
  ));

DROP TABLE temp._migration_0039_assertions;
