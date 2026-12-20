-- @requires-foreign-keys-off
-- Ailora SQLite Forward Migration (0040_goal_workspaces.sql)
-- ADR-0072 (Phase 4): unified workspace substrate for Goals & Apps.
--
-- Notes:
-- 1) Rebuilds `threads` to extend `kind` CHECK to ('main', 'branch', 'workspace'),
--    preserving rowids, every existing column/default and all rows. Foreign keys are disabled
--    outside the migration transaction by `@requires-foreign-keys-off`; migrate.ts runs
--    `PRAGMA foreign_key_check` inside the same transaction and restores FK enforcement after.
-- 2) Explicitly preserves/rebuilds all thread-dependent schema objects:
--    - idx_threads_single_main (partial unique index WHERE kind = 'main')
--    - trg_thread_episodes_no_update / trg_thread_episodes_no_direct_delete (0037; bodies
--      reference `threads`, so they are dropped before the rebuild and recreated afterward)
--    - v_active_runs / v_run_cost and indexes on child tables referencing threads are
--      asserted below (rebuilding threads never drops them silently).
-- 3) Additive columns only: goals.workspace_thread_id and boards.workspace_thread_id are
--    nullable TEXT REFERENCES threads(id) ON DELETE SET NULL (lazy creation; zero-scatter
--    routines never create a workspace thread). runs.goal_base_rev is nullable INTEGER; runs
--    is NOT rebuilt (historical rows stay read-only with goal_base_rev NULL).
-- 4) `app_kv` is the single keyed store for board/goal state:
--    owner_kind IN ('board','goal'), key 1..128 (no embedded NUL), valid JSON value,
--    data_class IN ('user_data','telemetry_snapshot','cache'), UTF-8 bytes, optimistic
--    version, updated_at. Existing `boards.config_json.state` entries are copied once into
--    app_kv rows (owner_kind='board', data_class='user_data', version=1, bytes=UTF-8 byte
--    length) for keys of 1..128 characters without NUL. Duplicate JSON keys follow standard
--    JSON.parse last-value-wins semantics and are counted in the migration report. Numeric
--    overflow such as 1e999 is normalized through json_quote() to valid JSON (e.g. 9.0e+999),
--    never silently dropped. A plain INSERT is used (no OR IGNORE): any unexpected constraint
--    failure aborts and rolls back the whole migration instead of losing data.
--    The legacy `config_json.state` block is kept FROZEN as a read-only rollback archive:
--    Phase 4 code reads/writes app_kv only (zero dual-write). Legacy keys outside 1..128
--    chars or containing NUL remain only in that archive and are counted in
--    system_meta.migration_0040_report; no existing board state is rewritten or deleted.
-- 5) Goal CAS tables store metadata only. Blob bytes live on disk under
--    data/goals/<goal-id>/blobs/<sha256> (never in SQLite); app large-value spill lives under
--    data/workspaces/<owner_kind>/<owner_id>/blobs/<sha256> (never in SQLite). No
--    hidden_files/ directory and no per-app database file is introduced.
-- 6) Lifecycle / backup / restore / Day-0 (implemented with the Phase 4 services):
--    - `runs.thread_id REFERENCES threads(id) ON DELETE CASCADE` means deleting a workspace
--      thread would delete its runs. Permanent Goal-subtree or Board deletion MUST therefore,
--      inside one BEGIN IMMEDIATE transaction and after rejecting/stopping active workspace
--      runs: (a) collect the entire Goal subtree IDs (recursive parent_id descent) and every
--      workspace_thread_id; (b) reparent all historical runs from each workspace thread to a
--      visible delivery origin thread (`goals.thread_id` for Goals, the board source run's
--      thread for Boards, each only when it is a main/branch thread that still exists,
--      otherwise `thread_main`) and audit the reparenting; (c) delete all workspace threads
--      (cascading workspace transcripts/messages/episodes/cards/checkpoints as intended);
--      (d) clean goal_workspaces/revisions/files metadata, app_kv rows for every deleted Goal
--      and Board ID, and unreachable blobs under data/goals and data/workspaces; (e) delete
--      the Goals/Boards/routines. Historical runs and library_items.source_run_id survive
--      (runs.goal_id/routine_id become NULL via existing FKs), and formal collection items
--      are preserved by default.
--    - backup includes threads.kind='workspace', app_kv (including data_class), goal CAS
--      tables and CAS/workspace blobs under data/goals and data/workspaces; restore validates
--      sha256/FK/path/manifest, rejects traversal, and never coerces a restored workspace
--      thread into `branch`;
--    - Day-0 reset deletes all threads (cascade clears messages/thread_episodes/etc.),
--      app_kv, goal workspace tables and disk blobs/workspaces.
-- 7) TEMP assertion rows use NOT NULL + CHECK(ok = 1); a NULL/zero/false assertion or any
--    schema/view/index/trigger/FK/row-count failure rolls back the whole migration. TEMP
--    tables are dropped before commit and never enter the durable schema.

