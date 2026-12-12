-- Ailora SQLite Reference Schema (0001_initial.sql)
-- Engine: Node.js built-in node:sqlite + FTS5 + sqlite-vec (vec0 loaded at runtime)
-- Note: Connection startup MUST execute:
--   PRAGMA foreign_keys = ON;
--   PRAGMA journal_mode = WAL;
--   PRAGMA synchronous = NORMAL;
--   PRAGMA busy_timeout = 5000;
--   PRAGMA cache_size = -16000;
--   PRAGMA mmap_size = 67108864;
--   PRAGMA temp_store = MEMORY;
-- Initial system_meta defaults inserted during bootstrap:
--   ('schema_version', '0001'), ('embedding_model', 'default-local'), ('embedding_dim', '768')

-- ============================================================================
-- 0. System Metadata (Schema & Embedding Version Tracking)
-- ============================================================================

CREATE TABLE IF NOT EXISTS system_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- ============================================================================
-- 1. Identity, Devices & Singleton User State
-- ============================================================================

CREATE TABLE IF NOT EXISTS devices (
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

CREATE INDEX IF NOT EXISTS idx_devices_active ON devices(revoked_at);

CREATE TABLE IF NOT EXISTS pairing_invites (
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

CREATE INDEX IF NOT EXISTS idx_pairing_status_expires ON pairing_invites(status, expires_at);

CREATE TABLE IF NOT EXISTS user_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  focus_mode TEXT NOT NULL DEFAULT 'life' CHECK (focus_mode IN ('deep_focus', 'work', 'life', 'quiet')),
  timezone TEXT NOT NULL DEFAULT 'UTC',
  locale TEXT NOT NULL DEFAULT 'zh-CN',
  memory_paused INTEGER NOT NULL DEFAULT 0 CHECK (memory_paused IN (0, 1)),
  interruption_budget_daily INTEGER NOT NULL DEFAULT 12,
  interrupts_today INTEGER NOT NULL DEFAULT 0,
  budget_reset_date TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- ============================================================================
-- 2. Conversations, Contextual Branches & Thread Compaction
-- ============================================================================

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('main', 'branch')),
  title TEXT NOT NULL,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  parent_message_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_single_main ON threads(kind) WHERE kind = 'main';

CREATE TABLE IF NOT EXISTS thread_summaries (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  up_to_message_id TEXT NOT NULL,
  summary_md TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'ailora', 'card')),
  content_json TEXT NOT NULL,
  client_mutation_id TEXT UNIQUE,
  run_id TEXT,
  unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_run_id ON messages(run_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  thread_id UNINDEXED,
  body_text,
  tokenize = 'unicode61'
);

-- ============================================================================
-- 3. Attention Engine: Thought Sparks & Attention Queue
-- ============================================================================

CREATE TABLE IF NOT EXISTS sparks (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  source_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'captured' CHECK (status IN ('captured', 'triaged', 'promoted_goal', 'archived')),
  linked_goal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_sparks_status ON sparks(status, created_at DESC);

CREATE TABLE IF NOT EXISTS attention_queue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'digest', 'spark_review', 'run_alert')),
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  urgency REAL NOT NULL DEFAULT 0.5,
  actionability REAL NOT NULL DEFAULT 0.5,
  surface_target TEXT NOT NULL CHECK (surface_target IN ('capsule', 'digest', 'goals', 'archive')),
  min_focus_mode TEXT NOT NULL DEFAULT 'life' CHECK (min_focus_mode IN ('deep_focus', 'work', 'life', 'quiet')),
  expires_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_attention_unresolved ON attention_queue(surface_target, resolved_at);

-- ============================================================================
-- 4. Memory, Provenance & Rollback Versioning
-- ============================================================================

