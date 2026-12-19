-- @verify-foreign-keys
-- Ailora SQLite Forward Migration (0038_presentation_surface_and_bundle.sql)
-- ADR-0069 (Phase 2): presentation surface separation (micro_card vs app_bundle).
--
-- Notes:
-- 1) Additive only: no table rebuild and no rewrite of existing library_items rows.
-- 2) presentation_surface defaults to 'micro_card' for every historical row, preserving
--    existing rendering semantics; bundle rows use artifact_kind 'html_preview' or 'file'
--    plus presentation_surface = 'app_bundle' (the existing artifact_kind CHECK is unchanged).
-- 3) bundle_manifest_json defaults to '{}' for micro_card rows; app_bundle rows store a
--    versioned manifest JSON validated by BundleManifestSchema in application code. No
--    DB-level byte/file caps are imposed here: APP_BUNDLE_MAX_BYTES (64 MiB starting value)
--    and per-file/file-count limits are application-layer constants so large-file spill and
--    future storage evolution can happen without another migration.
-- 4) Backup/restore: existing snapshots use SELECT * FROM library_items, so new columns are
--    included automatically; restore must validate/preserve both columns and fall back to
--    'micro_card' / '{}' for older backups that lack them. Bundle files live under the data
--    directory (data/bundles/<bundle-id>/...) and are packaged/validated alongside the row.
-- 5) Day-0 reset: DELETE FROM library_items removes rows (columns included); Phase 2 reset
--    code must also remove the bundle directory tree (data/bundles) and any staged bundle
--    artifacts, mirroring the existing data/library cleanup.
-- 6) @verify-foreign-keys triggers PRAGMA foreign_key_check inside the migration transaction.

ALTER TABLE library_items
  ADD COLUMN presentation_surface TEXT NOT NULL DEFAULT 'micro_card'
  CHECK (presentation_surface IN ('micro_card', 'app_bundle'));

ALTER TABLE library_items
  ADD COLUMN bundle_manifest_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(bundle_manifest_json));

CREATE INDEX IF NOT EXISTS idx_library_items_presentation_surface
  ON library_items(presentation_surface, created_at DESC);
