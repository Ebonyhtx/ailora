-- ADR-0041/ADR-0042 Phase 2: structured handoffs, graded verification, acceptance decisions,
-- route decisions and task-level retry/cost state. Forward-only; legacy rows stay readable.

-- 1. Route decision columns on runs (server-derived from the structured brief)
ALTER TABLE runs
  ADD COLUMN verification_route TEXT NOT NULL DEFAULT 'none'
  CHECK (verification_route IN ('none', 'check_only', 'check_plus_verifier', 'external_commitment'));
ALTER TABLE runs
  ADD COLUMN route_rule_id TEXT
  CHECK (route_rule_id IS NULL OR route_rule_id IN (
    'R-NONE-01', 'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01'
  ));
ALTER TABLE runs ADD COLUMN route_artifact_kind TEXT;
ALTER TABLE runs
  ADD COLUMN route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(route_criterion_check_ids_json));
ALTER TABLE runs
  ADD COLUMN route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(route_reason_codes_json));
ALTER TABLE runs
  ADD COLUMN route_mapping_version TEXT
  CHECK (route_mapping_version IS NULL OR route_mapping_version = '2026-12-16.v1');
ALTER TABLE runs
  ADD COLUMN verification_brief_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(verification_brief_json));

CREATE INDEX IF NOT EXISTS idx_runs_route_metrics
  ON runs(verification_route, route_rule_id, route_mapping_version, created_at);

-- 2. Structured SubagentHandoff stored alongside the delivery envelope. Legacy rows have an
-- empty structured_json and are projected read-only; new writes populate the structured record.
ALTER TABLE run_handoffs ADD COLUMN structured_json TEXT NOT NULL DEFAULT '';

-- 3. Read-only verifier decisions
CREATE TABLE IF NOT EXISTS verification_decisions (
  verification_id TEXT PRIMARY KEY CHECK (length(verification_id) > 0),
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL CHECK (length(handoff_id) > 0),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'needs_fix', 'reject', 'unavailable')),
  reasons_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons_json)),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs_json)),
  required_changes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_changes_json)),
  checked_at TEXT NOT NULL,
  verifier_profile TEXT NOT NULL DEFAULT 'verifier' CHECK (length(verifier_profile) > 0),
  verifier_run_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_verification_decisions_run
  ON verification_decisions(run_id, created_at DESC);

-- 4. Dispatcher/main acceptance decisions (frozen action union)
CREATE TABLE IF NOT EXISTS acceptance_decisions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL,
  verification_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'deliver', 'repair', 'retry', 'degrade', 'ask_user', 'pause_billing',
    'report_verifier_unavailable'
  )),
  safe_summary_key TEXT NOT NULL CHECK (safe_summary_key IN (
    'delivered', 'delivered_interactive_app', 'delivered_with_warning',
    'repaired_delivered', 'degraded_delivered', 'delivery_failed',
    'verifier_unavailable', 'billing_pause', 'needs_user_decision',
    'approval_required', 'reminder_delivered'
  )),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  presentation_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_acceptance_decisions_run
  ON acceptance_decisions(run_id, created_at DESC);

-- 5. Task/subtree-level retry and cumulative retry-cost state
CREATE TABLE IF NOT EXISTS task_acceptance_state (
  root_run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (repair_attempts BETWEEN 0 AND 2),
  repair_cost_usd REAL NOT NULL DEFAULT 0 CHECK (repair_cost_usd >= 0),
  worker_failure_retries INTEGER NOT NULL DEFAULT 0 CHECK (worker_failure_retries BETWEEN 0 AND 1),
  idempotency_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(idempotency_keys_json)),
  paused_reason TEXT CHECK (paused_reason IS NULL OR paused_reason IN ('billing_quota')),
  last_failure_class TEXT CHECK (last_failure_class IS NULL OR last_failure_class IN (
    'deliverable_defect', 'missing_artifact', 'worker_failed', 'needs_user_decision',
    'approval_required', 'verifier_unavailable', 'billing_quota', 'transient_provider'
  )),
  updated_at TEXT NOT NULL
) STRICT;
