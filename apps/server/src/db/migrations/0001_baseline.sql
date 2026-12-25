-- =============================================================================
-- Ailora Canonical Baseline Schema (ADR-0091)
-- =============================================================================
-- Squashed from 46 historical migrations (0001..0047) with 10 dead/retired
-- tables purged: registry_pins, skills, compat_cutover, legacy_data_archive,
-- legacy_run_handoffs_archive, mcp_servers, skill_registry, thread_summaries,
-- messages_fts, claims_fts.
--
-- Contains 66 core tables + 4 FTS5 virtual tables,
-- 2 views, 87 indexes, and 29 triggers.
-- All tables are ordered topologically by foreign key except the mutual
-- approvals <-> human_checkpoints cycle; runs cleanly with
-- PRAGMA foreign_keys = ON and @verify-foreign-keys.
-- @verify-foreign-keys
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Core Tables (66)
-- -----------------------------------------------------------------------------
CREATE TABLE action_receipts (
  receipt_id TEXT PRIMARY KEY CHECK (length(receipt_id) > 0),
  turn_id TEXT NOT NULL CHECK (length(turn_id) > 0),
  thread_id TEXT NOT NULL CHECK (length(thread_id) > 0),
  tool_name TEXT NOT NULL CHECK (length(tool_name) > 0),
  tool_call_id TEXT NOT NULL CHECK (length(tool_call_id) > 0),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'awaiting_approval')),
  effect_kind TEXT NOT NULL CHECK (effect_kind IN (
    'preference_updated', 'companion_renamed', 'memory_tidied',
    'personality_proposed', 'commitment_set', 'watch_updated',
    'task_delegated', 'run_reply_ready', 'other'
  )),
  target_ref TEXT,
  safe_summary_key TEXT NOT NULL CHECK (length(safe_summary_key) > 0),
  run_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE app_kv (
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('board', 'goal')),
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 128 AND instr(key, char(0)) = 0),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  data_class TEXT NOT NULL DEFAULT 'user_data'
    CHECK (data_class IN ('user_data', 'telemetry_snapshot', 'cache')),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, key)
) STRICT;

CREATE TABLE "attention_queue" (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'digest', 'run_alert')),
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  urgency REAL NOT NULL DEFAULT 0.5,
  actionability REAL NOT NULL DEFAULT 0.5,
  surface_target TEXT NOT NULL CHECK (surface_target IN ('capsule', 'digest', 'goals', 'archive')),
  expires_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  dedupe_key TEXT,
  suppressed_reason TEXT
) STRICT;

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  actor TEXT NOT NULL,
  plane TEXT NOT NULL,
  action TEXT NOT NULL,
  target_ref TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE TABLE browser_bridge_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE browser_tab_grants (
  id TEXT PRIMARY KEY,
  token_id TEXT REFERENCES browser_bridge_tokens(id) ON DELETE CASCADE,
  tab_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  granted_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE TABLE claims (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL CHECK (topic IN ('preference', 'fact', 'person', 'group', 'rule', 'project')),
  tier TEXT NOT NULL CHECK (tier IN ('core', 'archival', 'pending')),
  text TEXT NOT NULL,
  salience REAL NOT NULL DEFAULT 0.5,
  sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'sensitive')),
  source_message_id TEXT,
  source_quote TEXT NOT NULL,
  source_uri TEXT,
  supersedes_claim_id TEXT REFERENCES claims(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten')),
  valid_at TEXT,
  invalid_at TEXT,
  last_accessed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE claim_versions (
  id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  parent_version INTEGER,
  snapshot_json TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'steward', 'rollback')),
  reason TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE config_snapshots (
  id TEXT PRIMARY KEY,
  target_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content_json TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'rollback')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE connector_policies (
  connector TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('allow', 'ask', 'deny')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('web', 'pwa', 'ios', 'android', 'desktop', 'cli')),
  public_key TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_seen_at TEXT NOT NULL,
  active_surface TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE approval_preapprovals (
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
  created_at TEXT NOT NULL, routine_id TEXT, max_actions INTEGER CHECK (max_actions IS NULL OR max_actions > 0), used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  CHECK (max_amount_usd IS NULL OR max_amount_usd > 0)
) STRICT;

CREATE TABLE autonomy_grants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('project','email_recipient','site','read_source','package_set')),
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

