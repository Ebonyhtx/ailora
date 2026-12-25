-- 0002_direct_mcp_and_trust.sql (ADR-0093)
-- Extends autonomy_grants.kind with 'mcp_tool' and plugins.source_type with 'direct_mcp'.
-- @requires-foreign-keys-off

CREATE TABLE autonomy_grants_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('project','email_recipient','site','read_source','package_set','mcp_tool')),
  scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
  constraints_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(constraints_json)),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('routine_setup','approval_remember','legacy_migration')),
  source_ref TEXT,
  created_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  max_actions INTEGER CHECK (max_actions IS NULL OR max_actions > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  last_used_at TEXT,
  revoked_at TEXT,
  revoked_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL
) STRICT;

INSERT INTO autonomy_grants_new (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
FROM autonomy_grants;

DROP TABLE autonomy_grants;
ALTER TABLE autonomy_grants_new RENAME TO autonomy_grants;

CREATE INDEX idx_autonomy_grants_active
  ON autonomy_grants(kind, revoked_at, expires_at);

CREATE TABLE plugins_new (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  source_type TEXT NOT NULL CHECK (
    source_type IN ('builtin', 'url', 'upload', 'directory', 'conversation', 'direct_mcp', 'legacy-mcp', 'legacy-skill', 'legacy')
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

INSERT INTO plugins_new (
  name, display_name, description, version, source_type, source_ref,
  archive_sha256, manifest_sha256, enabled, status, error_json,
  installed_at, updated_at
)
SELECT
  name, display_name, description, version, source_type, source_ref,
  archive_sha256, manifest_sha256, enabled, status, error_json,
  installed_at, updated_at
FROM plugins;

DROP TABLE plugins;
ALTER TABLE plugins_new RENAME TO plugins;
