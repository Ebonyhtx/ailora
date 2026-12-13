-- 0003_footprint_step_details.sql
-- Rich step markdown detail & sub-agent footprint timeline support (ADR-0018)

ALTER TABLE run_steps ADD COLUMN detail_md TEXT;
ALTER TABLE run_steps ADD COLUMN meta_json TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id, created_at);