CREATE TABLE email_accounts (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL CHECK (smtp_port BETWEEN 1 AND 65535),
  secure INTEGER NOT NULL DEFAULT 1 CHECK (secure IN (0, 1)),
  username TEXT NOT NULL DEFAULT '',
  vault_handle TEXT NOT NULL CHECK (vault_handle GLOB 'cred://*'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  is_tombstone INTEGER NOT NULL DEFAULT 0 CHECK (is_tombstone IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE "identity_docs" (
  doc_key TEXT PRIMARY KEY CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md')),
  content_md TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  last_edited_by TEXT NOT NULL CHECK (last_edited_by IN ('user', 'steward')),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE "mcp_oauth_sessions" (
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

CREATE TABLE memory_dream_runs (
  id TEXT PRIMARY KEY,
  stage TEXT NOT NULL CHECK (stage IN ('light', 'deep', 'rem')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  scanned_count INTEGER NOT NULL DEFAULT 0,
  promoted_count INTEGER NOT NULL DEFAULT 0,
  pruned_count INTEGER NOT NULL DEFAULT 0,
  reflections_written INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE pairing_invites (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  server_x25519_pub TEXT NOT NULL,
  sas_code TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'redeemed', 'expired', 'revoked')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  redeemed_at TEXT
) STRICT;

CREATE TABLE personal_vault_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  site_url TEXT NOT NULL,
  username TEXT NOT NULL,
  credential_handle TEXT NOT NULL UNIQUE,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, origin TEXT) STRICT;

CREATE TABLE plugins (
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

CREATE TABLE plugin_components (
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
  updated_at TEXT NOT NULL, previous_approved_digest TEXT, previous_approved_at TEXT, trial_status TEXT
  CHECK (trial_status IS NULL OR trial_status IN ('pending', 'passed', 'failed', 'unavailable')), trial_result_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(trial_result_json)), consecutive_failures INTEGER NOT NULL DEFAULT 0
  CHECK (consecutive_failures >= 0),
  PRIMARY KEY (plugin_name, component_type, component_key)
) STRICT;

CREATE TABLE router_signals (
  id TEXT PRIMARY KEY,
  lane TEXT NOT NULL CHECK (lane IN ('urgent', 'normal', 'background')),
  source_layer TEXT NOT NULL CHECK (source_layer IN ('chat', 'router', 'worker', 'watch', 'attention', 'system')),
  signal_type TEXT NOT NULL,
  thread_id TEXT,
  run_id TEXT,
  dedup_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'dropped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  processed_at TEXT
) STRICT;

CREATE TABLE runner_devices (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 200),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) >= 32),
  profiles_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(profiles_json) AND json_type(profiles_json) = 'array'),
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(allowed_workspaces_json) AND json_type(allowed_workspaces_json) = 'array'),
  capabilities_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(capabilities_json) AND json_type(capabilities_json) = 'object'),
  paired_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE runner_pairing_codes (
  code_hash TEXT PRIMARY KEY CHECK (length(code_hash) >= 32),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_by_device_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE search_index_pending (
  entity_kind TEXT NOT NULL CHECK (
    entity_kind IN ('message', 'claim', 'library_item', 'workspace_file')
  ),
  entity_id TEXT NOT NULL,
  PRIMARY KEY (entity_kind, entity_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE steward_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  lease_owner TEXT,
  lease_expires_at TEXT,
  idempotency_key TEXT UNIQUE,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE system_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE "threads" (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('main', 'branch', 'workspace')),
  title TEXT NOT NULL,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  parent_message_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE "goals" (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tracker', 'goal')),
  parent_id TEXT REFERENCES goals(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subtitle TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  notes_md TEXT,
  thread_id TEXT NOT NULL DEFAULT 'thread_main'
, workspace_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL) STRICT;

CREATE TABLE goal_workspace_readme (
  goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 400),
  rev INTEGER NOT NULL CHECK (rev >= 0),
  content_md TEXT NOT NULL CHECK (length(content_md) BETWEEN 1 AND 4096),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  bytes INTEGER NOT NULL CHECK (bytes >= 1 AND bytes <= 2048),
  generated_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE goal_workspace_revisions (
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  parent_rev INTEGER CHECK (parent_rev IS NULL OR parent_rev >= 1),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  message_md TEXT,
  created_by_run_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, rev),
  FOREIGN KEY (goal_id, parent_rev)
    REFERENCES goal_workspace_revisions(goal_id, rev) ON DELETE CASCADE,
  CHECK (parent_rev IS NULL OR parent_rev < rev)
) STRICT;

CREATE TABLE goal_files (
  goal_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  path TEXT NOT NULL CHECK (length(path) > 0 AND instr(path, char(0)) = 0),
  blob_sha256 TEXT NOT NULL CHECK (
    length(blob_sha256) = 64
    AND blob_sha256 = lower(blob_sha256)
    AND blob_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, rev, path),
  FOREIGN KEY (goal_id, rev) REFERENCES goal_workspace_revisions(goal_id, rev) ON DELETE CASCADE
) STRICT;

CREATE TABLE goal_workspaces (
  goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
  head_rev INTEGER NOT NULL DEFAULT 0 CHECK (head_rev >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'ailora', 'card')),
  content_json TEXT NOT NULL,
  client_mutation_id TEXT UNIQUE,
  run_id TEXT,
  unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
  created_at TEXT NOT NULL
, cited_claim_ids_json TEXT NOT NULL DEFAULT '[]') STRICT;

CREATE TABLE "routines" (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  sop_id TEXT,
  config_json TEXT NOT NULL,
  misfire_policy TEXT NOT NULL DEFAULT 'run_once' CHECK (misfire_policy IN ('skip', 'run_once')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT 'thread_main',
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  paused_by TEXT CHECK (paused_by IS NULL OR paused_by = 'goal_lifecycle'),
  resume_enabled INTEGER CHECK (resume_enabled IS NULL OR resume_enabled IN (0, 1))
, source_text TEXT, source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL) STRICT;

CREATE TABLE "runs" (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  trace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('sop', 'react')),
  sop_id TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted',
    'completed', 'failed', 'cancelled', 'escalated'
  )),
  current_round INTEGER NOT NULL DEFAULT 0,
  max_rounds INTEGER NOT NULL DEFAULT 12,
  max_cost_usd REAL NOT NULL DEFAULT 1.0,
  timeout_ms INTEGER NOT NULL DEFAULT 3600000,
  durability TEXT NOT NULL DEFAULT 'async' CHECK (durability IN ('async', 'exit', 'sync')),
  credential_scope_json TEXT NOT NULL DEFAULT '[]',
  parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  forked_from_checkpoint_id TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  worker_adapter TEXT NOT NULL DEFAULT 'builtin'
    CHECK (worker_adapter IN ('builtin', 'codex', 'claude_code', 'acp', 'http_agent', 'a2a')),
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  dispatch_mode TEXT NOT NULL DEFAULT 'auto'
    CHECK (dispatch_mode IN ('auto', 'steer', 'queue')),
  summary_md TEXT,
  worker_id TEXT,
  worker_label TEXT,
  worker_role TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0,
  acceptance_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (acceptance_status IN (
      'unknown', 'passed', 'not_applicable', 'failed',
      'verified_pass', 'surface_only_unverified', 'env_unavailable'
    )),
  routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  agent_role TEXT NOT NULL DEFAULT 'worker'
    CHECK (agent_role IN ('worker', 'coordinator', 'verifier')),
  verification_route TEXT NOT NULL DEFAULT 'none'
    CHECK (verification_route IN (
      'none', 'surface_only', 'independent_eval',
      'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
    )),
  route_rule_id TEXT
    CHECK (route_rule_id IS NULL OR route_rule_id IN (
      'R-NONE-01', 'R-SURFACE-01', 'R-EVAL-01', 'R-EVAL-EXT-01', 'R-EVAL-FC-01',
      'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01', 'R-HUMAN-01'
    )),
  route_artifact_kind TEXT,
  route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_criterion_check_ids_json)),
  route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_reason_codes_json)),
  route_mapping_version TEXT
    CHECK (route_mapping_version IS NULL OR route_mapping_version IN (
      '2026-12-16.v1', '2026-12-17.v1', '2026-12-20.v1'
    )),
  verification_brief_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(verification_brief_json)),
  recovery_state_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(recovery_state_json)),
  route_human_checkpoint_required INTEGER NOT NULL DEFAULT 0
    CHECK (route_human_checkpoint_required IN (0, 1)),
  route_human_checkpoint_reasons_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_human_checkpoint_reasons_json)),
  brief_version INTEGER NOT NULL DEFAULT 1 CHECK (brief_version >= 1),
  goal_base_rev INTEGER CHECK (goal_base_rev IS NULL OR goal_base_rev >= 0),
  runner_device_id TEXT REFERENCES runner_devices(id) ON DELETE SET NULL
) STRICT;

