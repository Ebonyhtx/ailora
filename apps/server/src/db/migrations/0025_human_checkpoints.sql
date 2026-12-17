-- ADR-0050: durable, non-expiring human checkpoints raised by workers or the runtime spend gate.
-- Cards are persisted as `messages` rows with role='card' (payload kind='checkpoint'); checkpoints
-- deliberately do not write `interaction_cards` (its closed card_kind CHECK remains unchanged).
CREATE TABLE human_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  card_message_id TEXT NOT NULL UNIQUE,
  checkpoint_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'direction', 'aesthetic', 'spend', 'delivery', 'custom')),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
  allow_comment INTEGER NOT NULL DEFAULT 1 CHECK (allow_comment IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected', 'cancelled'
  )),
  decision_comment TEXT,
  decided_by_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  decided_at TEXT,
  consumed_at TEXT,
  spend_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(spend_json)),
  payment_request_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payment_request_json)),
  spend_fingerprint TEXT,
  linked_approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  injected_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_human_checkpoints_run ON human_checkpoints(run_id, status, created_at);
CREATE INDEX idx_human_checkpoints_thread ON human_checkpoints(thread_id, status, created_at);
CREATE INDEX idx_human_checkpoints_key
  ON human_checkpoints(run_id, checkpoint_key, created_at DESC);