-- ============================================================================
-- 0. Snapshot durable row counts/rowid sums for the assertions below
-- ============================================================================

DROP TABLE IF EXISTS temp._migration_0040_before;
CREATE TEMP TABLE _migration_0040_before AS
SELECT
  (SELECT COUNT(*) FROM threads) AS thread_count,
  (SELECT COALESCE(SUM(rowid), 0) FROM threads) AS thread_rowid_sum,
  (SELECT COUNT(*) FROM goals) AS goal_count,
  (SELECT COUNT(*) FROM boards) AS board_count,
  (SELECT COUNT(*) FROM runs) AS run_count,
  (SELECT COUNT(*) FROM routines) AS routine_count;

-- ============================================================================
-- 1. Rebuild `threads` (kind CHECK adds 'workspace'; preserve rowids/columns/rows)
-- ============================================================================

DROP TRIGGER IF EXISTS trg_thread_episodes_no_update;
DROP TRIGGER IF EXISTS trg_thread_episodes_no_direct_delete;

CREATE TABLE threads_workspace_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('main', 'branch', 'workspace')),
  title TEXT NOT NULL,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  parent_message_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO threads_workspace_new (
  rowid, id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at,
  created_at, updated_at
)
SELECT
  rowid, id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at,
  created_at, updated_at
FROM threads;

DROP TABLE threads;
ALTER TABLE threads_workspace_new RENAME TO threads;

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_single_main
  ON threads(kind) WHERE kind = 'main';

CREATE TRIGGER trg_thread_episodes_no_update
BEFORE UPDATE ON thread_episodes
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER trg_thread_episodes_no_direct_delete
BEFORE DELETE ON thread_episodes
WHEN EXISTS (SELECT 1 FROM threads WHERE id = OLD.thread_id)
BEGIN
  SELECT RAISE(ABORT, 'thread_episodes is append-only: DELETE is forbidden while its thread exists');
END;

-- ============================================================================
-- 2. Additive workspace bindings on goals/boards and run base revision
-- ============================================================================

ALTER TABLE goals
  ADD COLUMN workspace_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL;

ALTER TABLE boards
  ADD COLUMN workspace_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL;

ALTER TABLE runs
  ADD COLUMN goal_base_rev INTEGER CHECK (goal_base_rev IS NULL OR goal_base_rev >= 0);

CREATE INDEX IF NOT EXISTS idx_goals_workspace_thread
  ON goals(workspace_thread_id) WHERE workspace_thread_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_boards_workspace_thread
  ON boards(workspace_thread_id) WHERE workspace_thread_id IS NOT NULL;

-- Enforce workspace-thread kind + exclusive ownership at the DB boundary.
CREATE TRIGGER trg_goals_workspace_thread_insert
BEFORE INSERT ON goals
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM goals g
      WHERE g.id <> NEW.id AND g.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM boards b WHERE b.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER trg_goals_workspace_thread_update
BEFORE UPDATE OF workspace_thread_id ON goals
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM goals g
      WHERE g.id <> NEW.id AND g.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM boards b WHERE b.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER trg_boards_workspace_thread_insert
BEFORE INSERT ON boards
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM boards b
      WHERE b.id <> NEW.id AND b.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM goals g WHERE g.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