CREATE TABLE "acceptance_decisions" (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL,
  verification_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'deliver', 'repair', 'retry', 'degrade', 'ask_user', 'pause_billing',
    'report_verifier_unavailable',
    'report_env_unavailable', 'pause_budget', 'human_changes_requested'
  )),
  safe_summary_key TEXT NOT NULL CHECK (safe_summary_key IN (
    'delivered', 'delivered_interactive_app', 'delivered_with_warning',
    'repaired_delivered', 'degraded_delivered', 'delivery_failed',
    'verifier_unavailable', 'billing_pause', 'needs_user_decision',
    'approval_required', 'reminder_delivered',
    'surface_only_unverified', 'env_unavailable', 'human_changes_requested',
    'budget_checkpoint'
  )),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  presentation_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE active_streams (
  stream_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('streaming', 'completed', 'stopped', 'failed')),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  abort_requested_at TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE browser_sessions (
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

CREATE TABLE browser_session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES browser_sessions(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK (actor IN ('agent', 'user', 'system')),
  action TEXT NOT NULL,
  url TEXT,
  ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE library_items (
  id TEXT PRIMARY KEY,
  source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('markdown', 'table', 'code_diff', 'mermaid', 'html_preview', 'media', 'file')),
  mime_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  deleted_at TEXT,
  created_at TEXT NOT NULL
, presentation_surface TEXT NOT NULL DEFAULT 'micro_card'
  CHECK (presentation_surface IN ('micro_card', 'app_bundle')), bundle_manifest_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(bundle_manifest_json))) STRICT;

