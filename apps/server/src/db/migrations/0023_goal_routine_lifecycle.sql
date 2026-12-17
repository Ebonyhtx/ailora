-- @requires-foreign-keys-off
-- 0023_goal_routine_lifecycle.sql
-- ADR-0038 §1 amendment (1217 plan 3.4):
-- 1. routines gains paused_by / resume_enabled lifecycle fields so closing/archiving a
--    Watch goal hides and disables linked routines while keeping the link; reopening the
--    goal restores only previously enabled routines. Deleting a goal deletes its routines.
-- 2. Backfill canonical routines.goal_id from legacy pointers, restore high-confidence
--    goal-lifecycle-detached orphans, then remove config_json.goal_id.
-- 3. Rebuild goals to drop the legacy single-routine `routine_id` column while preserving
--    rowid, all remaining columns, thread ownership and indexes.

ALTER TABLE routines ADD COLUMN paused_by TEXT
  CHECK (paused_by IS NULL OR paused_by = 'goal_lifecycle');
ALTER TABLE routines ADD COLUMN resume_enabled INTEGER
  CHECK (resume_enabled IS NULL OR resume_enabled IN (0, 1));

-- 1. Canonical backfill from legacy goals.routine_id (single-routine inverse pointer).
UPDATE routines
SET goal_id = (
  SELECT g.id
  FROM goals g
  WHERE g.routine_id = routines.id
  ORDER BY g.updated_at DESC, g.id ASC
  LIMIT 1
)
WHERE goal_id IS NULL;

-- 2. Canonical backfill from legacy config_json.goal_id when the goal exists.
UPDATE routines
SET goal_id = CAST(json_extract(config_json, '$.goal_id') AS TEXT)
WHERE goal_id IS NULL
  AND json_valid(config_json) = 1
  AND json_type(config_json, '$.goal_id') = 'text'
  AND EXISTS (
    SELECT 1
    FROM goals g
    WHERE g.id = CAST(json_extract(routines.config_json, '$.goal_id') AS TEXT)
  );

-- 3. High-confidence restoration of routines previously closed + detached by goal lifecycle:
--    goal still exists as done/archived in the same thread, the latest routine.updated event is
--    the goal_completed/goal_archived pause event with previous_goal_id, there is no earlier
--    evidence of the routine being manually paused, and all canonical/legacy bindings are empty.
UPDATE routines
SET
  goal_id = (
    SELECT CAST(json_extract(e.payload_json, '$.previous_goal_id') AS TEXT)
    FROM event_log e
    WHERE e.entity_type = 'routine'
      AND e.entity_id = routines.id
      AND e.event_type = 'routine.updated'
      AND json_valid(e.payload_json) = 1
      AND json_extract(e.payload_json, '$.paused_reason') IN ('goal_completed', 'goal_archived')
    ORDER BY e.seq DESC
    LIMIT 1
  ),
  paused_by = 'goal_lifecycle',
  resume_enabled = 1
WHERE paused_by IS NULL
  AND enabled = 0
  AND goal_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM goals lg WHERE lg.routine_id = routines.id)
  AND NOT (
    json_valid(config_json) = 1
    AND json_type(config_json, '$.goal_id') IS NOT NULL
    AND json_extract(config_json, '$.goal_id') IS NOT NULL
  )
  AND EXISTS (
    SELECT 1
    FROM event_log e
    JOIN goals g ON g.id = CAST(json_extract(e.payload_json, '$.previous_goal_id') AS TEXT)
    WHERE e.entity_type = 'routine'
      AND e.entity_id = routines.id
      AND e.event_type = 'routine.updated'
      AND json_valid(e.payload_json) = 1
      AND json_extract(e.payload_json, '$.paused_reason') IN ('goal_completed', 'goal_archived')
      AND json_extract(e.payload_json, '$.previous_goal_id') IS NOT NULL
      AND g.status IN ('done', 'archived')
      AND g.thread_id = routines.thread_id
      -- The pause event must be the latest recorded routine.updated event.
      AND NOT EXISTS (
        SELECT 1
        FROM event_log later
        WHERE later.entity_type = 'routine'
          AND later.entity_id = routines.id
          AND later.event_type = 'routine.updated'
          AND later.seq > e.seq
      )
      -- No earlier event may show the routine was manually disabled before the goal closed.
      AND NOT EXISTS (
        SELECT 1
        FROM event_log prior
        WHERE prior.entity_type = 'routine'
          AND prior.entity_id = routines.id
          AND prior.event_type = 'routine.updated'
          AND prior.seq < e.seq
          AND json_valid(prior.payload_json) = 1
          AND json_extract(prior.payload_json, '$.enabled') = 0
      )
  );

-- 4. Remove the legacy config_json.goal_id key now that routines.goal_id is authoritative.
UPDATE routines
SET config_json = json_remove(config_json, '$.goal_id')
WHERE json_valid(config_json) = 1
  AND json_type(config_json, '$.goal_id') IS NOT NULL;

-- 5. Rebuild goals without the legacy routine_id column (FKs are off for the rebuild).
CREATE TABLE goals_lifecycle_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tracker', 'goal')),
  parent_id TEXT REFERENCES goals(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subtitle TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  notes_md TEXT,
  thread_id TEXT NOT NULL DEFAULT 'thread_main'
) STRICT;

INSERT INTO goals_lifecycle_new (
  rowid, id, kind, parent_id, title, subtitle, status, created_at, updated_at, notes_md, thread_id
)
SELECT
  rowid, id, kind, parent_id, title, subtitle, status, created_at, updated_at, notes_md, thread_id
FROM goals;

DROP TABLE goals;
ALTER TABLE goals_lifecycle_new RENAME TO goals;

CREATE INDEX IF NOT EXISTS idx_goals_thread ON goals(thread_id, status, updated_at DESC);

-- 6. Machine-readable migration report (verifiable via system_meta.migration_0023_report).
INSERT INTO system_meta (key, value, updated_at)
VALUES (
  'migration_0023_report',
  json_object(
    'goal_linked_routines', (SELECT COUNT(*) FROM routines WHERE goal_id IS NOT NULL),
    'restored_goal_lifecycle_routines',
      (SELECT COUNT(*) FROM routines WHERE paused_by = 'goal_lifecycle' AND resume_enabled = 1),
    'unbound_routines', (SELECT COUNT(*) FROM routines WHERE goal_id IS NULL)
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