CREATE TABLE IF NOT EXISTS claims (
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

CREATE INDEX IF NOT EXISTS idx_claims_status_tier ON claims(status, tier, salience DESC);
CREATE INDEX IF NOT EXISTS idx_claims_validity ON claims(status, invalid_at, topic);

CREATE TABLE IF NOT EXISTS claim_versions (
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

CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5(
  claim_id UNINDEXED,
  topic,
  text,
  tokenize = 'unicode61'
);

-- Runtime note: On connection init after loading sqlite-vec, create matching system_meta.embedding_dim (default 768):
-- CREATE VIRTUAL TABLE IF NOT EXISTS claims_vec USING vec0(claim_id TEXT PRIMARY KEY, embedding FLOAT[768]);

-- ============================================================================
-- 5. Durable Execution Orchestrator, Approvals & Routines
-- ============================================================================

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  trace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('sop', 'react')),
  sop_id TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'awaiting_approval', 'paused',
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
  completed_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS run_steps (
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
) STRICT;

CREATE INDEX IF NOT EXISTS idx_run_steps_run_idx ON run_steps(run_id, step_index);

CREATE TABLE IF NOT EXISTS run_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  parent_id TEXT,
  step_index INTEGER NOT NULL,
  durability TEXT NOT NULL DEFAULT 'async' CHECK (durability IN ('async', 'exit', 'sync')),
  state_json TEXT NOT NULL,
  next_step TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_checkpoints_run_created ON run_checkpoints(run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS run_context (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;

CREATE TABLE IF NOT EXISTS run_incidents (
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_dedup ON run_incidents(run_id, category, fingerprint);

CREATE TABLE IF NOT EXISTS approvals (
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
  created_at TEXT NOT NULL,
  CHECK (NOT (risk_tier = 'high' AND scope = 'always'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_approvals_status_expires ON approvals(status, expires_at);

CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  sop_id TEXT NOT NULL,
  config_json TEXT NOT NULL,
  misfire_policy TEXT NOT NULL DEFAULT 'run_once' CHECK (misfire_policy IN ('skip', 'run_once')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tracker', 'goal')),
  parent_id TEXT REFERENCES goals(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subtitle TEXT,
  routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- ============================================================================
-- 6. Deliverables, Billing Ledger, Audit & Monotonic Event Sync
-- ============================================================================

CREATE TABLE IF NOT EXISTS library_items (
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
) STRICT;

CREATE TABLE IF NOT EXISTS model_usage (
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
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_usage_created ON model_usage(created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  actor TEXT NOT NULL,
  plane TEXT NOT NULL,
  action TEXT NOT NULL,
  target_ref TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TABLE IF NOT EXISTS config_snapshots (
  id TEXT PRIMARY KEY,
  target_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content_json TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'rollback')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_config_snapshots_target ON config_snapshots(target_path, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  transport TEXT NOT NULL CHECK (transport IN ('stdio_sandbox', 'streamable_http')),
  endpoint_or_cmd TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  allowlist_json TEXT NOT NULL DEFAULT '[]',
  tool_policies_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- ============================================================================
-- 7. Three-File Identity Docs & User-Grown Custom Boards (画板)
-- ============================================================================

CREATE TABLE IF NOT EXISTS identity_docs (
  doc_key TEXT PRIMARY KEY CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md', 'MEMORY.md')),
  content_md TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  last_edited_by TEXT NOT NULL CHECK (last_edited_by IN ('user', 'steward')),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  icon TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('html_app', 'gallery', 'collection', 'dashboard', 'note')),
  pinned_to_rail INTEGER NOT NULL DEFAULT 1 CHECK (pinned_to_rail IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  entry_library_item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  archived_to_home_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_boards_rail ON boards(pinned_to_rail, sort_order);

CREATE TABLE IF NOT EXISTS event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  is_tombstone INTEGER NOT NULL DEFAULT 0 CHECK (is_tombstone IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_event_log_created ON event_log(created_at);

-- ============================================================================
-- 8. WEB SESSIONS, RESUMABLE STREAMS, VETTED SKILLS & REGISTRY ANTI-ROLLBACK
-- ============================================================================

CREATE TABLE IF NOT EXISTS web_sessions (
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

CREATE INDEX IF NOT EXISTS idx_web_sessions_device ON web_sessions(device_id, expires_at);

CREATE TABLE IF NOT EXISTS active_streams (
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

CREATE INDEX IF NOT EXISTS idx_active_streams_thread ON active_streams(thread_id, status, updated_at);

CREATE TABLE IF NOT EXISTS skills (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  source_url TEXT,
  allowed_tools_json TEXT NOT NULL,
  egress_domains_json TEXT NOT NULL DEFAULT '[]',
  vetting_status TEXT NOT NULL CHECK (vetting_status IN ('verified', 'untrusted_quarantined')),
  vetted_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_skills_status ON skills(vetting_status, enabled);

CREATE TABLE IF NOT EXISTS registry_pins (
  catalog_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  index_sha256 TEXT NOT NULL,
  public_key_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  verified_at TEXT NOT NULL
) STRICT;

