-- 0005_agent_core.sql
-- One Agent Core (ADR-0021): inline-memory personality proposals and durable task steering.
--
-- `personality_proposals` records every proposed `IDENTITY.md` / `SOUL.md` edit with the
-- base hash, the full proposed text, and a readable diff. Nothing is written to the
-- standing document until an authenticated out-of-band decision approves it.
--
-- `run_steers` is the durable steering inbox for a Task. Router signals remain the
-- transport for watch/worker events; user instructions to a Task are also appended here
-- so a restart never loses them.

CREATE TABLE IF NOT EXISTS personality_proposals (
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  doc_key TEXT NOT NULL CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md')),
  base_sha256 TEXT NOT NULL,
  proposed_content_md TEXT NOT NULL,
  diff_md TEXT NOT NULL,
  reason_md TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_personality_proposals_status
  ON personality_proposals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS run_steers (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  source_message_id TEXT,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed', 'cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_run_steers_pending
  ON run_steers(run_id, status, created_at ASC);
