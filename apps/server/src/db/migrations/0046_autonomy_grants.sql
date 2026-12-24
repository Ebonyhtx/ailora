-- 0046_autonomy_grants.sql (ADR-0083)
-- Unified scoped autonomy ledger. Runtime readonly/search/package/project/browser grants are
-- migrated from legacy tables, then capability_grants and browser_session_grants are dropped.
-- approval_preapprovals remains only for payment range pre-approvals (<=15 min + fresh once).
-- @verify-foreign-keys

CREATE TABLE IF NOT EXISTS autonomy_grants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('project','email_recipient','site','read_source','package_set')),
  scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
  constraints_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(constraints_json)),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('routine_setup','approval_remember','legacy_migration')),
  source_ref TEXT,
  created_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  max_actions INTEGER CHECK (max_actions IS NULL OR max_actions > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  last_used_at TEXT,
  revoked_at TEXT,
  revoked_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_autonomy_grants_active
  ON autonomy_grants(kind, revoked_at, expires_at);

-- Server-generated offers bind approval/routine cards to this ledger. Old rows keep NULL and
-- fall back to single-use decisions only. The migration runner records applied versions in
-- `schema_migrations` and refuses to re-apply them, so this ALTER runs exactly once per DB.
ALTER TABLE approvals ADD COLUMN context_json TEXT;

-- Legacy run/always approvals are history only (ADR-0083). Expire active rows with an audit
-- trail so an explicit approval_id can never reuse an old standing scope.
INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
SELECT
  'aud_legacy_scope_' || a.id,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system:migration:0046',
  'approval',
  'approval.legacy_scope_expired',
  a.id,
  json_object(
    'connector', a.connector,
    'destination', a.destination,
    'use_case', a.use_case,
    'scope', a.scope,
    'previous_status', a.status,
    'reason', 'legacy_scope_history_only'
  )
FROM approvals a
WHERE a.scope IN ('run', 'always')
  AND a.status IN ('pending', 'approved');

UPDATE approvals
SET status = 'expired',
    decided_at = COALESCE(decided_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE scope IN ('run', 'always')
  AND status IN ('pending', 'approved');

-- 1. Legacy capability_grants -> read_source / package_set / project
INSERT OR IGNORE INTO autonomy_grants (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  'ag_mig_cap_' || cg.id,
  'read_source',
  json_object(
    'connector',
    CASE lower(trim(cg.connector))
      WHEN 'web' THEN 'web'
      WHEN 'mcp' THEN 'mcp'
      ELSE 'http'
    END,
    'destinations', json_array(
      CASE
        WHEN lower(trim(cg.connector)) IN ('http', 'web') THEN lower(trim(cg.destination))
        ELSE trim(cg.destination)
      END
    )
  ),
  '{}',
  'legacy_migration',
  'capability_grants:' || cg.id,
  cg.granted_by_device_id,
  cg.created_at,
  NULL,
  NULL,
  cg.use_count,
  cg.last_used_at,
  cg.revoked_at,
  NULL
FROM capability_grants cg
WHERE cg.use_case IN ('worker_web_fetch', 'worker_web_search', 'interaction_web_read')
  AND length(trim(cg.destination)) > 0
  AND instr(cg.destination, ' ') = 0
  AND instr(cg.destination, char(9)) = 0
  AND instr(cg.destination, char(10)) = 0
  AND instr(cg.destination, char(13)) = 0
  AND instr(cg.destination, '\') = 0
  AND instr(cg.destination, '*') = 0
  AND instr(cg.destination, '?') = 0
  AND instr(cg.destination, '#') = 0
  AND (
    lower(trim(cg.connector)) = 'mcp'
    OR (
      instr(cg.destination, '/') = 0
      AND instr(cg.destination, '@') = 0
    )
  );

INSERT OR IGNORE INTO autonomy_grants (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  'ag_mig_cap_' || cg.id,
  'package_set',
  json_object('project_key', '', 'package_identity', cg.destination),
  '{}',
  'legacy_migration',
  'capability_grants:' || cg.id,
  cg.granted_by_device_id,
  cg.created_at,
  NULL,
  NULL,
  cg.use_count,
  cg.last_used_at,
  cg.revoked_at,
  NULL
FROM capability_grants cg
WHERE cg.use_case = 'worker_package_install'
  AND cg.destination GLOB 'package:*:*@*'
  AND length(cg.destination) >= 20
  AND length(cg.destination) <= 400
  AND instr(cg.destination, ' ') = 0
  AND instr(cg.destination, char(9)) = 0
  AND instr(cg.destination, char(10)) = 0
  AND instr(cg.destination, char(13)) = 0
  AND instr(cg.destination, '\') = 0
  AND instr(cg.destination, '*') = 0
  AND instr(cg.destination, '?') = 0
  AND instr(cg.destination, '#') = 0
  AND instr(cg.destination, '@') > 0
  AND instr(substr(cg.destination, 9), ':') > 0
  AND instr(substr(cg.destination, instr(cg.destination, '@') + 1), '@') = 0
  AND length(substr(cg.destination, instr(cg.destination, '@') + 1)) BETWEEN 16 AND 64
  AND substr(cg.destination, instr(cg.destination, '@') + 1) NOT GLOB '*[^0-9a-f]*'
  AND length(substr(cg.destination, 9, instr(substr(cg.destination, 9), ':') - 1)) > 0
  AND substr(cg.destination, 9, instr(substr(cg.destination, 9), ':') - 1) NOT GLOB '*[^a-z0-9.+-]*'
  AND length(
    substr(
      cg.destination,
      9 + instr(substr(cg.destination, 9), ':'),
      instr(cg.destination, '@') - 9 - instr(substr(cg.destination, 9), ':')
    )
  ) > 0
  AND substr(
    cg.destination,
    9 + instr(substr(cg.destination, 9), ':'),
    instr(cg.destination, '@') - 9 - instr(substr(cg.destination, 9), ':')
  ) NOT GLOB '*[^A-Za-z0-9._-]*';

INSERT OR IGNORE INTO autonomy_grants (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  'ag_mig_cap_' || cg.id,
  'project',
  json_object(
    'target_kind', 'goal_workspace',
    'goal_id', substr(substr(cg.destination, 6), 1, instr(substr(cg.destination, 6), ':') - 1),
    'base_rel_path', substr(substr(cg.destination, 6), instr(substr(cg.destination, 6), ':') + 1)
  ),
  '{}',
  'legacy_migration',
  'capability_grants:' || cg.id,
  cg.granted_by_device_id,
  cg.created_at,
  NULL,
  NULL,
  cg.use_count,
  cg.last_used_at,
  cg.revoked_at,
  NULL
FROM capability_grants cg
WHERE cg.use_case IN (
    'worker_shell_exec', 'worker_shell_job', 'worker_test_run',
    'worker_build_run', 'worker_acceptance_check'
  )
  AND cg.destination GLOB 'goal:*:*'
  AND instr(cg.destination, '..') = 0
  AND instr(cg.destination, '\') = 0
  AND instr(cg.destination, '%') = 0
  AND instr(cg.destination, '*') = 0
  AND instr(cg.destination, '?') = 0
  AND instr(cg.destination, '#') = 0
  AND instr(substr(cg.destination, 6), ':') > 1
  AND substr(
    substr(cg.destination, 6),
    instr(substr(cg.destination, 6), ':') + 1
  ) <> ''
  AND substr(
    substr(cg.destination, 6),
    instr(substr(cg.destination, 6), ':') + 1
  ) NOT GLOB '/*'
  AND substr(
    substr(cg.destination, 6),
    instr(substr(cg.destination, 6), ':') + 1
  ) NOT GLOB '*/'
  AND instr(substr(cg.destination, 6), '//') = 0;

INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
SELECT
  'aud_mig_cap_' || cg.id,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system:migration:0046',
  'approval',
  'autonomy_grant.migration_skipped',
  'capability_grants:' || cg.id,
  json_object(
    'old_table', 'capability_grants',
    'use_case', cg.use_case,
    'reason', 'unmapped_or_dead_fail_closed'
  )
FROM capability_grants cg
WHERE NOT EXISTS (
  SELECT 1 FROM autonomy_grants ag WHERE ag.id = 'ag_mig_cap_' || cg.id
);

-- 2. Legacy approval_preapprovals -> read_source (active read-only rows only)
INSERT OR IGNORE INTO autonomy_grants (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  'ag_mig_pre_' || ap.id,
  'read_source',
  json_object(
    'connector',
    CASE lower(trim(ap.connector))
      WHEN 'web' THEN 'web'
      WHEN 'mcp' THEN 'mcp'
      ELSE 'http'
    END,
    'destinations', json_array(
      CASE
        WHEN lower(trim(ap.connector)) IN ('http', 'web') THEN lower(trim(ap.destination))
        ELSE trim(ap.destination)
      END
    )
  ),
  CASE
    WHEN ap.routine_id IS NOT NULL THEN json_object('routine_id', ap.routine_id)
    ELSE '{}'
  END,
  'legacy_migration',
  'approval_preapprovals:' || ap.id,
  ap.granted_by_device_id,
  ap.created_at,
  ap.expires_at,
  ap.max_actions,
  COALESCE(ap.used_count, 0),
  NULL,
  ap.revoked_at,
  NULL
FROM approval_preapprovals ap
WHERE ap.revoked_at IS NULL
  AND ap.merchant IS NULL
  AND ap.max_amount_usd IS NULL
  AND ap.use_case IN ('worker_web_fetch', 'worker_web_search', 'interaction_web_read')
  AND ap.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  AND length(trim(ap.destination)) > 0
  AND instr(ap.destination, ' ') = 0
  AND instr(ap.destination, char(9)) = 0
  AND instr(ap.destination, char(10)) = 0
  AND instr(ap.destination, char(13)) = 0
  AND instr(ap.destination, '\') = 0
  AND instr(ap.destination, '*') = 0
  AND instr(ap.destination, '?') = 0
  AND instr(ap.destination, '#') = 0
  AND (
    lower(trim(ap.connector)) = 'mcp'
    OR (
      instr(ap.destination, '/') = 0
      AND instr(ap.destination, '@') = 0
    )
  );

INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
SELECT
  'aud_mig_pre_skip_' || ap.id,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system:migration:0046',
  'approval',
  'autonomy_grant.migration_skipped',
  'approval_preapprovals:' || ap.id,
  json_object(
    'old_table', 'approval_preapprovals',
    'use_case', ap.use_case,
    'reason', 'non_payment_non_read_fail_closed'
  )
FROM approval_preapprovals ap
WHERE ap.revoked_at IS NULL
  AND ap.merchant IS NULL
  AND ap.max_amount_usd IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM autonomy_grants ag WHERE ag.id = 'ag_mig_pre_' || ap.id
  );

-- Non-payment pre-approvals no longer exist at runtime; keep history but revoke them.
UPDATE approval_preapprovals
SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE revoked_at IS NULL
  AND merchant IS NULL
  AND max_amount_usd IS NULL;

-- 3. Legacy browser_session_grants -> site (run-scoped legacy click/type only)
INSERT OR IGNORE INTO autonomy_grants (
  id, kind, scope_json, constraints_json, source_kind, source_ref,
  created_by_device_id, created_at, expires_at, max_actions, used_count,
  last_used_at, revoked_at, revoked_by_device_id
)
SELECT
  'ag_mig_bsg_' || bsg.id,
  'site',
  json_object(
    'connector', 'browser',
    'origin',
    CASE
      WHEN lower(substr(bsg.site, 1, 8)) = 'https://' THEN lower(rtrim(bsg.site, '/'))
      WHEN lower(substr(bsg.site, 1, 7)) = 'http://' THEN lower(rtrim(bsg.site, '/'))
      ELSE 'https://' || lower(rtrim(bsg.site, '/'))
    END
  ),
  json_object('run_id', bsg.run_id, 'legacy_action_class', bsg.action_class),
  'legacy_migration',
  'browser_session_grants:' || bsg.id,
  bsg.granted_by_device_id,
  bsg.created_at,
  COALESCE(
    bsg.expires_at,
    strftime('%Y-%m-%dT%H:%M:%fZ', bsg.created_at, '+24 hours')
  ),
  NULL,
  0,
  NULL,
  bsg.revoked_at,
  NULL
FROM browser_session_grants bsg
WHERE length(trim(bsg.site)) > 0
  AND bsg.site NOT GLOB '*[*?]*'
  AND instr(bsg.site, ' ') = 0
  AND instr(bsg.site, '\') = 0
  AND instr(
    CASE
      WHEN lower(substr(bsg.site, 1, 8)) = 'https://' THEN substr(bsg.site, 9)
      WHEN lower(substr(bsg.site, 1, 7)) = 'http://' THEN substr(bsg.site, 8)
      ELSE bsg.site
    END,
    '/'
  ) = 0
  AND (
    bsg.expires_at IS NOT NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', bsg.created_at, '+24 hours') IS NOT NULL
  );

INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
SELECT
  'aud_mig_bsg_' || bsg.id,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system:migration:0046',
  'approval',
  'autonomy_grant.migration_skipped',
  'browser_session_grants:' || bsg.id,
  json_object(
    'old_table', 'browser_session_grants',
    'site', bsg.site,
    'reason', 'invalid_or_unparseable_site_fail_closed'
  )
FROM browser_session_grants bsg
WHERE NOT EXISTS (
  SELECT 1 FROM autonomy_grants ag WHERE ag.id = 'ag_mig_bsg_' || bsg.id
);

DROP TABLE IF EXISTS capability_grants;
DROP TABLE IF EXISTS browser_session_grants;

INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
VALUES (
  'aud_mig_0046_summary',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system:migration:0046',
  'approval',
  'autonomy_grant.migrated',
  'autonomy_grants',
  json_object(
    'read_source', (SELECT COUNT(*) FROM autonomy_grants WHERE kind = 'read_source'),
    'package_set', (SELECT COUNT(*) FROM autonomy_grants WHERE kind = 'package_set'),
    'project', (SELECT COUNT(*) FROM autonomy_grants WHERE kind = 'project'),
    'site', (SELECT COUNT(*) FROM autonomy_grants WHERE kind = 'site')
  )
);
