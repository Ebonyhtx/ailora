-- ADR-0046: session-scoped browser authorization for benign click/type actions on one site
-- within one task. Red-line send/delete/payment intents are never stored here.
CREATE TABLE IF NOT EXISTS browser_session_grants (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  site TEXT NOT NULL CHECK (length(site) > 0 AND instr(site, '*') = 0),
  action_class TEXT NOT NULL CHECK (action_class IN ('click', 'type')),
  source_approval_id TEXT,
  granted_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_session_grants_active_unique
  ON browser_session_grants(run_id, site, action_class)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_browser_session_grants_run
  ON browser_session_grants(run_id, site, action_class);
