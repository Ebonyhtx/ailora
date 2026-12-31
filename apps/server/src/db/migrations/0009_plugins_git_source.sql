-- 0009_plugins_git_source.sql (ADR-0122)
-- Extends plugins.source_type CHECK constraint with 'git' for agentskills.io git repository installs.
-- @requires-foreign-keys-off

CREATE TABLE plugins_new (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  source_type TEXT NOT NULL CHECK (
    source_type IN ('builtin', 'url', 'upload', 'directory', 'git', 'conversation', 'direct_mcp', 'legacy-mcp', 'legacy-skill', 'legacy')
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
