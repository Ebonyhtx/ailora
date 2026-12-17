-- @requires-foreign-keys-off
-- ADR-0050 / ADR-0051: add the `awaiting_user` run status for non-expiring human checkpoints,
-- reserve the `human_checkpoint` verification route/rule/mapping version, and persist the
-- human-checkpoint routing flags. Rebuilds runs following the 0020 FK-off pattern while
-- preserving rowid, every existing column (including recovery_state_json), indexes and
-- v_active_runs.

CREATE TABLE runs_awaiting_user_new (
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
    CHECK (acceptance_status IN ('unknown', 'passed', 'failed', 'not_applicable')),
  routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  agent_role TEXT NOT NULL DEFAULT 'worker'
    CHECK (agent_role IN ('worker', 'coordinator', 'verifier')),
  verification_route TEXT NOT NULL DEFAULT 'none'
    CHECK (verification_route IN (
      'none', 'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
    )),
  route_rule_id TEXT
    CHECK (route_rule_id IS NULL OR route_rule_id IN (
      'R-NONE-01', 'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01',
      'R-HUMAN-01'
    )),
  route_artifact_kind TEXT,
  route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_criterion_check_ids_json)),
  route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_reason_codes_json)),
  route_mapping_version TEXT
    CHECK (route_mapping_version IS NULL OR route_mapping_version IN (
      '2026-12-16.v1', '2026-12-17.v1'
    )),
  verification_brief_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(verification_brief_json)),
  recovery_state_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(recovery_state_json)),
  route_human_checkpoint_required INTEGER NOT NULL DEFAULT 0
    CHECK (route_human_checkpoint_required IN (0, 1)),
  route_human_checkpoint_reasons_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_human_checkpoint_reasons_json))
) STRICT;

INSERT INTO runs_awaiting_user_new (
  rowid, id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
  current_round, max_rounds, max_cost_usd, timeout_ms, durability, credential_scope_json,
  parent_run_id, forked_from_checkpoint_id, lease_owner, lease_expires_at, created_at,
  updated_at, completed_at, worker_adapter, acceptance_criteria_json, dispatch_mode,
  summary_md, worker_id, worker_label, worker_role, plan_version, acceptance_status,
  routine_id, goal_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
  route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
  verification_brief_json, recovery_state_json
)
SELECT
  rowid, id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
  current_round, max_rounds, max_cost_usd, timeout_ms, durability, credential_scope_json,
  parent_run_id, forked_from_checkpoint_id, lease_owner, lease_expires_at, created_at,
  updated_at, completed_at, worker_adapter, acceptance_criteria_json, dispatch_mode,
  summary_md, worker_id, worker_label, worker_role, plan_version, acceptance_status,
  routine_id, goal_id, agent_role, verification_route, route_rule_id, route_artifact_kind,
  route_criterion_check_ids_json, route_reason_codes_json, route_mapping_version,
  verification_brief_json, recovery_state_json
FROM runs;

DROP VIEW IF EXISTS v_active_runs;
DROP TABLE runs;
ALTER TABLE runs_awaiting_user_new RENAME TO runs;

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
