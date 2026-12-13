-- Ailora SQLite Forward Migration (0002_five_layer_runtime.sql)
-- Adds Unified Five-Layer Runtime tables, router signals, read-only WATCH views,
-- multi-question interaction cards, isolated personal website vault, and dream tracking.

-- ============================================================================
-- 1. Extend Runs & Usage Ledger for Five-Layer Attribution
-- ============================================================================

ALTER TABLE runs
  ADD COLUMN worker_adapter TEXT NOT NULL DEFAULT 'builtin'
  CHECK (worker_adapter IN ('builtin', 'codex', 'claude_code', 'acp', 'http_agent'));

ALTER TABLE runs
  ADD COLUMN acceptance_criteria_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE runs
  ADD COLUMN dispatch_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (dispatch_mode IN ('auto', 'steer', 'queue'));

ALTER TABLE runs
  ADD COLUMN summary_md TEXT;

ALTER TABLE model_usage
  ADD COLUMN layer TEXT NOT NULL DEFAULT 'chat'
  CHECK (layer IN ('chat', 'router', 'worker', 'watch', 'attention'));

ALTER TABLE model_usage
  ADD COLUMN cache_status TEXT NOT NULL DEFAULT 'unknown'
  CHECK (cache_status IN ('hit', 'miss', 'unknown'));

ALTER TABLE model_usage
  ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;

ALTER TABLE model_usage
  ADD COLUMN thinking_tokens INTEGER NOT NULL DEFAULT 0;

ALTER TABLE model_usage
  ADD COLUMN cache_break_reason TEXT;

ALTER TABLE model_usage
  ADD COLUMN reasoning_effort TEXT;

CREATE INDEX IF NOT EXISTS idx_usage_layer_created ON model_usage(layer, created_at DESC);

-- ============================================================================
-- 2. Priority Router Signal Bus (Urgent > Normal > Background)
-- ============================================================================

CREATE TABLE IF NOT EXISTS router_signals (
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_router_signals_active_dedup
  ON router_signals(dedup_key)
  WHERE dedup_key IS NOT NULL AND status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_router_signals_poll
  ON router_signals(status, lane, available_at, created_at);

-- ============================================================================
-- 3. Read-Only WATCH Findings & Views
-- ============================================================================

CREATE TABLE IF NOT EXISTS watch_findings (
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_findings_open_fp
  ON watch_findings(run_id, concern, fingerprint)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_watch_findings_run ON watch_findings(run_id, created_at DESC);

CREATE VIEW IF NOT EXISTS v_active_runs AS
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
WHERE r.status IN ('queued', 'running', 'awaiting_approval', 'paused', 'failed');

CREATE VIEW IF NOT EXISTS v_run_cost AS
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

-- ============================================================================
-- 4. Multi-Question Interaction Cards, Personal Safe Vault & Dream Runs
-- ============================================================================

CREATE TABLE IF NOT EXISTS interaction_cards (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (card_kind IN ('question', 'form', 'approval', 'theme')),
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

CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

CREATE TABLE IF NOT EXISTS personal_vault_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  site_url TEXT NOT NULL,
  username TEXT NOT NULL,
  credential_handle TEXT NOT NULL UNIQUE,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_personal_vault_updated ON personal_vault_items(updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_dream_runs (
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