CREATE TRIGGER trg_boards_workspace_thread_update
BEFORE UPDATE OF workspace_thread_id ON boards
WHEN NEW.workspace_thread_id IS NOT NULL
  AND (
    COALESCE((SELECT kind FROM threads WHERE id = NEW.workspace_thread_id), '') <> 'workspace'
    OR EXISTS (
      SELECT 1 FROM boards b
      WHERE b.id <> NEW.id AND b.workspace_thread_id = NEW.workspace_thread_id
    )
    OR EXISTS (
      SELECT 1 FROM goals g WHERE g.workspace_thread_id = NEW.workspace_thread_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace_thread_id must reference an exclusively owned workspace thread');
END;

-- A workspace thread's kind cannot be demoted while a Goal or Board still binds it.
CREATE TRIGGER trg_threads_workspace_kind_locked
BEFORE UPDATE OF kind ON threads
WHEN OLD.kind = 'workspace'
  AND NEW.kind <> 'workspace'
  AND (
    EXISTS (SELECT 1 FROM goals WHERE workspace_thread_id = OLD.id)
    OR EXISTS (SELECT 1 FROM boards WHERE workspace_thread_id = OLD.id)
  )
BEGIN
  SELECT RAISE(ABORT, 'workspace thread kind cannot change while bound to a goal or board');
END;

-- ============================================================================
-- 3. Goal workspace CAS metadata (blobs live on disk, never in DB)
-- ============================================================================

CREATE TABLE goal_workspaces (
  goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
  head_rev INTEGER NOT NULL DEFAULT 0 CHECK (head_rev >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE goal_workspace_revisions (
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  parent_rev INTEGER CHECK (parent_rev IS NULL OR parent_rev >= 1),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  message_md TEXT,
  created_by_run_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, rev),
  FOREIGN KEY (goal_id, parent_rev)
    REFERENCES goal_workspace_revisions(goal_id, rev) ON DELETE CASCADE,
  CHECK (parent_rev IS NULL OR parent_rev < rev)
) STRICT;

CREATE TABLE goal_files (
  goal_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  path TEXT NOT NULL CHECK (length(path) > 0 AND instr(path, char(0)) = 0),
  blob_sha256 TEXT NOT NULL CHECK (
    length(blob_sha256) = 64
    AND blob_sha256 = lower(blob_sha256)
    AND blob_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, rev, path),
  FOREIGN KEY (goal_id, rev) REFERENCES goal_workspace_revisions(goal_id, rev) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_goal_workspace_revisions_created
  ON goal_workspace_revisions(goal_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_goal_files_blob
  ON goal_files(blob_sha256);

-- head_rev must be 0 (empty tree) or point at an existing revision of the same goal.
CREATE TRIGGER trg_goal_workspaces_head_insert
BEFORE INSERT ON goal_workspaces
WHEN NEW.head_rev <> 0
  AND NOT EXISTS (
    SELECT 1 FROM goal_workspace_revisions
    WHERE goal_id = NEW.goal_id AND rev = NEW.head_rev
  )
BEGIN
  SELECT RAISE(ABORT, 'goal_workspaces.head_rev must be 0 or an existing revision');
END;

CREATE TRIGGER trg_goal_workspaces_head_update
BEFORE UPDATE OF head_rev ON goal_workspaces
WHEN NEW.head_rev <> 0
  AND NOT EXISTS (
    SELECT 1 FROM goal_workspace_revisions
    WHERE goal_id = NEW.goal_id AND rev = NEW.head_rev
  )
BEGIN
  SELECT RAISE(ABORT, 'goal_workspaces.head_rev must be 0 or an existing revision');
END;

-- Revisions are immutable history: a direct delete cannot remove the revision currently
-- referenced by head_rev. Goal deletion cascades are allowed (the goal row is already gone).
CREATE TRIGGER trg_goal_workspace_revisions_no_head_delete
BEFORE DELETE ON goal_workspace_revisions
WHEN EXISTS (SELECT 1 FROM goals WHERE id = OLD.goal_id)
  AND EXISTS (
    SELECT 1 FROM goal_workspaces
    WHERE goal_id = OLD.goal_id AND head_rev = OLD.rev
  )
BEGIN
  SELECT RAISE(ABORT, 'cannot delete a goal revision referenced by head_rev');
END;

-- ============================================================================
-- 4. Unified app_kv table + one-time board legacy state copy
-- ============================================================================

CREATE TABLE app_kv (
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('board', 'goal')),
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 128 AND instr(key, char(0)) = 0),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  data_class TEXT NOT NULL DEFAULT 'user_data'
    CHECK (data_class IN ('user_data', 'telemetry_snapshot', 'cache')),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_app_kv_owner_updated
  ON app_kv(owner_kind, owner_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_kv_data_class_updated
  ON app_kv(data_class, updated_at);

-- Stage normalized legacy state entries (kept TEMP; dropped before commit). Duplicate JSON
-- keys are ranked so the last occurrence wins (matching JSON.parse); every entry is counted in
-- the migration report. json_quote() keeps numeric overflow values JSON-valid (9.0e+999).
DROP TABLE IF EXISTS temp._migration_0040_board_state;
CREATE TEMP TABLE _migration_0040_board_state (
  board_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ord INTEGER NOT NULL,
  key_usable INTEGER NOT NULL CHECK (key_usable IN (0, 1)),
  dup_rank INTEGER NOT NULL CHECK (dup_rank >= 1),
  dup_count INTEGER NOT NULL CHECK (dup_count >= 1)
);

WITH valid_boards AS (
  SELECT id, config_json, updated_at
  FROM boards
  WHERE json_valid(config_json) = 1
    AND CASE
      WHEN json_valid(config_json) = 1 THEN json_type(config_json, '$.state')
      ELSE NULL
    END = 'object'
),
raw_entries AS (
  SELECT
    b.id AS board_id,
    b.updated_at AS updated_at,
    je.rowid AS ord,
    je.key AS key,
    je.type AS value_type,
    je.value AS value
  FROM valid_boards b, json_each(b.config_json, '$.state') je
)
INSERT INTO temp._migration_0040_board_state (
  board_id, key, value_json, updated_at, ord, key_usable, dup_rank, dup_count
)
SELECT
  board_id,
  key,
  CASE value_type
    WHEN 'text' THEN json_quote(value)
    WHEN 'true' THEN 'true'
    WHEN 'false' THEN 'false'
    WHEN 'null' THEN 'null'
    WHEN 'object' THEN json(value)
    WHEN 'array' THEN json(value)
    ELSE json_quote(value)
  END,
  updated_at,
  ord,
  CASE
    WHEN length(key) BETWEEN 1 AND 128 AND instr(key, char(0)) = 0 THEN 1
    ELSE 0
  END,
  ROW_NUMBER() OVER (PARTITION BY board_id, key ORDER BY ord DESC),
  COUNT(*) OVER (PARTITION BY board_id, key)
FROM raw_entries;

-- Plain INSERT (no OR IGNORE): any unexpected invalid value aborts the migration instead of
-- silently dropping data. One normalized row per usable key (last duplicate wins) is inserted.
INSERT INTO app_kv (
  owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at
)
SELECT
  'board', board_id, key, value_json, 'user_data',
  length(CAST(value_json AS BLOB)), 1, updated_at
FROM temp._migration_0040_board_state
WHERE key_usable = 1 AND dup_rank = 1;

INSERT INTO system_meta (key, value, updated_at)
VALUES (
  'migration_0040_report',
  json_object(
    'app_kv_rows', (SELECT COUNT(*) FROM app_kv),
    'board_state_entries_total', (SELECT COUNT(*) FROM temp._migration_0040_board_state),
    'board_state_rows_migrated', (SELECT COUNT(*) FROM app_kv WHERE owner_kind = 'board'),
    'board_state_keys_skipped', (
      SELECT COUNT(*) FROM temp._migration_0040_board_state WHERE key_usable = 0
    ),
    'board_state_duplicate_keys_collapsed', (
      SELECT COUNT(*) FROM temp._migration_0040_board_state
      WHERE key_usable = 1 AND dup_rank > 1
    ),
    'goal_workspaces', (SELECT COUNT(*) FROM goal_workspaces),
    'workspace_threads', (SELECT COUNT(*) FROM threads WHERE kind = 'workspace')
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;

-- ============================================================================
-- 5. sqlite_master / trigger / view / index / FK / count assertions (fail closed)
-- ============================================================================

DROP TABLE IF EXISTS temp._migration_0040_assertions;
CREATE TEMP TABLE _migration_0040_assertions (
  name TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok = 1)
);

INSERT INTO _migration_0040_assertions (name, ok) VALUES
  ('foreign_key_check', NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)),
  ('threads.rows_preserved', (SELECT COUNT(*) FROM threads) = (SELECT thread_count FROM temp._migration_0040_before)),
  ('threads.rowid_sum_preserved', (SELECT COALESCE(SUM(rowid), 0) FROM threads) = (SELECT thread_rowid_sum FROM temp._migration_0040_before)),
  ('goals.rows_preserved', (SELECT COUNT(*) FROM goals) = (SELECT goal_count FROM temp._migration_0040_before)),
  ('boards.rows_preserved', (SELECT COUNT(*) FROM boards) = (SELECT board_count FROM temp._migration_0040_before)),
  ('runs.rows_preserved', (SELECT COUNT(*) FROM runs) = (SELECT run_count FROM temp._migration_0040_before)),
  ('routines.rows_preserved', (SELECT COUNT(*) FROM routines) = (SELECT routine_count FROM temp._migration_0040_before)),
  ('table.threads.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('threads') ORDER BY cid
    )
  ) = 'id,kind,title,parent_thread_id,parent_message_id,pinned,archived_at,created_at,updated_at'),
  ('table.threads.kind_check', instr((
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'
  ), 'workspace') > 0),
  ('index.idx_threads_single_main.exists', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'threads' AND name = 'idx_threads_single_main'
  )),
  ('index.idx_threads_single_main.predicate', instr((
    SELECT sql FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'threads' AND name = 'idx_threads_single_main'
  ), 'WHERE kind = ''main''') > 0),
  ('trigger.trg_thread_episodes_no_update', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND tbl_name = 'thread_episodes' AND name = 'trg_thread_episodes_no_update'
  )),
  ('trigger.trg_thread_episodes_no_direct_delete', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND tbl_name = 'thread_episodes' AND name = 'trg_thread_episodes_no_direct_delete'
  )),
  ('trigger.trg_goals_workspace_thread_insert', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_goals_workspace_thread_insert'
  )),
  ('trigger.trg_goals_workspace_thread_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_goals_workspace_thread_update'
  )),
  ('trigger.trg_boards_workspace_thread_insert', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_boards_workspace_thread_insert'
  )),
  ('trigger.trg_boards_workspace_thread_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_boards_workspace_thread_update'
  )),
  ('trigger.trg_goal_workspaces_head_insert', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_goal_workspaces_head_insert'
  )),
  ('trigger.trg_goal_workspaces_head_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_goal_workspaces_head_update'
  )),
  ('trigger.trg_threads_workspace_kind_locked', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_threads_workspace_kind_locked'
  )),
  ('trigger.trg_goal_workspace_revisions_no_head_delete', EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'trg_goal_workspace_revisions_no_head_delete'
  )),
  ('trigger.trg_audit_logs_no_update', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_audit_logs_no_update'
  )),
  ('trigger.trg_audit_logs_no_delete', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_audit_logs_no_delete'
  )),
  ('view.v_active_runs.exists', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'v_active_runs'
  )),
  ('view.v_active_runs.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('v_active_runs') ORDER BY cid
    )
  ) = 'run_id,thread_id,title,mode,worker_adapter,status,current_round,max_rounds,max_cost_usd,timeout_ms,acceptance_criteria_json,lease_owner,lease_expires_at,created_at,updated_at,step_count,last_step_at,latest_checkpoint_id,latest_checkpoint_at'),
  ('view.v_run_cost.exists', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'v_run_cost'
  )),
  ('index.idx_messages_thread_created', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name = 'idx_messages_thread_created'
  )),
  ('index.idx_thread_episodes_thread_seq', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'thread_episodes' AND name = 'idx_thread_episodes_thread_seq'
  )),
  ('index.idx_thread_pinned_facts_thread_created', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'thread_pinned_facts' AND name = 'idx_thread_pinned_facts_thread_created'
  )),
  ('index.idx_goals_thread', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'goals' AND name = 'idx_goals_thread'
  )),
  ('index.idx_boards_run_deliverable', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'boards' AND name = 'idx_boards_run_deliverable'
  )),
  ('index.idx_routines_due', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'routines' AND name = 'idx_routines_due'
  )),
  ('index.idx_routines_thread', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'routines' AND name = 'idx_routines_thread'
  )),
  ('index.idx_routines_goal', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'routines' AND name = 'idx_routines_goal'
  )),
  ('index.idx_active_streams_thread', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'active_streams' AND name = 'idx_active_streams_thread'
  )),
  ('index.idx_goals_workspace_thread', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'goals' AND name = 'idx_goals_workspace_thread'
  )),
  ('index.idx_boards_workspace_thread', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'boards' AND name = 'idx_boards_workspace_thread'
  )),
  ('index.idx_goal_workspace_revisions_created', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'goal_workspace_revisions' AND name = 'idx_goal_workspace_revisions_created'
  )),
  ('index.idx_goal_files_blob', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'goal_files' AND name = 'idx_goal_files_blob'
  )),
  ('index.idx_app_kv_owner_updated', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'app_kv' AND name = 'idx_app_kv_owner_updated'
  )),
  ('index.idx_app_kv_data_class_updated', EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'app_kv' AND name = 'idx_app_kv_data_class_updated'
  )),
  ('table.goals.workspace_thread_id', EXISTS (
    SELECT 1 FROM pragma_table_info('goals')
    WHERE name = 'workspace_thread_id' AND "notnull" = 0
  )),
  ('table.boards.workspace_thread_id', EXISTS (
    SELECT 1 FROM pragma_table_info('boards')
    WHERE name = 'workspace_thread_id' AND "notnull" = 0
  )),
  ('table.runs.goal_base_rev', EXISTS (
    SELECT 1 FROM pragma_table_info('runs')
    WHERE name = 'goal_base_rev' AND "notnull" = 0
  )),
  ('table.runs.columns', (SELECT COUNT(*) FROM pragma_table_info('runs')) = 45),
  ('fk.goals.workspace_thread_id', EXISTS (
    SELECT 1 FROM pragma_foreign_key_list('goals')
    WHERE "table" = 'threads' AND "from" = 'workspace_thread_id' AND on_delete = 'SET NULL'
  )),
  ('fk.boards.workspace_thread_id', EXISTS (
    SELECT 1 FROM pragma_foreign_key_list('boards')
    WHERE "table" = 'threads' AND "from" = 'workspace_thread_id' AND on_delete = 'SET NULL'
  )),
  ('fk.goal_workspace_revisions.parent_rev', EXISTS (
    SELECT 1 FROM pragma_foreign_key_list('goal_workspace_revisions')
    WHERE "table" = 'goal_workspace_revisions'
      AND "from" = 'parent_rev'
      AND on_delete = 'CASCADE'
  )),
  ('table.goal_workspaces.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('goal_workspaces') ORDER BY cid
    )
  ) = 'goal_id,head_rev,updated_at'),
  ('table.goal_workspace_revisions.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('goal_workspace_revisions') ORDER BY cid
    )
  ) = 'goal_id,rev,parent_rev,manifest_json,message_md,created_by_run_id,created_at'),
  ('table.goal_files.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('goal_files') ORDER BY cid
    )
  ) = 'goal_id,rev,path,blob_sha256,bytes,created_at'),
  ('table.app_kv.columns', (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM pragma_table_info('app_kv') ORDER BY cid
    )
  ) = 'owner_kind,owner_id,key,value_json,data_class,bytes,version,updated_at'),
  ('app_kv.board_state_complete', (
    SELECT COUNT(*) FROM app_kv WHERE owner_kind = 'board'
  ) = (
    SELECT COUNT(*) FROM temp._migration_0040_board_state
    WHERE key_usable = 1 AND dup_rank = 1
  ));

DROP TABLE temp._migration_0040_assertions;
DROP TABLE temp._migration_0040_board_state;
DROP TABLE temp._migration_0040_before;
