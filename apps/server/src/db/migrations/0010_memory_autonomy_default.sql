-- 0010_memory_autonomy_default.sql
-- The familiarity switch (auto_approve_personality_edits) is on by default for all
-- four standing-doc edits except MEMORY.md's own lifecycle. Earlier local builds
-- persisted the old default (false) into ui_prefs_v1; flip it on once here so
-- existing desks follow the new default. Users can still turn it off afterwards.

UPDATE system_meta
SET value = json_set(value, '$.auto_approve_personality_edits', json('true')),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'ui_prefs_v1'
  AND json_valid(value)
  AND json_extract(value, '$.auto_approve_personality_edits') IS NOT 1;
