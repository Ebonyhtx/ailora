-- 0045_goal_workspace_readme.sql
-- ADR-0079: deterministic managed directory self-description per long-term Goal workspace.
--
-- The managed file uses a dedicated path (`AILORA_README.md`), never overwriting a user's
-- handwritten README.md. Content is derived from the current Goal head files and lives in
-- its own table so maintenance never synthesizes commits/revisions or mutates `goal_files`.

CREATE TABLE IF NOT EXISTS goal_workspace_readme (
  goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 400),
  rev INTEGER NOT NULL CHECK (rev >= 0),
  content_md TEXT NOT NULL CHECK (length(content_md) BETWEEN 1 AND 4096),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  bytes INTEGER NOT NULL CHECK (bytes >= 1 AND bytes <= 2048),
  generated_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS goal_readme_search_pending_ai
AFTER INSERT ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_readme_search_pending_au
AFTER UPDATE OF path, rev, content_md ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', NEW.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS goal_readme_search_pending_ad
AFTER DELETE ON goal_workspace_readme
BEGIN
  INSERT INTO search_index_pending (entity_kind, entity_id)
  VALUES ('workspace_file', OLD.goal_id)
  ON CONFLICT(entity_kind, entity_id) DO NOTHING;
END;

INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
SELECT 'workspace_file', goal_id FROM goal_workspaces;
