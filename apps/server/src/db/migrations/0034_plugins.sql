-- Ailora SQLite Forward Migration (0034_plugins.sql)
-- @requires-foreign-keys-off
-- ADR-0062: Agent Plugins 1.0.0 unified packaging layer (skills + MCP components).
-- ADR-0063: durable MCP elicitation approval context bound to a single tool invocation.

CREATE TABLE IF NOT EXISTS plugins (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  source_type TEXT NOT NULL CHECK (
    source_type IN ('builtin', 'url', 'upload', 'directory', 'conversation', 'legacy-mcp', 'legacy-skill', 'legacy')
  ),
  source_ref TEXT,
  archive_sha256 TEXT,
  manifest_sha256 TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'ready' CHECK (
    status IN ('ready', 'needs_approval', 'disabled', 'invalid', 'unsupported', 'quarantined', 'unavailable', 'error')
  ),
  error_json TEXT NOT NULL DEFAULT '{}',
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS plugin_components (
  plugin_name TEXT NOT NULL REFERENCES plugins(name) ON DELETE CASCADE,
  component_type TEXT NOT NULL CHECK (component_type IN ('skill', 'mcp', 'unsupported')),
  component_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  display_name TEXT NOT NULL,
  digest TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  status TEXT NOT NULL CHECK (
    status IN ('ready', 'needs_approval', 'disabled', 'invalid', 'unsupported', 'quarantined', 'unavailable')
  ),
  config_json TEXT NOT NULL DEFAULT '{}',
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  egress_domains_json TEXT NOT NULL DEFAULT '[]',
  vetting_status TEXT CHECK (vetting_status IS NULL OR vetting_status IN ('verified', 'untrusted_quarantined')),
  quarantine_reason TEXT,
  approval_state TEXT NOT NULL DEFAULT 'not_required' CHECK (
    approval_state IN ('not_required', 'pending', 'approved', 'revoked')
  ),
  approved_digest TEXT,
  approval_id TEXT,
  approved_at TEXT,
  error_json TEXT NOT NULL DEFAULT '{}',
  usage_count INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  score REAL NOT NULL DEFAULT 1.0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_name, component_type, component_key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_plugin_components_plugin
  ON plugin_components(plugin_name, component_type, component_key);
CREATE INDEX IF NOT EXISTS idx_plugin_components_status
  ON plugin_components(component_type, status, enabled);

CREATE TABLE IF NOT EXISTS approval_elicitation_context (
  approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
  plugin_name TEXT NOT NULL,
  component_key TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  elicitation_fingerprint TEXT NOT NULL,
  mode TEXT,
  url TEXT,
  requested_schema_json TEXT NOT NULL DEFAULT '{}',
  message TEXT NOT NULL,
  content_handle TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_approval_elicitation_lookup
  ON approval_elicitation_context(plugin_name, component_key, tool_name, elicitation_fingerprint, consumed_at);

-- Rebuild interaction_cards to admit plugin setup / component approval slips.
CREATE TABLE interaction_cards_v6 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (
    card_kind IN (
      'question', 'form', 'approval', 'theme', 'reminder',
      'browser_session', 'proposal', 'routine_setup',
      'plugin_setup', 'plugin_component_approval'
    )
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
INSERT INTO interaction_cards_v6 (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
) SELECT id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
  FROM interaction_cards;
DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_v6 RENAME TO interaction_cards;
CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

-- MCP OAuth sessions now bind to plugin components (server_id = component key), so the
-- legacy FK to the archived mcp_servers table is removed.
CREATE TABLE mcp_oauth_sessions_v2 (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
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
INSERT INTO mcp_oauth_sessions_v2 (
  id, server_id, state, code_verifier, code_challenge, resource_indicator,
  redirect_uri, token_endpoint, scopes_json, token_handle, expires_at,
  consumed_at, created_at
) SELECT id, server_id, state, code_verifier, code_challenge, resource_indicator,
  redirect_uri, token_endpoint, scopes_json, token_handle, expires_at,
  consumed_at, created_at FROM mcp_oauth_sessions;
DROP TABLE mcp_oauth_sessions;
ALTER TABLE mcp_oauth_sessions_v2 RENAME TO mcp_oauth_sessions;
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_sessions_server
  ON mcp_oauth_sessions(server_id, expires_at DESC);
