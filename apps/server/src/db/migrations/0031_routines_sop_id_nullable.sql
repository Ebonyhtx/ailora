-- Ailora SQLite Forward Migration (0031_routines_sop_id_nullable.sql)
-- S1 SOP retirement (ADR-0056): routines.sop_id becomes nullable so agent routines no longer
-- store the pseudo id `sop.agent.task`. Fixed built-in flows (reminder/digest/review/triage)
-- keep their flow id. Rebuild while foreign keys are off (runs.routine_id references routines).
-- @requires-foreign-keys-off

CREATE TABLE routines_sop_nullable (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  sop_id TEXT,
  config_json TEXT NOT NULL,
  misfire_policy TEXT NOT NULL DEFAULT 'run_once' CHECK (misfire_policy IN ('skip', 'run_once')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT 'thread_main',
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  paused_by TEXT CHECK (paused_by IS NULL OR paused_by = 'goal_lifecycle'),
  resume_enabled INTEGER CHECK (resume_enabled IS NULL OR resume_enabled IN (0, 1))
) STRICT;

INSERT INTO routines_sop_nullable (
  rowid, id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
  next_run_at, last_run_at, last_status, created_at, thread_id, goal_id,
  paused_by, resume_enabled
)
SELECT
  rowid, id, title, cron_expr,
  CASE WHEN sop_id = 'sop.agent.task' THEN NULL ELSE sop_id END,
  config_json, misfire_policy, enabled,
  next_run_at, last_run_at, last_status, created_at, thread_id, goal_id,
  paused_by, resume_enabled
FROM routines;

DROP TABLE routines;
ALTER TABLE routines_sop_nullable RENAME TO routines;

CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_routines_thread ON routines(thread_id, enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_routines_goal ON routines(goal_id, created_at DESC);
