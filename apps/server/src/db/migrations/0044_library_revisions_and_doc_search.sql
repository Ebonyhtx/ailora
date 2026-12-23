-- 0044_library_revisions_and_doc_search.sql
-- ADR-0079: single-file Collection revision metadata + CJK document search projections.
--
-- 1) `library_item_revisions` stores immutable metadata for ordinary single-file Collection
--    items; snapshot bytes live under `library-revisions/<sha256(item_id)>/...` (never in DB).
-- 2) `library_search_fts` / `workspace_search_fts` extend ADR-0077's derived CJK projections
--    to Collection documents and current-head Goal workspace text files.
-- 3) `search_index_pending` gains `library_item` and `workspace_file` entity kinds; triggers
--    enqueue every write path. Migration backfills all existing eligible rows for one-time flush.

CREATE TABLE IF NOT EXISTS library_item_revisions (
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

CREATE INDEX IF NOT EXISTS idx_library_item_revisions_item
  ON library_item_revisions(item_id, rev DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS library_search_fts USING fts5(
  item_id UNINDEXED,
  title UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS workspace_search_fts USING fts5(
  goal_id UNINDEXED,
  rev UNINDEXED,
  path UNINDEXED,
  title UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

-- Extend the dirty queue CHECK list. SQLite cannot alter a CHECK constraint, so rebuild the
-- queue table and recreate the existing message/claim triggers plus the new document triggers.
DROP TRIGGER IF EXISTS messages_search_pending_ai;
DROP TRIGGER IF EXISTS messages_search_pending_au;
DROP TRIGGER IF EXISTS messages_search_pending_ad;
DROP TRIGGER IF EXISTS claims_search_pending_ai;
DROP TRIGGER IF EXISTS claims_search_pending_au;
DROP TRIGGER IF EXISTS claims_search_pending_ad;
DROP TABLE IF EXISTS search_index_pending;

CREATE TABLE search_index_pending (
  entity_kind TEXT NOT NULL CHECK (
    entity_kind IN ('message', 'claim', 'library_item', 'workspace_file')
  ),
  entity_id TEXT NOT NULL,
  PRIMARY KEY (entity_kind, entity_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_ai
AFTER INSERT ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_au
AFTER UPDATE OF content_json, thread_id, role ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_ad
AFTER DELETE ON messages
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_ai
AFTER INSERT ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_au
AFTER UPDATE OF topic, text, status ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_ad
AFTER DELETE ON claims
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS library_search_pending_ai
AFTER INSERT ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS library_search_pending_au
AFTER UPDATE OF title, storage_path, content_hash, mime_type, bytes, deleted_at, presentation_surface ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', NEW.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS library_search_pending_ad
AFTER DELETE ON library_items
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('library_item', OLD.id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_workspace_search_pending_ai
AFTER INSERT ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_workspace_search_pending_au
AFTER UPDATE OF head_rev ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_workspace_search_pending_ad
AFTER DELETE ON goal_workspaces
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_file_search_pending_ai
AFTER INSERT ON goal_files
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_file_search_pending_ad
AFTER DELETE ON goal_files
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

-- One-time backfill for existing rows; triggers keep later writes synchronized.
INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'message', id FROM messages WHERE role IN ('user', 'ailora');

INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'claim', id FROM claims WHERE status = 'active';

INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'library_item', id FROM library_items
WHERE deleted_at IS NULL AND presentation_surface <> 'app_bundle';

INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'workspace_file', goal_id FROM goal_workspaces WHERE head_rev > 0;
