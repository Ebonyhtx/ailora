-- Scoped routine pre-approvals (ADR-0031): revocable, action-capped non-payment grants.
ALTER TABLE approval_preapprovals ADD COLUMN routine_id TEXT;
ALTER TABLE approval_preapprovals ADD COLUMN max_actions INTEGER CHECK (max_actions IS NULL OR max_actions > 0);
ALTER TABLE approval_preapprovals ADD COLUMN used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0);
CREATE INDEX IF NOT EXISTS idx_approval_preapprovals_routine
  ON approval_preapprovals(routine_id, connector, destination, use_case, expires_at);

-- Rebuild interaction_cards to admit creation-time routine authorization slips.
CREATE TABLE interaction_cards_v5 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (
    card_kind IN (
      'question', 'form', 'approval', 'theme', 'reminder',
      'browser_session', 'proposal', 'routine_setup'
    )
  ),
  title TEXT,
  questions_json TEXT NOT NULL,
  answers_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'dismissed', 'expired')),
  blocks_presence INTEGER NOT NULL DEFAULT 0 CHECK (blocks_presence IN (0, 1)),
  expires_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO interaction_cards_v5 (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
) SELECT id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
  FROM interaction_cards;
DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_v5 RENAME TO interaction_cards;
CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);