CREATE TABLE "boards" (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  icon TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'html_app' CHECK (kind = 'html_app'),
  pinned_to_rail INTEGER NOT NULL DEFAULT 1 CHECK (pinned_to_rail IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  entry_library_item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  archived_to_home_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  deliverable_key TEXT NOT NULL DEFAULT 'app'
, workspace_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL) STRICT;

CREATE TABLE library_item_revisions (
  item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  title TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  storage_path TEXT NOT NULL CHECK (length(storage_path) BETWEEN 1 AND 400),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  chars INTEGER NOT NULL CHECK (chars >= 0),
  lines INTEGER NOT NULL CHECK (lines >= 0),
  change_summary_json TEXT NOT NULL CHECK (json_valid(change_summary_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, rev)
) STRICT;

CREATE TABLE "model_usage" (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  plane TEXT NOT NULL CHECK (plane IN ('interaction', 'orchestrator', 'capabilities', 'steward')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  created_at TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'main' CHECK (layer IN ('main', 'worker', 'verifier', 'steward')),
  cache_status TEXT NOT NULL DEFAULT 'unknown' CHECK (cache_status IN ('hit', 'miss', 'unknown')),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  cache_break_reason TEXT,
  reasoning_effort TEXT
, usage_scope TEXT) STRICT;

CREATE TABLE "personality_proposals" (
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  doc_key TEXT NOT NULL CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md', 'USER.md')),
  base_sha256 TEXT NOT NULL,
  proposed_content_md TEXT NOT NULL,
  diff_md TEXT NOT NULL,
  reason_md TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, card_id TEXT, card_message_id TEXT) STRICT;

CREATE TABLE "run_brief_revisions" (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  brief_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(brief_json)),
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_criteria_json)),
  verification_route TEXT NOT NULL CHECK (verification_route IN (
    'none', 'surface_only', 'independent_eval',
    'check_only', 'check_plus_verifier', 'external_commitment', 'human_checkpoint'
  )),
  route_rule_id TEXT CHECK (route_rule_id IS NULL OR route_rule_id IN (
    'R-NONE-01', 'R-SURFACE-01', 'R-EVAL-01', 'R-EVAL-EXT-01', 'R-EVAL-FC-01',
    'R-EXT-01', 'R-SIMPLE-01', 'R-COMPLEX-01', 'R-COMPLEX-02', 'R-COMPLEX-FC-01', 'R-HUMAN-01'
  )),
  route_artifact_kind TEXT,
  route_criterion_check_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_criterion_check_ids_json)),
  route_reason_codes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_reason_codes_json)),
  route_mapping_version TEXT
    CHECK (route_mapping_version IS NULL OR route_mapping_version IN (
      '2026-12-16.v1', '2026-12-17.v1', '2026-12-20.v1'
    )),
  route_human_checkpoint_required INTEGER NOT NULL DEFAULT 0
    CHECK (route_human_checkpoint_required IN (0, 1)),
  route_human_checkpoint_reasons_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(route_human_checkpoint_reasons_json)),
  cause TEXT NOT NULL CHECK (cause IN ('initial', 'steer', 'override')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acked_at TEXT,
  ack_note TEXT,
  UNIQUE(run_id, version)
) STRICT;

CREATE TABLE run_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  parent_id TEXT,
  step_index INTEGER NOT NULL,
  durability TEXT NOT NULL DEFAULT 'async' CHECK (durability IN ('async', 'exit', 'sync')),
  state_json TEXT NOT NULL,
  next_step TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_context (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;

CREATE TABLE run_incidents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  reopen_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'circuit_broken')),
  evidence_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_plan_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  worker_id TEXT,
  parent_step_id TEXT,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'running', 'done', 'failed', 'blocked', 'skipped'
  )),
  acceptance_criterion TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
, depends_on_json TEXT NOT NULL DEFAULT '[]', owner_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL, artifact_refs_json TEXT NOT NULL DEFAULT '[]', parallel_group TEXT) STRICT;

CREATE TABLE run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  capability TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'interrupted')),
  idempotency_key TEXT NOT NULL UNIQUE,
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
, detail_md TEXT, meta_json TEXT, plan_step_id TEXT, worker_id TEXT, tool_name TEXT, approval_state TEXT, output_ref TEXT) STRICT;

CREATE TABLE sandbox_jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT,
  broker_job_id TEXT NOT NULL UNIQUE,
  container_name TEXT,
  command_json TEXT NOT NULL,
  workspace_subdir TEXT NOT NULL,
  approval_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'exited', 'killed', 'failed')),
  exit_code INTEGER,
  output TEXT NOT NULL DEFAULT '',
  output_bytes INTEGER NOT NULL DEFAULT 0,
  output_truncated INTEGER NOT NULL DEFAULT 0 CHECK (output_truncated IN (0, 1)),
  ports_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  last_polled_at TEXT,
  ended_at TEXT,
  expires_at TEXT
) STRICT;

