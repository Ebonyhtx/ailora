-- Capability-scoped grants (ADR-0037): revocable, deduplicated permissions remembered from
-- an explicit "allow this scope from now on" decision. Payments, permanent deletes, and
-- external sends are never stored here.
CREATE TABLE IF NOT EXISTS capability_grants (
  id TEXT PRIMARY KEY,
  connector TEXT NOT NULL,
  destination TEXT NOT NULL,
  use_case TEXT NOT NULL,
  source_approval_id TEXT,
  granted_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  last_used_at TEXT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_grants_active_unique
  ON capability_grants(connector, destination, use_case)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_capability_grants_active
  ON capability_grants(revoked_at, connector, destination, use_case);
