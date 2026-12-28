-- ADR-0110: Soft-delete tombstones for inbound_emails so deleting mail scrubs content/PII
-- while preserving Svix/provider webhook replay deduplication keys and hourly auto-route caps.
ALTER TABLE inbound_emails ADD COLUMN deleted_at TEXT;

CREATE INDEX idx_inbound_emails_active_received
  ON inbound_emails(account_id, received_at DESC, id DESC)
  WHERE deleted_at IS NULL;
