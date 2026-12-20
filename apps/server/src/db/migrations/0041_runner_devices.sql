-- @requires-foreign-keys-off
-- Ailora SQLite Forward Migration (0041_runner_devices.sql)
-- ADR-0071 (Phase 5): external Worker runtime + outbound ailora-runner.
--
-- Notes:
-- 1) Adds outbound runner pairing tables (`runner_devices`, `runner_pairing_codes`) and
--    rebuilds `runs` to extend `worker_adapter` CHECK with 'a2a' and add nullable
--    `runner_device_id` (`REFERENCES runner_devices(id) ON DELETE SET NULL`).
--    Historical worker_adapter values (`builtin`, `codex`, `claude_code`, `acp`,
--    `http_agent`) stay readable and unchanged; historical rows get runner_device_id NULL.
-- 2) `runs` is rebuilt with rowids, all 45 existing columns/defaults/CHECKs and all rows
--    preserved; the new column is appended at the end (`goal_base_rev` order untouched).
--    Foreign keys are disabled outside the migration transaction by
--    `@requires-foreign-keys-off`; migrate.ts runs `PRAGMA foreign_key_check` inside the
--    same transaction and restores FK enforcement after.
-- 3) `v_active_runs` is explicitly dropped before dropping `runs` and recreated with the
--    exact 19-column shape from 0039/0040; all five existing `runs` indexes are recreated,
--    plus `idx_runs_runner_device`. `v_run_cost` and dependent child tables/triggers remain
--    intact and are asserted below.
-- 4) `runner_permission_requests` is intentionally NOT added: durable ACP/A2A permission
--    requests reuse existing `human_checkpoints` + out-of-band `approvals` persistence so a
--    single decision ledger and `main` presentation path remain authoritative.
-- 5) Backup/restore/Day-0 contract (implemented in Phase 5 application code, not by SQL):
--    - Backup snapshots DO NOT include `runner_devices` (notably `token_hash`) or
--      `runner_pairing_codes` (notably `code_hash`).
--    - Restore clears existing `runner_devices`/`runner_pairing_codes` and forces every
--      ailora-runner to re-pair with a new one-time code; all old device tokens become
--      invalid. Before deleting `runner_devices`, restore MUST run
--      `UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL`
--      (explicit ordering even though the FK is ON DELETE SET NULL).
--    - Day-0 reset performs the same `UPDATE runs SET runner_device_id = NULL` before
--      deleting `runner_devices` and `runner_pairing_codes`.
-- 6) `ailora-runner` is a separate outbound-only process and the 19th boundary element
--    (`services/ailora-runner/src/**`, allow `['ailora-runner', 'protocol']`); it imports
--    no server implementation and never opens an inbound port. Server/worker code consumes
--    only `@ailora/protocol` runner/A2A schemas; the legacy `external-adapters.ts` is
--    retained for historical Run metadata display only (no second ACP runtime).
-- 7) TEMP assertion rows use NOT NULL + CHECK(ok = 1); any missing table/column/view/index/
--    trigger/FK or preserved-row failure rolls back the whole migration. TEMP tables are
--    dropped before commit and never enter the durable schema.

-- ============================================================================
-- 0. Snapshot durable run rows for assertions
-- ============================================================================

DROP TABLE IF EXISTS temp._migration_0041_before;
CREATE TEMP TABLE _migration_0041_before AS
SELECT
  (SELECT COUNT(*) FROM runs) AS run_count,
  (SELECT COALESCE(SUM(rowid), 0) FROM runs) AS run_rowid_sum;

-- ============================================================================
-- 1. Outbound runner device + one-time pairing code tables
-- ============================================================================

CREATE TABLE runner_devices (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 200),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) >= 32),
  profiles_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(profiles_json) AND json_type(profiles_json) = 'array'),
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(allowed_workspaces_json) AND json_type(allowed_workspaces_json) = 'array'),
  capabilities_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(capabilities_json) AND json_type(capabilities_json) = 'object'),
  paired_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_runner_devices_active
  ON runner_devices(revoked_at, last_seen_at);

