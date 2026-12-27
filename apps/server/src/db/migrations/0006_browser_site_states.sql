-- 0006_browser_site_states.sql (ADR-0065 / ADR-0104)
-- Stores non-secret per-origin login-state metadata; serialized Playwright storageState payloads
-- live strictly encrypted inside SealedVault under the isolated `browser` namespace (`cred://browser_state_*`).

CREATE TABLE browser_site_states (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL UNIQUE,
  site_label TEXT NOT NULL,
  vault_handle TEXT NOT NULL UNIQUE,
  cookie_count INTEGER NOT NULL DEFAULT 0 CHECK (cookie_count >= 0),
  expires_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_browser_site_states_updated
  ON browser_site_states(updated_at DESC, id DESC);
