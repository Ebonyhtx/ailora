-- 0011_plugin_components_unified_types.sql (ADR-0124 WS2)
-- Widens plugin_components.component_type CHECK constraint to ('skill', 'mcp', 'agent', 'hook', 'unsupported')
-- for 2026 unified .claude-plugin/plugin.json packages while preserving all existing rows, foreign keys, and indexes.
-- @requires-foreign-keys-off

CREATE TABLE plugin_components_new (
  plugin_name TEXT NOT NULL REFERENCES plugins(name) ON DELETE CASCADE,
  component_type TEXT NOT NULL CHECK (component_type IN ('skill', 'mcp', 'agent', 'hook', 'unsupported')),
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
  previous_approved_digest TEXT,
  previous_approved_at TEXT,
  trial_status TEXT
    CHECK (trial_status IS NULL OR trial_status IN ('pending', 'passed', 'failed', 'unavailable')),
  trial_result_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(trial_result_json)),
  consecutive_failures INTEGER NOT NULL DEFAULT 0
    CHECK (consecutive_failures >= 0),
  PRIMARY KEY (plugin_name, component_type, component_key)
) STRICT;

INSERT INTO plugin_components_new (
  plugin_name, component_type, component_key, source_path, display_name, digest,
  enabled, status, config_json, allowed_tools_json, egress_domains_json,
  vetting_status, quarantine_reason, approval_state, approved_digest, approval_id,
  approved_at, error_json, usage_count, success_count, failure_count, score,
  last_used_at, created_at, updated_at, previous_approved_digest, previous_approved_at,
  trial_status, trial_result_json, consecutive_failures
)
SELECT
  plugin_name, component_type, component_key, source_path, display_name, digest,
  enabled, status, config_json, allowed_tools_json, egress_domains_json,
  vetting_status, quarantine_reason, approval_state, approved_digest, approval_id,
  approved_at, error_json, usage_count, success_count, failure_count, score,
  last_used_at, created_at, updated_at, previous_approved_digest, previous_approved_at,
  trial_status, trial_result_json, consecutive_failures
FROM plugin_components;

DROP TABLE plugin_components;
ALTER TABLE plugin_components_new RENAME TO plugin_components;

CREATE INDEX idx_plugin_components_plugin
  ON plugin_components(plugin_name, component_type, component_key);

CREATE INDEX idx_plugin_components_status
  ON plugin_components(component_type, status, enabled);

CREATE INDEX idx_plugin_components_trial
  ON plugin_components(component_type, trial_status, status);
