-- ADR-0043 release N+1:
-- 1. freeze the legacy handoff table as archive-only (runtime code has zero reads/writes);
-- 2. flip the persisted release stage to N+1 (must match COMPAT_RELEASE_STAGE).

ALTER TABLE run_handoffs RENAME TO legacy_run_handoffs_archive;

DROP INDEX IF EXISTS idx_run_handoffs_thread;
CREATE INDEX IF NOT EXISTS idx_legacy_run_handoffs_archive_thread
  ON legacy_run_handoffs_archive(thread_id, created_at DESC);

UPDATE compat_cutover
SET stage = 'N+1',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1;
