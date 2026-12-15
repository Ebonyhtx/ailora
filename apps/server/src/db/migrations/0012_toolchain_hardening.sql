-- 0012_toolchain_hardening.sql
-- ADR-0034: unified toolchain hardening, 1:N app boards, persistent sandbox jobs,
-- workspace snapshots, session-owned goals/routines and plan dependency metadata.

-- 1. Boards become a keyed 1:N delivery surface per run while legacy unkeyed boards
--    keep in-place semantics via deliverable_key='app'.
ALTER TABLE boards ADD COLUMN source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL;
ALTER TABLE boards ADD COLUMN deliverable_key TEXT NOT NULL DEFAULT 'app';
UPDATE boards
SET source_run_id = CAST(json_extract(config_json, '$.source_run_id') AS TEXT)
WHERE source_run_id IS NULL
  AND json_extract(config_json, '$.source_run_id') IS NOT NULL;
UPDATE boards
SET deliverable_key = 'legacy-' || id
WHERE source_run_id IS NOT NULL
  AND rowid NOT IN (
    SELECT MIN(rowid) FROM boards WHERE source_run_id IS NOT NULL GROUP BY source_run_id
  );
CREATE UNIQUE INDEX IF NOT EXISTS idx_boards_run_deliverable
  ON boards(source_run_id, deliverable_key)
  WHERE source_run_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_boards_source_run ON boards(source_run_id, updated_at DESC);

-- 2. Goals and routines belong to their originating conversation thread.
ALTER TABLE goals ADD COLUMN thread_id TEXT NOT NULL DEFAULT 'thread_main';
ALTER TABLE routines ADD COLUMN thread_id TEXT NOT NULL DEFAULT 'thread_main';
CREATE INDEX IF NOT EXISTS idx_goals_thread ON goals(thread_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_routines_thread ON routines(thread_id, enabled, next_run_at);

-- 3. Persistent sandbox jobs (background shell sessions) with durable metadata.
CREATE TABLE IF NOT EXISTS sandbox_jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT,
  broker_job_id TEXT NOT NULL UNIQUE,
  container_name TEXT,
  command_json TEXT NOT NULL,
  workspace_subdir TEXT NOT NULL,
  approval_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'exited', 'killed', 'failed')),
  exit_code INTEGER,
  output TEXT NOT NULL DEFAULT '',
  output_bytes INTEGER NOT NULL DEFAULT 0,
  output_truncated INTEGER NOT NULL DEFAULT 0 CHECK (output_truncated IN (0, 1)),
  ports_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  last_polled_at TEXT,
  ended_at TEXT,
  expires_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_run ON sandbox_jobs(run_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_status ON sandbox_jobs(status, last_polled_at DESC);

-- 4. Workspace snapshot metadata (payload files live under tasks/<run-id>/.snapshots/).
CREATE TABLE IF NOT EXISTS workspace_snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_workspace_snapshots_run
  ON workspace_snapshots(run_id, created_at DESC);

-- 5. Plan steps bind to child tasks, artifacts, dependencies and parallel groups.
ALTER TABLE run_plan_steps ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE run_plan_steps ADD COLUMN owner_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL;
ALTER TABLE run_plan_steps ADD COLUMN artifact_refs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE run_plan_steps ADD COLUMN parallel_group TEXT;