CREATE TABLE subagent_handoffs (
  handoff_id TEXT PRIMARY KEY CHECK (length(handoff_id) > 0),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  thread_id TEXT NOT NULL,
  structured_json TEXT NOT NULL CHECK (json_valid(structured_json)),
  presentation_title TEXT NOT NULL DEFAULT '',
  presentation_text TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  envelope_status TEXT NOT NULL DEFAULT 'completed',
  acceptance TEXT NOT NULL DEFAULT 'unknown'
    CHECK (acceptance IN ('passed', 'failed', 'unknown')),
  freshness_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(freshness_json)),
  suggested_delivery TEXT NOT NULL DEFAULT 'inline'
    CHECK (suggested_delivery IN ('inline', 'digest', 'archive', 'silent')),
  decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (decision IN ('pending', 'send', 'skip', 'nothing_to_do')),
  delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'delivered', 'digest', 'archive', 'suppressed', 'expired')),
  decided_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE "task_acceptance_state" (
  root_run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (repair_attempts >= 0),
  repair_cost_usd REAL NOT NULL DEFAULT 0 CHECK (repair_cost_usd >= 0),
  worker_failure_retries INTEGER NOT NULL DEFAULT 0 CHECK (worker_failure_retries >= 0),
  idempotency_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(idempotency_keys_json)),
  paused_reason TEXT CHECK (paused_reason IS NULL OR paused_reason IN (
    'billing_quota', 'env_unavailable', 'oscillation_detected', 'budget_checkpoint',
    'infra_error', 'approval_required', 'human_changes_requested'
  )),
  last_failure_class TEXT CHECK (last_failure_class IS NULL OR last_failure_class IN (
    'deliverable_defect', 'missing_artifact', 'worker_failed', 'needs_user_decision',
    'approval_required', 'verifier_unavailable', 'billing_quota', 'transient_provider',
    'env_unavailable', 'oscillation_detected', 'budget_checkpoint', 'infra_error',
    'evaluator_unavailable', 'human_changes_requested'
  )),
  infra_retries INTEGER NOT NULL DEFAULT 0 CHECK (infra_retries >= 0),
  defect_repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (defect_repair_attempts >= 0),
  human_changes_requested_count INTEGER NOT NULL DEFAULT 0
    CHECK (human_changes_requested_count >= 0),
  evaluator_budget_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(evaluator_budget_json)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE thread_episodes (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  from_message_id TEXT,
  to_message_id TEXT NOT NULL CHECK (length(to_message_id) > 0),
  from_rowid INTEGER CHECK (from_rowid IS NULL OR from_rowid >= 0),
  to_rowid INTEGER NOT NULL CHECK (to_rowid >= 0),
  summary_md TEXT NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  entities_json TEXT NOT NULL CHECK (json_valid(entities_json)),
  source TEXT NOT NULL CHECK (source IN ('model', 'extractive', 'legacy_import')),
  episode_hash TEXT NOT NULL CHECK (
    length(episode_hash) = 64
    AND episode_hash = lower(episode_hash)
    AND episode_hash NOT GLOB '*[^0-9a-f]*'
  ),
  created_at TEXT NOT NULL,

  UNIQUE(thread_id, seq),
  CHECK ((from_message_id IS NULL) = (from_rowid IS NULL)),
  CHECK (from_message_id IS NULL OR length(from_message_id) > 0),
  CHECK (to_rowid >= COALESCE(from_rowid, 0))
) STRICT;

CREATE TABLE thread_pinned_facts (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('claim', 'routine')),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, entity_kind, entity_id)
) STRICT;

CREATE TABLE "user_state" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  timezone TEXT NOT NULL DEFAULT 'UTC',
  locale TEXT NOT NULL DEFAULT 'zh-CN',
  memory_paused INTEGER NOT NULL DEFAULT 0 CHECK (memory_paused IN (0, 1)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE verification_decisions (
  verification_id TEXT PRIMARY KEY CHECK (length(verification_id) > 0),
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL CHECK (length(handoff_id) > 0),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'needs_fix', 'reject', 'unavailable')),
  reasons_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons_json)),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs_json)),
  required_changes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_changes_json)),
  checked_at TEXT NOT NULL,
  verifier_profile TEXT NOT NULL DEFAULT 'verifier' CHECK (length(verifier_profile) > 0),
  verifier_run_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE watch_findings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  concern TEXT NOT NULL CHECK (concern IN ('liveness', 'progress', 'acceptance', 'cost')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'critical')),
  fingerprint TEXT NOT NULL,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
) STRICT;

CREATE TABLE web_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT NOT NULL,
  user_agent TEXT,
  last_ip TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE workspace_snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  card_message_id TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  connector TEXT NOT NULL,
  destination TEXT NOT NULL,
  use_case TEXT NOT NULL,
  impact_summary TEXT NOT NULL,
  script_preview TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('once', 'run', 'always')),
  risk_tier TEXT NOT NULL CHECK (risk_tier IN ('low', 'medium', 'high')),
  biometric_verified INTEGER NOT NULL DEFAULT 0 CHECK (biometric_verified IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  expires_at TEXT,
  consumed_at TEXT,
  granted_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL, checkpoint_id TEXT REFERENCES human_checkpoints(id) ON DELETE SET NULL, spend_fingerprint TEXT, dismissed_at TEXT, dismissed_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL, reissued_from_approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL, context_json TEXT,
  CHECK (NOT (risk_tier = 'high' AND scope = 'always'))
) STRICT;