CREATE TABLE runner_pairing_codes (
  code_hash TEXT PRIMARY KEY CHECK (length(code_hash) >= 32),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_by_device_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_runner_pairing_codes_expiry
  ON runner_pairing_codes(expires_at);

-- ============================================================================
-- 2. Rebuild `runs` (worker_adapter adds 'a2a'; runner_device_id appended)
-- ============================================================================

CREATE TABLE runs_runner_devices_new (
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
    CHECK (worker_adapter IN ('builtin', 'codex', 'claude_code', 'acp', 'http_agent', 'a2a')),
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
  brief_version INTEGER NOT NULL DEFAULT 1 CHECK (brief_version >= 1),
  goal_base_rev INTEGER CHECK (goal_base_rev IS NULL OR goal_base_rev >= 0),
  runner_device_id TEXT REFERENCES runner_devices(id) ON DELETE SET NULL
) STRICT;

INSERT INTO runs_runner_devices_new (
  rowid, id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
  current_round, max_rounds, max_cost_usd, timeout_ms, durability, credential_scope_json,
  parent_run_id, forked_from_checkpoint_id, lease_owner, lease_expires_at, created_at,
  updated_at, completed_at, worker_adapter, acceptance_criteria_json, dispatch_mode,
  summary_md, worker_id, worker_label, worker_role, plan_version, acceptance_status,
  routine_id, goal_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
  route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
  verification_brief_json, recovery_state_json, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, brief_version, goal_base_rev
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
  route_human_checkpoint_reasons_json, brief_version, goal_base_rev
FROM runs;

DROP VIEW IF EXISTS v_active_runs;
DROP TABLE runs;
ALTER TABLE runs_runner_devices_new RENAME TO runs;

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_routine ON runs(routine_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_goal ON runs(goal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_route_metrics
  ON runs(verification_route, route_rule_id, route_mapping_version, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_runner_device
  ON runs(runner_device_id, created_at DESC);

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
-- 3. sqlite_master / foreign_key_check assertions (fail closed in migration tx)
-- ============================================================================

DROP TABLE IF EXISTS temp._migration_0041_assertions;
CREATE TEMP TABLE _migration_0041_assertions (
  name TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok = 1)
);

INSERT INTO _migration_0041_assertions (name, ok) VALUES
  ('foreign_key_check', NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)),
  ('runs.rows_preserved', (SELECT COUNT(*) FROM runs) = (SELECT run_count FROM temp._migration_0041_before)),
  ('runs.rowid_sum_preserved', (SELECT COALESCE(SUM(rowid), 0) FROM runs) = (SELECT run_rowid_sum FROM temp._migration_0041_before)),
  ('runs.columns_count', (SELECT COUNT(*) FROM pragma_table_info('runs')) = 46),
  ('runs.worker_adapter_check_a2a', instr((
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'
  ), '''a2a''') > 0),
  ('runs.worker_adapter_check_legacy', instr((
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'
  ), '''http_agent''') > 0),
  ('runs.runner_device_id_column', EXISTS (
    SELECT 1 FROM pragma_table_info('runs')
    WHERE name = 'runner_device_id' AND "notnull" = 0
  )),
  ('runs.runner_device_fk', EXISTS (
    SELECT 1 FROM pragma_foreign_key_list('runs')
    WHERE "from" = 'runner_device_id' AND "table" = 'runner_devices'
      AND on_delete = 'SET NULL'
  )),
  ('runs.goal_base_rev_preserved', EXISTS (
    SELECT 1 FROM pragma_table_info('runs')
    WHERE name = 'goal_base_rev' AND "notnull" = 0
  )),
  ('runner_devices.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('runner_devices') ORDER BY cid
    )
  ) = 'id,display_name,token_hash,profiles_json,allowed_workspaces_json,capabilities_json,paired_at,last_seen_at,revoked_at,created_at'),
  ('runner_pairing_codes.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('runner_pairing_codes') ORDER BY cid
    )
  ) = 'code_hash,expires_at,used_at,created_by_device_id,created_at'),
  ('index.runner_devices.token_hash_unique', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'runner_devices' AND name = 'sqlite_autoindex_runner_devices_1'
  ) OR EXISTS (
    SELECT 1 FROM pragma_index_list('runner_devices')
    WHERE name = 'sqlite_autoindex_runner_devices_1' AND "unique" = 1
  )),
  ('index.idx_runner_devices_active', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'runner_devices' AND name = 'idx_runner_devices_active'
  )),
  ('index.idx_runner_pairing_codes_expiry', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'runner_pairing_codes' AND name = 'idx_runner_pairing_codes_expiry'
  )),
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
  ('index.idx_runs_runner_device', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND name = 'idx_runs_runner_device'
  )),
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

DROP TABLE temp._migration_0041_assertions;
DROP TABLE temp._migration_0041_before;
