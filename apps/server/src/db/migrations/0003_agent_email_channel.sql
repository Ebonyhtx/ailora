-- 0003_agent_email_channel.sql (ADR-0100)
-- Extends email_accounts for multi-provider no-card agent email channels (Resend, AgentMail, SMTP)
-- and adds a deduplicated inbound_emails ledger with cryptographic auth verdicts.
-- @verify-foreign-keys

ALTER TABLE email_accounts
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'smtp'
  CHECK (provider IN ('smtp', 'resend', 'agentmail'));

ALTER TABLE email_accounts
  ADD COLUMN inbound_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (inbound_enabled IN (0, 1));

ALTER TABLE email_accounts
  ADD COLUMN webhook_secret_handle TEXT DEFAULT NULL
  CHECK (webhook_secret_handle IS NULL OR webhook_secret_handle GLOB 'cred://email_wh_*');

ALTER TABLE email_accounts
  ADD COLUMN bound_owner_emails_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(bound_owner_emails_json));

ALTER TABLE email_accounts
  ADD COLUMN owner_auto_route INTEGER NOT NULL DEFAULT 1
  CHECK (owner_auto_route IN (0, 1));

CREATE TABLE inbound_emails (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('resend', 'agentmail')),
  provider_event_id TEXT NOT NULL,
  svix_id TEXT,
  from_address TEXT NOT NULL,
  to_addresses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(to_addresses_json)),
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  auth_spf TEXT NOT NULL DEFAULT 'unknown',
  auth_dkim TEXT NOT NULL DEFAULT 'unknown',
  auth_dmarc TEXT NOT NULL DEFAULT 'unknown',
  sender_trust TEXT NOT NULL CHECK (sender_trust IN ('owner_verified', 'owner_unverified', 'external_untrusted')),
  disposition TEXT NOT NULL CHECK (disposition IN ('routed_main', 'digest_only', 'ignored')),
  routed_message_id TEXT,
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(account_id, provider_event_id)
) STRICT;

CREATE UNIQUE INDEX idx_inbound_emails_svix
  ON inbound_emails(account_id, svix_id)
  WHERE svix_id IS NOT NULL;

CREATE INDEX idx_inbound_emails_account_received
  ON inbound_emails(account_id, received_at DESC, id DESC);

CREATE INDEX idx_inbound_emails_account_routed_recent
  ON inbound_emails(account_id, disposition, created_at DESC);