CREATE TABLE approval_elicitation_context (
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

CREATE TABLE human_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  card_message_id TEXT NOT NULL UNIQUE,
  checkpoint_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'direction', 'aesthetic', 'spend', 'delivery', 'custom')),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
  allow_comment INTEGER NOT NULL DEFAULT 1 CHECK (allow_comment IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected', 'cancelled'
  )),
  decision_comment TEXT,
  decided_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  decided_at TEXT,
  consumed_at TEXT,
  spend_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(spend_json)),
  payment_request_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payment_request_json)),
  spend_fingerprint TEXT,
  linked_approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  injected_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE "interaction_cards" (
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

-- -----------------------------------------------------------------------------
-- 2. FTS5 Virtual Search Tables (4)
-- -----------------------------------------------------------------------------
CREATE VIRTUAL TABLE claims_search_fts USING fts5(
  claim_id UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE library_search_fts USING fts5(
  item_id UNINDEXED,
  title UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE messages_search_fts USING fts5(
  message_id UNINDEXED,
  thread_id UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE workspace_search_fts USING fts5(
  goal_id UNINDEXED,
  rev UNINDEXED,
  path UNINDEXED,
  title UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

-- -----------------------------------------------------------------------------
-- 3. Views (2)
-- -----------------------------------------------------------------------------
CREATE VIEW v_active_runs AS
SELECT
  r.id AS run_id,
  r.thread_id,
  r.title,
  r.mode,
  r.worker_adapter,
  r.status,
  r.current_round,
  r.max_rounds,
  r.max_cost_usd,
  r.timeout_ms,
  r.acceptance_criteria_json,
  r.lease_owner,
  r.lease_expires_at,
  r.created_at,
  r.updated_at,
  COALESCE(s.step_count, 0) AS step_count,
  s.last_step_at,
  c.checkpoint_id AS latest_checkpoint_id,
  c.created_at AS latest_checkpoint_at
FROM runs r
LEFT JOIN (
  SELECT
    run_id,
    COUNT(*) AS step_count,
    MAX(COALESCE(finished_at, started_at)) AS last_step_at
  FROM run_steps
  GROUP BY run_id
) s ON s.run_id = r.id
LEFT JOIN run_checkpoints c ON c.checkpoint_id = (
  SELECT c2.checkpoint_id
  FROM run_checkpoints c2
  WHERE c2.run_id = r.id
  ORDER BY c2.created_at DESC, c2.step_index DESC
  LIMIT 1
)
WHERE r.status IN (
  'queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'failed'
);

CREATE VIEW v_run_cost AS
SELECT
  run_id,
  COUNT(*) AS call_count,
  COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
  COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS total_cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS total_cache_write_tokens,
  COALESCE(SUM(thinking_tokens), 0) AS total_thinking_tokens,
  COALESCE(SUM(cost_usd), 0.0) AS total_cost_usd,
  MAX(created_at) AS last_usage_at
FROM model_usage
WHERE run_id IS NOT NULL
GROUP BY run_id;

-- -----------------------------------------------------------------------------
-- 4. Indexes (87)
-- -----------------------------------------------------------------------------
CREATE INDEX idx_acceptance_decisions_run
  ON acceptance_decisions(run_id, created_at DESC);

CREATE INDEX idx_action_receipts_thread
  ON action_receipts(thread_id, created_at DESC);

CREATE INDEX idx_action_receipts_turn
  ON action_receipts(turn_id, created_at ASC);

CREATE INDEX idx_active_streams_thread ON active_streams(thread_id, status, updated_at);

CREATE INDEX idx_app_kv_data_class_updated
  ON app_kv(data_class, updated_at);

CREATE INDEX idx_app_kv_owner_updated
  ON app_kv(owner_kind, owner_id, updated_at DESC);

CREATE INDEX idx_approval_elicitation_lookup
  ON approval_elicitation_context(plugin_name, component_key, tool_name, elicitation_fingerprint, consumed_at);

CREATE INDEX idx_approval_preapprovals_lookup
  ON approval_preapprovals(connector, destination, use_case, expires_at);

CREATE INDEX idx_approval_preapprovals_routine
  ON approval_preapprovals(routine_id, connector, destination, use_case, expires_at);

CREATE INDEX idx_approvals_checkpoint ON approvals(checkpoint_id);

CREATE INDEX idx_approvals_reissued_from ON approvals(reissued_from_approval_id);

CREATE INDEX idx_approvals_status_expires ON approvals(status, expires_at);

CREATE INDEX idx_attention_dedupe ON attention_queue(dedupe_key, resolved_at);

CREATE INDEX idx_attention_unresolved ON attention_queue(surface_target, resolved_at);

CREATE INDEX idx_autonomy_grants_active
  ON autonomy_grants(kind, revoked_at, expires_at);

CREATE INDEX idx_boards_deleted ON boards(deleted_at, updated_at DESC);

CREATE INDEX idx_boards_rail ON boards(pinned_to_rail, sort_order);

CREATE UNIQUE INDEX idx_boards_run_deliverable
  ON boards(source_run_id, deliverable_key)
  WHERE source_run_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX idx_boards_source_run ON boards(source_run_id, updated_at DESC);

CREATE INDEX idx_boards_workspace_thread
  ON boards(workspace_thread_id) WHERE workspace_thread_id IS NOT NULL;

CREATE INDEX idx_browser_session_events_session
  ON browser_session_events(session_id, created_at DESC);

CREATE INDEX idx_browser_sessions_active
  ON browser_sessions(state, updated_at DESC);

CREATE INDEX idx_browser_sessions_run
  ON browser_sessions(run_id, created_at DESC);

CREATE INDEX idx_browser_tab_grants_token
  ON browser_tab_grants(token_id, revoked_at);

CREATE INDEX idx_claims_status_tier ON claims(status, tier, salience DESC);

CREATE INDEX idx_claims_validity ON claims(status, invalid_at, topic);

CREATE INDEX idx_config_snapshots_target ON config_snapshots(target_path, created_at DESC);

CREATE INDEX idx_devices_active ON devices(revoked_at);

CREATE INDEX idx_email_accounts_created
  ON email_accounts(created_at ASC, id ASC);

CREATE INDEX idx_event_log_created ON event_log(created_at);

CREATE INDEX idx_goal_files_blob
  ON goal_files(blob_sha256);

CREATE INDEX idx_goal_workspace_revisions_created
  ON goal_workspace_revisions(goal_id, created_at DESC);

CREATE INDEX idx_goals_thread ON goals(thread_id, status, updated_at DESC);

CREATE INDEX idx_goals_workspace_thread
  ON goals(workspace_thread_id) WHERE workspace_thread_id IS NOT NULL;

CREATE INDEX idx_human_checkpoints_key
  ON human_checkpoints(run_id, checkpoint_key, created_at DESC);

CREATE INDEX idx_human_checkpoints_run ON human_checkpoints(run_id, status, created_at);

CREATE INDEX idx_human_checkpoints_thread ON human_checkpoints(thread_id, status, created_at);

CREATE INDEX idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

CREATE INDEX idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);

CREATE INDEX idx_library_item_revisions_item
  ON library_item_revisions(item_id, rev DESC);

CREATE INDEX idx_library_deleted ON library_items(deleted_at, created_at DESC);

CREATE INDEX idx_library_items_presentation_surface
  ON library_items(presentation_surface, created_at DESC);

CREATE INDEX idx_mcp_oauth_sessions_server
  ON mcp_oauth_sessions(server_id, expires_at DESC);

CREATE INDEX idx_messages_run_id ON messages(run_id);

CREATE INDEX idx_messages_thread_created ON messages(thread_id, created_at);

CREATE INDEX idx_usage_created ON model_usage(created_at DESC);

CREATE INDEX idx_usage_layer_created ON model_usage(layer, created_at DESC);

CREATE INDEX idx_pairing_status_expires ON pairing_invites(status, expires_at);

CREATE INDEX idx_personal_vault_origin
  ON personal_vault_items(origin);

CREATE INDEX idx_personal_vault_updated ON personal_vault_items(updated_at DESC);

CREATE INDEX idx_personality_proposals_card
  ON personality_proposals(card_message_id);

CREATE INDEX idx_personality_proposals_status
  ON personality_proposals(status, created_at DESC);

CREATE INDEX idx_plugin_components_plugin
  ON plugin_components(plugin_name, component_type, component_key);

CREATE INDEX idx_plugin_components_status
  ON plugin_components(component_type, status, enabled);

CREATE INDEX idx_plugin_components_trial
  ON plugin_components(component_type, trial_status, status);

CREATE UNIQUE INDEX idx_router_signals_active_dedup
  ON router_signals(dedup_key)
  WHERE dedup_key IS NOT NULL AND status IN ('pending', 'processing');

CREATE INDEX idx_router_signals_poll
  ON router_signals(status, lane, available_at, created_at);

CREATE INDEX idx_routines_due ON routines(enabled, next_run_at);

CREATE INDEX idx_routines_goal ON routines(goal_id, created_at DESC);

CREATE INDEX idx_routines_source_message ON routines(source_message_id);

CREATE INDEX idx_routines_thread ON routines(thread_id, enabled, next_run_at);

CREATE INDEX idx_run_brief_revisions_run_version
  ON run_brief_revisions(run_id, version DESC);

CREATE INDEX idx_checkpoints_run_created ON run_checkpoints(run_id, created_at DESC);

CREATE UNIQUE INDEX idx_incidents_dedup ON run_incidents(run_id, category, fingerprint);

CREATE INDEX idx_run_plan_steps_run_seq
  ON run_plan_steps(run_id, seq, id);

CREATE INDEX idx_run_steps_plan_step
  ON run_steps(plan_step_id, step_index);

CREATE INDEX idx_run_steps_run_idx ON run_steps(run_id, step_index);

CREATE INDEX idx_runner_devices_active
  ON runner_devices(revoked_at, last_seen_at);

CREATE INDEX idx_runner_pairing_codes_expiry
  ON runner_pairing_codes(expires_at);

CREATE INDEX idx_runs_goal ON runs(goal_id, created_at DESC);

CREATE INDEX idx_runs_parent ON runs(parent_run_id, created_at);

CREATE INDEX idx_runs_route_metrics
  ON runs(verification_route, route_rule_id, route_mapping_version, created_at);

CREATE INDEX idx_runs_routine ON runs(routine_id, created_at DESC);

CREATE INDEX idx_runs_runner_device
  ON runs(runner_device_id, created_at DESC);

CREATE INDEX idx_runs_status ON runs(status, updated_at DESC);

CREATE INDEX idx_sandbox_jobs_run ON sandbox_jobs(run_id, started_at DESC);

CREATE INDEX idx_sandbox_jobs_status ON sandbox_jobs(status, last_polled_at DESC);

CREATE INDEX idx_subagent_handoffs_thread
  ON subagent_handoffs(thread_id, created_at DESC);

CREATE INDEX idx_thread_episodes_thread_seq
  ON thread_episodes(thread_id, seq);

CREATE INDEX idx_thread_pinned_facts_entity
  ON thread_pinned_facts(entity_kind, entity_id);

CREATE INDEX idx_thread_pinned_facts_thread_created
  ON thread_pinned_facts(thread_id, created_at DESC);

CREATE UNIQUE INDEX idx_threads_single_main
  ON threads(kind) WHERE kind = 'main';

CREATE INDEX idx_verification_decisions_run
  ON verification_decisions(run_id, created_at DESC);

CREATE UNIQUE INDEX idx_watch_findings_open_fp
  ON watch_findings(run_id, concern, fingerprint)
  WHERE status = 'open';

CREATE INDEX idx_watch_findings_run ON watch_findings(run_id, created_at DESC);

CREATE INDEX idx_web_sessions_device ON web_sessions(device_id, expires_at);

CREATE INDEX idx_workspace_snapshots_run
  ON workspace_snapshots(run_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 5. Triggers (29)
-- -----------------------------------------------------------------------------
CREATE TRIGGER trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TRIGGER trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TRIGGER trg_boards_workspace_thread_insert
BEFORE INSERT ON boards
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM boards b
      WHERE b.id <> NEW.id AND b.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM goals g WHERE g.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER trg_boards_workspace_thread_update
BEFORE UPDATE OF workspace_thread_id ON boards
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM boards b
      WHERE b.id <> NEW.id AND b.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM goals g WHERE g.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER claims_search_pending_ad
AFTER DELETE ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER claims_search_pending_ai
AFTER INSERT ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER claims_search_pending_au
AFTER UPDATE OF topic, text, status ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_file_search_pending_ad
AFTER DELETE ON goal_files
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_file_search_pending_ai
AFTER INSERT ON goal_files
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_readme_search_pending_ad
AFTER DELETE ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_readme_search_pending_ai
AFTER INSERT ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_readme_search_pending_au
AFTER UPDATE OF path, rev, content_md ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER trg_goal_workspace_revisions_no_head_delete
BEFORE DELETE ON goal_workspace_revisions
WHEN EXISTS (SELECT 1 FROM goals WHERE id = OLD.goal_id)
  AND EXISTS (
    SELECT 1 FROM goal_workspaces
    WHERE goal_id = OLD.goal_id AND head_rev = OLD.rev
  )
BEGIN
  SELECT RAISE(ABORT, 'cannot delete a goal revision referenced by head_rev');
END;

CREATE TRIGGER goal_workspace_search_pending_ad
AFTER DELETE ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_workspace_search_pending_ai
AFTER INSERT ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER goal_workspace_search_pending_au
AFTER UPDATE OF head_rev ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER trg_goal_workspaces_head_insert
BEFORE INSERT ON goal_workspaces
WHEN NEW.head_rev <> 0
  AND NOT EXISTS (
    SELECT 1 FROM goal_workspace_revisions
    WHERE goal_id = NEW.goal_id AND rev = NEW.head_rev
  )
BEGIN
  SELECT RAISE(ABORT, 'goal_workspaces.head_rev must be 0 or an existing revision');
END;

CREATE TRIGGER trg_goal_workspaces_head_update
BEFORE UPDATE OF head_rev ON goal_workspaces
WHEN NEW.head_rev <> 0
  AND NOT EXISTS (
    SELECT 1 FROM goal_workspace_revisions
    WHERE goal_id = NEW.goal_id AND rev = NEW.head_rev
  )
BEGIN
  SELECT RAISE(ABORT, 'goal_workspaces.head_rev must be 0 or an existing revision');
END;

CREATE TRIGGER trg_goals_workspace_thread_insert
BEFORE INSERT ON goals
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM goals g
      WHERE g.id <> NEW.id AND g.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM boards b WHERE b.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER trg_goals_workspace_thread_update
BEFORE UPDATE OF workspace_thread_id ON goals
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM goals g
      WHERE g.id <> NEW.id AND g.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM boards b WHERE b.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER library_search_pending_ad
AFTER DELETE ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER library_search_pending_ai
AFTER INSERT ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER library_search_pending_au
AFTER UPDATE OF title, storage_path, content_hash, mime_type, bytes, deleted_at, presentation_surface ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER messages_search_pending_ad
AFTER DELETE ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER messages_search_pending_ai
AFTER INSERT ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER messages_search_pending_au
AFTER UPDATE OF content_json, thread_id, role ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER trg_thread_episodes_no_direct_delete
BEFORE DELETE ON thread_episodes
WHEN EXISTS (SELECT 1 FROM threads WHERE id = OLD.thread_id)
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: DELETE is forbidden while its thread exists');
END;

CREATE TRIGGER trg_thread_episodes_no_update
BEFORE UPDATE ON thread_episodes
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER trg_threads_workspace_kind_locked
BEFORE UPDATE OF kind ON threads
WHEN OLD.kind = 'workspace'
  AND NEW.kind <> 'workspace'
  AND (
    EXISTS (SELECT 1 FROM goals WHERE workspace_thread_id = OLD.id)
    OR EXISTS (SELECT 1 FROM boards WHERE workspace_thread_id = OLD.id)
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace thread kind cannot change while bound to a goal or board');
END;
