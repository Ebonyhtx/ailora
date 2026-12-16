-- ADR-0043 release N compatibility cutover:
-- 1. canonical structured handoff storage (no legacy free-text dual-write);
-- 2. immutable archive for pre-cutover data shapes;
-- 3. machine-readable cutover release state.

CREATE TABLE IF NOT EXISTS subagent_handoffs (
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

CREATE INDEX IF NOT EXISTS idx_subagent_handoffs_thread
  ON subagent_handoffs(thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS legacy_data_archive (
  dataset TEXT NOT NULL CHECK (length(dataset) > 0),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  sha256 TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  PRIMARY KEY (dataset, entity_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_legacy_data_archive_archived
  ON legacy_data_archive(archived_at DESC);

CREATE TABLE IF NOT EXISTS compat_cutover (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  stage TEXT NOT NULL CHECK (stage IN ('N', 'N+1')),
  legacy_backfill_completed_at TEXT,
  archive_completed_at TEXT,
  verified_at TEXT,
  updated_at TEXT NOT NULL
) STRICT;

INSERT OR IGNORE INTO compat_cutover (id, stage, updated_at)
VALUES (1, 'N', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
