-- 0013_watch_routine_links.sql
-- Durable Watch goal <-> routine <-> run links so recurring agent commitments can
-- materialize a tracked goal and every routine-spawned run keeps its routine/goal lineage.

ALTER TABLE routines ADD COLUMN goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_routines_goal ON routines(goal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_routine ON runs(routine_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_goal ON runs(goal_id, created_at DESC);

-- 1. Backfill routines.goal_id from legacy goals.routine_id (single-routine inverse field).
UPDATE routines
SET goal_id = (
  SELECT g.id
  FROM goals g
  WHERE g.routine_id = routines.id
  ORDER BY g.updated_at DESC, g.id ASC
  LIMIT 1
)
WHERE goal_id IS NULL;

-- 2. Backfill routines.goal_id from legacy config_json.goal_id when the goal exists.
UPDATE routines
SET goal_id = CASE
  WHEN json_valid(config_json) = 1
  THEN CAST(json_extract(config_json, '$.goal_id') AS TEXT)
END
WHERE goal_id IS NULL
  AND CASE
    WHEN json_valid(config_json) = 1
    THEN json_extract(config_json, '$.goal_id')
  END IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM goals g
    WHERE g.id = CASE
      WHEN json_valid(routines.config_json) = 1
      THEN CAST(json_extract(routines.config_json, '$.goal_id') AS TEXT)
    END
  );

-- 3. Backfill runs.routine_id from routine idempotency keys (`routine:<routine-id>:...`).
UPDATE runs
SET routine_id = (
  SELECT r.id
  FROM routines r
  WHERE substr(runs.idempotency_key, 1, length('routine:' || r.id || ':')) =
        'routine:' || r.id || ':'
  ORDER BY length(r.id) DESC
  LIMIT 1
)
WHERE routine_id IS NULL
  AND idempotency_key LIKE 'routine:%';

-- 4. Backfill runs.goal_id from the linked routine or legacy run_context.task_meta.goal_id.
UPDATE runs
SET goal_id = COALESCE(
  (SELECT r.goal_id FROM routines r WHERE r.id = runs.routine_id),
  (
    SELECT CASE
      WHEN json_valid(rc.value_json) = 1
      THEN CAST(json_extract(rc.value_json, '$.goal_id') AS TEXT)
    END
    FROM run_context rc
    WHERE rc.run_id = runs.id
      AND rc.key = 'task_meta'
      AND CASE
        WHEN json_valid(rc.value_json) = 1
        THEN json_extract(rc.value_json, '$.goal_id')
      END IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM goals g
        WHERE g.id = CASE
          WHEN json_valid(rc.value_json) = 1
          THEN CAST(json_extract(rc.value_json, '$.goal_id') AS TEXT)
        END
      )
    LIMIT 1
  )
)
WHERE goal_id IS NULL;
