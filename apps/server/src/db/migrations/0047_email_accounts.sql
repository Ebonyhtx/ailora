-- 0047_email_accounts.sql (ADR-0083 Phase 2)
-- Sender accounts store only non-sensitive routing metadata. The SMTP authorization code
-- lives exclusively in vault/vault.enc behind a cred:// handle; raw secrets never enter the
-- database, logs, or backups.

CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL CHECK (smtp_port BETWEEN 1 AND 65535),
  secure INTEGER NOT NULL DEFAULT 1 CHECK (secure IN (0, 1)),
  username TEXT NOT NULL DEFAULT '',
  vault_handle TEXT NOT NULL CHECK (vault_handle GLOB 'cred://*'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_email_accounts_created
  ON email_accounts(created_at ASC, id ASC);
