-- 0006_plan_and_delivery.sql
-- Wave 2 (ADR-0021): task plans, worker attribution, and evidence linkage.
--
-- `run_plan_steps` is the user-facing checklist for a Task. The model may propose step
-- titles via `update_plan`; only Orchestrator/plan-store transitions move statuses.
-- `run_steps` remains the evidence ledger and gains a link back to its plan step.

CREATE TABLE IF NOT EXISTS run_plan_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  worker_id TEXT,
  parent_step_id TEXT,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'running', 'done', 'failed', 'blocked', 'skipped'
  )),
  acceptance_criterion TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_run_plan_steps_run_seq
  ON run_plan_steps(run_id, seq, id);

ALTER TABLE runs ADD COLUMN worker_id TEXT;
ALTER TABLE runs ADD COLUMN worker_label TEXT;
ALTER TABLE runs ADD COLUMN worker_role TEXT;
ALTER TABLE runs ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN acceptance_status TEXT NOT NULL DEFAULT 'unknown'
  CHECK (acceptance_status IN ('unknown', 'passed', 'failed', 'not_applicable'));

ALTER TABLE run_steps ADD COLUMN plan_step_id TEXT;
ALTER TABLE run_steps ADD COLUMN worker_id TEXT;
ALTER TABLE run_steps ADD COLUMN tool_name TEXT;
ALTER TABLE run_steps ADD COLUMN approval_state TEXT;
ALTER TABLE run_steps ADD COLUMN output_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_run_steps_plan_step
  ON run_steps(plan_step_id, step_index);
