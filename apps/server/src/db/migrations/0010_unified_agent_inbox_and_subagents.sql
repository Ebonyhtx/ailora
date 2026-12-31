-- 0010_unified_agent_inbox_and_subagents.sql (ADR-0123)
-- Adds STRICT thread_inbox (async main-thread inbox), STRICT agent_messages (persistent
-- bidirectional main <-> subagent messaging), and nullable subagent metadata columns on runs
-- while preserving 100% read-only compatibility for existing production runs (including verifier).
-- @verify-foreign-keys

CREATE TABLE thread_inbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('user_message', 'subagent_message', 'routine_event')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'processed', 'failed')),
  sender_role TEXT NOT NULL CHECK (sender_role IN ('user', 'subagent', 'routine', 'system')),
  sender_id TEXT,
  source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  dedupe_key TEXT,
  client_message_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  priority INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  claimed_by TEXT,
  claimed_at TEXT,
  created_at TEXT NOT NULL,
  processed_at TEXT,
  error TEXT
) STRICT;

CREATE INDEX idx_thread_inbox_pending
  ON thread_inbox(thread_id, status, priority DESC, created_at ASC);

CREATE INDEX idx_thread_inbox_status
  ON thread_inbox(status, created_at ASC);

CREATE UNIQUE INDEX idx_thread_inbox_dedupe
  ON thread_inbox(thread_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE UNIQUE INDEX idx_thread_inbox_client_message
  ON thread_inbox(thread_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

CREATE INDEX idx_thread_inbox_source_run
  ON thread_inbox(source_run_id)
  WHERE source_run_id IS NOT NULL;

CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  from_role TEXT NOT NULL CHECK (from_role IN ('main', 'subagent')),
  from_agent_id TEXT NOT NULL,
  to_role TEXT NOT NULL CHECK (to_role IN ('main', 'subagent')),
  to_agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('instruction', 'progress', 'question', 'done', 'error')),
  content TEXT NOT NULL,
  deliverables_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(deliverables_json)),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;

CREATE INDEX idx_agent_messages_run
  ON agent_messages(run_id, created_at ASC);

CREATE INDEX idx_agent_messages_undelivered
  ON agent_messages(run_id, to_role, created_at ASC)
  WHERE delivered_at IS NULL;

CREATE INDEX idx_agent_messages_thread
  ON agent_messages(thread_id, created_at DESC);

ALTER TABLE runs ADD COLUMN template TEXT
  CHECK (template IS NULL OR (length(template) >= 1 AND length(template) <= 48));

ALTER TABLE runs ADD COLUMN lane TEXT NOT NULL DEFAULT 'interactive'
  CHECK (lane IN ('interactive', 'cron'));

ALTER TABLE runs ADD COLUMN context_mode TEXT
  CHECK (context_mode IS NULL OR context_mode IN ('fresh', 'fork'));

ALTER TABLE runs ADD COLUMN workspace_cwd TEXT;

ALTER TABLE runs ADD COLUMN isolation TEXT
  CHECK (isolation IS NULL OR isolation IN ('shared', 'git_worktree'));

ALTER TABLE runs ADD COLUMN subagent_name TEXT;

CREATE INDEX idx_runs_thread_active_subagents
  ON runs(thread_id, status, created_at DESC);

CREATE INDEX idx_runs_lane_active
  ON runs(lane, status, thread_id, created_at DESC);
