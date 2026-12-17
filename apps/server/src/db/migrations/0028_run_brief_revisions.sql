-- ADR-0052: brief versioning and steer acceptance sync.
-- Adds runs.brief_version (existing rows are version 1) and immutable run_brief_revisions
-- snapshots carrying structured brief, acceptance criteria, route decision and worker ack state.

ALTER TABLE runs ADD COLUMN brief_version INTEGER NOT NULL DEFAULT 1 CHECK (brief_version >= 1);

CREATE TABLE run_brief_revisions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  brief_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(brief_json)),
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_criteria_json)),
  verification_route TEXT NOT NULL CHECK (verification_route IN (
    'none', 'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
  )),
  route_rule_id TEXT CHECK (route_rule_id IS NULL OR route_rule_id IN (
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

CREATE INDEX IF NOT EXISTS idx_run_brief_revisions_run_version
  ON run_brief_revisions(run_id, version DESC);

INSERT OR IGNORE INTO run_brief_revisions (
  id, run_id, version, brief_json, acceptance_criteria_json, verification_route, route_rule_id,
  route_artifact_kind, route_criterion_check_ids_json, route_reason_codes_json,
  route_mapping_version, route_human_checkpoint_required,
  route_human_checkpoint_reasons_json, cause, created_by, created_at, acked_at, ack_note
)
SELECT
  'rbr_backfill_' || r.id, r.id, 1, r.verification_brief_json, r.acceptance_criteria_json,
  r.verification_route, r.route_rule_id, r.route_artifact_kind,
  r.route_criterion_check_ids_json, r.route_reason_codes_json, r.route_mapping_version,
  r.route_human_checkpoint_required, r.route_human_checkpoint_reasons_json,
  'initial', 'system:migration', r.created_at, NULL, NULL
FROM runs r;
