-- Ailora SQLite Forward Migration (0035_vault_origin_and_browser_hardening.sql)
-- ADR-0064: normalized exact-origin binding for personal vault credential autofill.
-- ADR-0065 prerequisites: TTL column for same-run browser session grants.

ALTER TABLE personal_vault_items ADD COLUMN origin TEXT;

CREATE INDEX IF NOT EXISTS idx_personal_vault_origin
  ON personal_vault_items(origin);

-- Best-effort backfill for legacy absolute http(s) site_url values. Rows whose legacy
-- free-text site_url is not a valid absolute URL remain NULL until edited/updated (they are
-- never auto-filled because autofill requires an exact non-null origin match).
UPDATE personal_vault_items
SET origin = lower(
  CASE
    WHEN lower(trim(site_url)) LIKE 'https://%' THEN 'https://' ||
      CASE
        WHEN MIN(
          CASE WHEN instr(substr(trim(site_url), 9), '/') > 0 THEN instr(substr(trim(site_url), 9), '/') ELSE 9999 END,
          CASE WHEN instr(substr(trim(site_url), 9), '?') > 0 THEN instr(substr(trim(site_url), 9), '?') ELSE 9999 END,
          CASE WHEN instr(substr(trim(site_url), 9), '#') > 0 THEN instr(substr(trim(site_url), 9), '#') ELSE 9999 END
        ) = 9999 THEN substr(trim(site_url), 9)
        ELSE substr(
          substr(trim(site_url), 9),
          1,
          MIN(
            CASE WHEN instr(substr(trim(site_url), 9), '/') > 0 THEN instr(substr(trim(site_url), 9), '/') ELSE 9999 END,
            CASE WHEN instr(substr(trim(site_url), 9), '?') > 0 THEN instr(substr(trim(site_url), 9), '?') ELSE 9999 END,
            CASE WHEN instr(substr(trim(site_url), 9), '#') > 0 THEN instr(substr(trim(site_url), 9), '#') ELSE 9999 END
          ) - 1
        )
      END
    WHEN lower(trim(site_url)) LIKE 'http://%' THEN 'http://' ||
      CASE
        WHEN MIN(
          CASE WHEN instr(substr(trim(site_url), 8), '/') > 0 THEN instr(substr(trim(site_url), 8), '/') ELSE 9999 END,
          CASE WHEN instr(substr(trim(site_url), 8), '?') > 0 THEN instr(substr(trim(site_url), 8), '?') ELSE 9999 END,
          CASE WHEN instr(substr(trim(site_url), 8), '#') > 0 THEN instr(substr(trim(site_url), 8), '#') ELSE 9999 END
        ) = 9999 THEN substr(trim(site_url), 8)
        ELSE substr(
          substr(trim(site_url), 8),
          1,
          MIN(
            CASE WHEN instr(substr(trim(site_url), 8), '/') > 0 THEN instr(substr(trim(site_url), 8), '/') ELSE 9999 END,
            CASE WHEN instr(substr(trim(site_url), 8), '?') > 0 THEN instr(substr(trim(site_url), 8), '?') ELSE 9999 END,
            CASE WHEN instr(substr(trim(site_url), 8), '#') > 0 THEN instr(substr(trim(site_url), 8), '#') ELSE 9999 END
          ) - 1
        )
      END
  END
)
WHERE origin IS NULL
  AND (
    lower(trim(site_url)) LIKE 'https://%'
    OR lower(trim(site_url)) LIKE 'http://%'
  );

-- Strip default ports from backfilled origins so they match the canonical runtime origin.
UPDATE personal_vault_items
SET origin = CASE
  WHEN origin LIKE 'https://%:443' THEN substr(origin, 1, length(origin) - 4)
  WHEN origin LIKE 'http://%:80' THEN substr(origin, 1, length(origin) - 3)
  ELSE origin
END
WHERE origin IS NOT NULL;

-- Invalid legacy URL forms (empty host, userinfo, wildcard, whitespace) are left unmatched
-- instead of exposing userinfo or wildcard text through vault metadata.
UPDATE personal_vault_items
SET origin = NULL
WHERE origin IS NOT NULL
  AND (
    origin IN ('https://', 'http://')
    OR instr(origin, '@') > 0
    OR instr(origin, '*') > 0
    OR instr(origin, ' ') > 0
    OR instr(origin, char(9)) > 0
    OR instr(origin, char(10)) > 0
    OR instr(origin, char(13)) > 0
  );

ALTER TABLE browser_session_grants ADD COLUMN expires_at TEXT;

-- Existing session grants receive a 24-hour TTL from their creation time; rows with an
-- unparseable timestamp stay NULL and are treated as inactive by active lookups.
UPDATE browser_session_grants
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+24 hours')
WHERE expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_browser_session_grants_expiry
  ON browser_session_grants(expires_at);
