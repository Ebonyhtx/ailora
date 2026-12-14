-- 0004_trash_and_runtime_evolution.sql
-- Adds soft-delete support for HTML apps/boards (30-day recycle bin) and Goal research briefs.

ALTER TABLE boards ADD COLUMN deleted_at TEXT;

ALTER TABLE goals ADD COLUMN notes_md TEXT;

CREATE INDEX IF NOT EXISTS idx_library_deleted ON library_items(deleted_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_boards_deleted ON boards(deleted_at, updated_at DESC);
