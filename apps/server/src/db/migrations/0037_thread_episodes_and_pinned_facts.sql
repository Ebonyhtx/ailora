-- @verify-foreign-keys
-- Ailora SQLite Forward Migration (0037_thread_episodes_and_pinned_facts.sql)
-- ADR-0070: immutable episodes + thin pinned-fact references.
--
-- Notes:
-- 1) This migration only adds tables, indexes, triggers and a one-time legacy_import
--    backfill; it does not rebuild existing tables.
-- 2) thread_episodes is append-only immutable:
--    - UPDATE is always rejected by a trigger;
--    - direct DELETE is rejected while the owning thread still exists; deleting a thread
--      allows ON DELETE CASCADE child deletion after the parent row is removed.
-- 3) thread_pinned_facts stores only (thread_id, entity_kind, entity_id, created_at)
--    references, never text/source_quote/status copies. Reads join authoritative
--    claims/routines rows.
-- 4) thread_summaries becomes a read-only archive: application code stops writing it,
--    but no SQL trigger is added so the old-code rollback path and legacy archive
--    restore remain compatible.
-- 5) episode_hash is sha256(canonical preimage). Node's built-in SQLite 3.53.4 does not
--    compile sha3() and SQL has no native digest function, so migrate.ts registers the
--    deterministic migration-only scalar function ailora_sha256_hex(text).
-- 6) PRAGMA foreign_key_check runs inside the same BEGIN IMMEDIATE transaction via the
--    @verify-foreign-keys directive handled by migrate.ts; violations fail with
--    ERR_TX_INVARIANT and roll the migration back.

-- ============================================================================
-- 1. Immutable episode table
-- ============================================================================

CREATE TABLE IF NOT EXISTS thread_episodes (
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

CREATE INDEX IF NOT EXISTS idx_thread_episodes_thread_seq
  ON thread_episodes(thread_id, seq);

CREATE TRIGGER IF NOT EXISTS trg_thread_episodes_no_update
BEFORE UPDATE ON thread_episodes
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_thread_episodes_no_direct_delete
BEFORE DELETE ON thread_episodes
WHEN EXISTS (SELECT 1 FROM threads WHERE id = OLD.thread_id)
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: DELETE is forbidden while its thread exists');
END;

-- ============================================================================
-- 2. Thin pinned-fact reference table (no text/source_quote/status copies)
-- ============================================================================

CREATE TABLE IF NOT EXISTS thread_pinned_facts (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('claim', 'routine')),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, entity_kind, entity_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_thread_pinned_facts_thread_created
  ON thread_pinned_facts(thread_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_thread_pinned_facts_entity
  ON thread_pinned_facts(entity_kind, entity_id);

-- ============================================================================
-- 3. One-time legacy_import backfill from latest thread_summaries row per thread
--    - seq = 0
--    - NULL from_message_id/from_rowid means "starts at thread origin, no left bound"
--    - to_message_id = up_to_message_id; to_rowid resolved from messages (0 if missing)
--    - summary_md copied verbatim; summary_json marks structured=false and stores coverage
--    - entities_json marks legacy_unverified (never fabricates an entity check result)
-- ============================================================================

WITH ranked AS (
  SELECT
    ts.*,
    ROW_NUMBER() OVER (PARTITION BY ts.thread_id ORDER BY ts.rowid DESC) AS rn
  FROM thread_summaries ts
),
latest AS (
  SELECT
    r.id,
    r.thread_id,
    r.up_to_message_id,
    r.summary_md,
    r.created_at,
    (SELECT m.created_at
       FROM messages m
      WHERE m.thread_id = r.thread_id
      ORDER BY m.rowid ASC
      LIMIT 1) AS from_created_at,
    (SELECT m.created_at
       FROM messages m
      WHERE m.thread_id = r.thread_id AND m.id = r.up_to_message_id
      LIMIT 1) AS to_created_at,
    COALESCE(
      (SELECT m.rowid
         FROM messages m
        WHERE m.thread_id = r.thread_id AND m.id = r.up_to_message_id
        LIMIT 1),
      0
    ) AS to_rowid
  FROM ranked r
  WHERE r.rn = 1
    AND EXISTS (SELECT 1 FROM threads t WHERE t.id = r.thread_id)
),
prepared AS (
  SELECT
    'eps_legacy_' || l.id AS id,
    l.thread_id,
    0 AS seq,
    NULL AS from_message_id,
    l.up_to_message_id AS to_message_id,
    NULL AS from_rowid,
    l.to_rowid,
    l.summary_md,
    json_object(
      'schema_version', 1,
      'structured', json('false'),
      'legacy_summary_id', l.id,
      'sections', json_object(
        'constraints', '',
        'decisions', '',
        'facts', '',
        'timeline', ''
      ),
      'coverage', json_object(
        'from_message_id', NULL,
        'to_message_id', l.up_to_message_id,
        'from_rowid', NULL,
        'to_rowid', l.to_rowid,
        'from_created_at', l.from_created_at,
        'to_created_at', l.to_created_at
      )
    ) AS summary_json,
    json_object(
      'schema_version', 1,
      'status', 'legacy_unverified',
      'entities', json('[]')
    ) AS entities_json,
    'legacy_import' AS source,
    l.created_at
  FROM latest l
),
hashed AS (
  SELECT
    p.*,
    ailora_sha256_hex(
      'schema:' || length(CAST('ailora.episode.v1' AS BLOB)) || ':ailora.episode.v1' || char(10) ||
      'id:' || length(CAST(p.id AS BLOB)) || ':' || p.id || char(10) ||
      'thread_id:' || length(CAST(p.thread_id AS BLOB)) || ':' || p.thread_id || char(10) ||
      'seq:' || length(CAST(CAST(p.seq AS TEXT) AS BLOB)) || ':' || CAST(p.seq AS TEXT) || char(10) ||
      'from_message_id:0:' || char(10) ||
      'from_rowid:0:' || char(10) ||
      'to_message_id:' || length(CAST(p.to_message_id AS BLOB)) || ':' || p.to_message_id || char(10) ||
      'to_rowid:' || length(CAST(CAST(p.to_rowid AS TEXT) AS BLOB)) || ':' || CAST(p.to_rowid AS TEXT) || char(10) ||
      'summary_md:' || length(CAST(p.summary_md AS BLOB)) || ':' || p.summary_md || char(10) ||
      'summary_json:' || length(CAST(p.summary_json AS BLOB)) || ':' || p.summary_json || char(10) ||
      'entities_json:' || length(CAST(p.entities_json AS BLOB)) || ':' || p.entities_json || char(10) ||
      'source:' || length(CAST(p.source AS BLOB)) || ':' || p.source || char(10) ||
      'created_at:' || length(CAST(p.created_at AS BLOB)) || ':' || p.created_at
    ) AS episode_hash
  FROM prepared p
)
INSERT INTO thread_episodes (
  id, thread_id, seq, from_message_id, to_message_id, from_rowid, to_rowid,
  summary_md, summary_json, entities_json, source, episode_hash, created_at
)
SELECT
  id, thread_id, seq, from_message_id, to_message_id, from_rowid, to_rowid,
  summary_md, summary_json, entities_json, source, episode_hash, created_at
FROM hashed;
