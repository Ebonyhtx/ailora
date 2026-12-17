-- ADR-0050 (D4/D12): approvals gain optional spend-checkpoint binding fields, dismissal
-- persistence for expired cards, and reissue lineage. Existing approvals remain valid with NULLs.
ALTER TABLE approvals ADD COLUMN checkpoint_id TEXT REFERENCES human_checkpoints(id) ON DELETE SET NULL;
ALTER TABLE approvals ADD COLUMN spend_fingerprint TEXT;
ALTER TABLE approvals ADD COLUMN dismissed_at TEXT;
ALTER TABLE approvals ADD COLUMN dismissed_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL;
ALTER TABLE approvals ADD COLUMN reissued_from_approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_approvals_checkpoint ON approvals(checkpoint_id);
CREATE INDEX IF NOT EXISTS idx_approvals_reissued_from ON approvals(reissued_from_approval_id);
