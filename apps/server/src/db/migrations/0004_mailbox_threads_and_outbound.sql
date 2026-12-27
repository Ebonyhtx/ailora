-- 0004_mailbox_threads_and_outbound.sql (ADR-0101)
-- Routes verified owner inbound emails into isolated per-email-chain branch threads
-- (`routed_branch`) and adds `outbound_emails` + threading metadata for the dedicated Mailbox workspace.
-- @verify-foreign-keys

CREATE TABLE inbound_emails_next (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('resend', 'agentmail')),
  provider_event_id TEXT NOT NULL,
  svix_id TEXT,
  email_message_id TEXT,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(references_json)),
  from_address TEXT NOT NULL,
  to_addresses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(to_addresses_json)),
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  forwarded_excerpt TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json)),
  auth_spf TEXT NOT NULL DEFAULT 'unknown',
  auth_dkim TEXT NOT NULL DEFAULT 'unknown',
  auth_dmarc TEXT NOT NULL DEFAULT 'unknown',
  sender_trust TEXT NOT NULL CHECK (sender_trust IN ('owner_verified', 'owner_unverified', 'external_untrusted')),
  disposition TEXT NOT NULL CHECK (disposition IN ('routed_branch', 'routed_main', 'digest_only', 'ignored')),
  routed_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  routed_message_id TEXT,
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(account_id, provider_event_id)
) STRICT;

INSERT INTO inbound_emails_next (
  id, account_id, provider, provider_event_id, svix_id,
  email_message_id, in_reply_to, references_json,
  from_address, to_addresses_json, subject, snippet,
  body_text, forwarded_excerpt, attachments_json,
  auth_spf, auth_dkim, auth_dmarc, sender_trust, disposition,
  routed_thread_id, routed_message_id, received_at, created_at
)
SELECT
  id, account_id, provider, provider_event_id, svix_id,
  NULL, NULL, '[]',
  from_address, to_addresses_json, subject, snippet,
  '', '', '[]',
  auth_spf, auth_dkim, auth_dmarc, sender_trust, disposition,
  CASE
    WHEN disposition = 'routed_main' AND EXISTS (SELECT 1 FROM threads WHERE id = 'thread_main')
      THEN 'thread_main'
    ELSE NULL
  END,
  routed_message_id, received_at, created_at
FROM inbound_emails;

DROP TABLE inbound_emails;
ALTER TABLE inbound_emails_next RENAME TO inbound_emails;

CREATE UNIQUE INDEX idx_inbound_emails_svix
  ON inbound_emails(account_id, svix_id)
  WHERE svix_id IS NOT NULL;

CREATE INDEX idx_inbound_emails_account_received
  ON inbound_emails(account_id, received_at DESC, id DESC);

CREATE INDEX idx_inbound_emails_account_routed_recent
  ON inbound_emails(account_id, disposition, created_at DESC);

CREATE INDEX idx_inbound_emails_account_msgid
  ON inbound_emails(account_id, LOWER(email_message_id))
  WHERE email_message_id IS NOT NULL;

CREATE INDEX idx_inbound_emails_routed_thread
  ON inbound_emails(routed_thread_id)
  WHERE routed_thread_id IS NOT NULL;

CREATE TABLE outbound_emails (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES email_accounts(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('smtp', 'resend', 'agentmail')),
  provider_message_id TEXT,
  from_address TEXT NOT NULL,
  to_addresses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(to_addresses_json)),
  cc_addresses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cc_addresses_json)),
  bcc_addresses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(bcc_addresses_json)),
  subject TEXT NOT NULL DEFAULT '',
  body_preview TEXT NOT NULL DEFAULT '',
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  in_reply_to TEXT,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_outbound_emails_sent
  ON outbound_emails(sent_at DESC, id DESC);

CREATE INDEX idx_outbound_emails_account_msgid
  ON outbound_emails(account_id, LOWER(provider_message_id))
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX idx_outbound_emails_thread
  ON outbound_emails(thread_id)
  WHERE thread_id IS NOT NULL;
