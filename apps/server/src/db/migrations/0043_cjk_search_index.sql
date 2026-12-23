-- 0043_cjk_search_index.sql
-- CJK-friendly search projections for messages and claims (ADR-0077).
--
-- FTS5's unicode61 tokenizer treats a continuous Han run as one token, so Chinese
-- queries without spaces cannot match. The application tokenizes each Han run into
-- overlapping bigrams (plus a unigram column for single-character queries) into these
-- derived tables. `search_index_pending` is a trigger-maintained dirty queue so every
-- insert/update/delete path stays synchronized without editing every writer; the
-- server drains it at startup, before every recall/search, and after backup restore.

CREATE VIRTUAL TABLE IF NOT EXISTS messages_search_fts USING fts5(
  message_id UNINDEXED,
  thread_id UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS claims_search_fts USING fts5(
  claim_id UNINDEXED,
  body_text,
  unigrams,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS search_index_pending (
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('message', 'claim')),
  entity_id TEXT NOT NULL,
  PRIMARY KEY (entity_kind, entity_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_ai
AFTER INSERT ON messages
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_au
AFTER UPDATE OF content_json, thread_id, role ON messages
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS messages_search_pending_ad
AFTER DELETE ON messages
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('message', OLD.id);
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_ai
AFTER INSERT ON claims
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_au
AFTER UPDATE OF topic, text, status ON claims
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS claims_search_pending_ad
AFTER DELETE ON claims
BEGIN
  INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
  VALUES ('claim', OLD.id);
END;

-- Backfill existing rows once; the trigger queue keeps them synchronized afterwards.
INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'message', id FROM messages WHERE role IN ('user', 'ailora');

INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'claim', id FROM claims WHERE status = 'active';
