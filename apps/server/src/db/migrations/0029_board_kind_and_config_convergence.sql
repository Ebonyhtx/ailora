-- @requires-foreign-keys-off
-- 0029_board_kind_and_config_convergence.sql
-- Board model convergence (1217 plan 5.2 C4):
-- Boards only materialize the `html_app` kind; normalize historical rows and remove the
-- dead declarative `data_bindings` / `allowed_actions` keys from persisted config_json.

CREATE TABLE boards_converged (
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
) STRICT;

INSERT INTO boards_converged (
  rowid, id, slug, title, icon, kind, pinned_to_rail, sort_order,
  entry_library_item_id, config_json, archived_to_home_at, created_at, updated_at,
  deleted_at, source_run_id, deliverable_key
)
SELECT
  rowid, id, slug, title, icon, 'html_app', pinned_to_rail, sort_order,
  entry_library_item_id,
  CASE
    WHEN json_valid(config_json) = 1 AND json_type(config_json) = 'object'
      THEN json_remove(config_json, '$.data_bindings', '$.allowed_actions')
    ELSE config_json
  END,
  archived_to_home_at, created_at, updated_at, deleted_at, source_run_id, deliverable_key
FROM boards;

DROP TABLE boards;
ALTER TABLE boards_converged RENAME TO boards;

CREATE INDEX IF NOT EXISTS idx_boards_rail ON boards(pinned_to_rail, sort_order);
CREATE INDEX IF NOT EXISTS idx_boards_deleted ON boards(deleted_at, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_boards_run_deliverable
  ON boards(source_run_id, deliverable_key)
  WHERE source_run_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_boards_source_run ON boards(source_run_id, updated_at DESC);
