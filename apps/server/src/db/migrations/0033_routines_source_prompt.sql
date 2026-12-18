-- Ailora SQLite Forward Migration (0033_routines_source_prompt.sql)
-- ADR-0067: routines store the user's verbatim source prompt separately from model notes.
-- Legacy rows keep NULL and fall back to config_json.intent on read; deleting the source
-- message preserves the verbatim text and clears only the optional reference.

ALTER TABLE routines ADD COLUMN source_text TEXT;
ALTER TABLE routines ADD COLUMN source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_routines_source_message ON routines(source_message_id);
