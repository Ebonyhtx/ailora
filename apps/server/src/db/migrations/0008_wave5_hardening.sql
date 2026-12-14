-- 0008_wave5_hardening.sql
-- Wave 5 (ADR-0023 + hardening): browser session matrix, live session cards, extension bridge
-- pairing, connector Allow/Ask/Deny policies, range-bound pre-approvals, MCP OAuth PKCE state,
-- message receipt provenance, and Wave 5 data backfills.

-- 1. Backfill four-file identity for databases created in the 3-file era
INSERT OR IGNORE INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
VALUES (
  'USER.md',
  '# 关于你

_这份手稿记着你是什么样的人、我们怎么相处。你可以随时提笔修改，我只会在你点头后才改它。_
',
  'ab3ff977a4cf337237eb3ce7311dd74ad8a84afca5186352fa79a221cb2a4cb0',
  1,
  'steward',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

-- 2. Backfill worker labels for historical runs
UPDATE runs
SET worker_label = COALESCE(NULLIF(worker_label, ''), NULLIF(worker_id, ''), 'Ailora')
WHERE worker_label IS NULL OR worker_label = '';

-- 3. Per-message claim provenance for Receipt Mode
ALTER TABLE messages ADD COLUMN cited_claim_ids_json TEXT NOT NULL DEFAULT '[]';

-- 4. Interaction cards gain 'browser_session' live card kind
CREATE TABLE interaction_cards_v3 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (
    card_kind IN ('question', 'form', 'approval', 'theme', 'reminder', 'browser_session')
  ),
  title TEXT,
  questions_json TEXT NOT NULL,
  answers_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'dismissed', 'expired')),
  blocks_presence INTEGER NOT NULL DEFAULT 0 CHECK (blocks_presence IN (0, 1)),
  expires_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO interaction_cards_v3 (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
) SELECT id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
  FROM interaction_cards;
DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_v3 RENAME TO interaction_cards;
CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

-- 5. Browser sessions, audit trail, extension bridge pairing and per-tab grants
CREATE TABLE IF NOT EXISTS browser_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (
    provider IN ('server-headless', 'extension-tab', 'mobile-viewer', 'local-headed')
  ),
  state TEXT NOT NULL CHECK (
    state IN ('starting', 'agent_control', 'user_takeover', 'paused', 'closed')
  ),
  pause_reason TEXT,
  url TEXT NOT NULL DEFAULT 'about:blank',
  title TEXT NOT NULL DEFAULT '',
  site TEXT NOT NULL DEFAULT '',
  allowed_domains_json TEXT NOT NULL DEFAULT '[]',
  profile_key TEXT,
  control_actor TEXT NOT NULL DEFAULT 'agent' CHECK (control_actor IN ('agent', 'user')),
  tab_id TEXT,
  lease_owner TEXT,
  card_id TEXT,
  card_message_id TEXT,
  last_screenshot_path TEXT,
  last_snapshot_json TEXT NOT NULL DEFAULT '{}',
  last_action_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_browser_sessions_active
  ON browser_sessions(state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_sessions_run
  ON browser_sessions(run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS browser_session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES browser_sessions(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK (actor IN ('agent', 'user', 'system')),
  action TEXT NOT NULL,
  url TEXT,
  ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_browser_session_events_session
  ON browser_session_events(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS browser_bridge_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS browser_tab_grants (
  id TEXT PRIMARY KEY,
  token_id TEXT REFERENCES browser_bridge_tokens(id) ON DELETE CASCADE,
  tab_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  granted_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_browser_tab_grants_token
  ON browser_tab_grants(token_id, revoked_at);

-- 6. Connector Allow / Ask / Deny policy per connector
CREATE TABLE IF NOT EXISTS connector_policies (
  connector TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('allow', 'ask', 'deny')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- 7. Range-bound pre-approvals (payment/purchase pre-approvals still require fresh once approval)
CREATE TABLE IF NOT EXISTS approval_preapprovals (
  id TEXT PRIMARY KEY,
  connector TEXT NOT NULL,
  destination TEXT NOT NULL,
  use_case TEXT NOT NULL,
  merchant TEXT,
  max_amount_usd REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  constraints_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT NOT NULL,
  granted_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (max_amount_usd IS NULL OR max_amount_usd > 0)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_approval_preapprovals_lookup
  ON approval_preapprovals(connector, destination, use_case, expires_at);

-- 8. MCP OAuth 2.1 PKCE state (single-use, bounded lifetime)
CREATE TABLE IF NOT EXISTS mcp_oauth_sessions (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  state TEXT NOT NULL UNIQUE,
  code_verifier TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource_indicator TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  token_endpoint TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  token_handle TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_sessions_server
  ON mcp_oauth_sessions(server_id, expires_at DESC);
