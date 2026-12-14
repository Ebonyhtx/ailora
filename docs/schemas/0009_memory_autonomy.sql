-- 0009_memory_autonomy.sql
-- Consent-bounded memory autonomy: personality-proposal cards in the message stream + link back
-- from proposals to their inline slip. The auto-approve preference itself lives in ui_prefs_v1.

-- 1. Interaction cards gain 'proposal' kind for inline identity edit confirmations
CREATE TABLE interaction_cards_v4 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (
    card_kind IN ('question', 'form', 'approval', 'theme', 'reminder', 'browser_session', 'proposal')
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
INSERT INTO interaction_cards_v4 (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
) SELECT id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
  FROM interaction_cards;
DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_v4 RENAME TO interaction_cards;
CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

-- 2. Link personality proposals to their inline stream card
ALTER TABLE personality_proposals ADD COLUMN card_id TEXT;
ALTER TABLE personality_proposals ADD COLUMN card_message_id TEXT;
CREATE INDEX IF NOT EXISTS idx_personality_proposals_card
  ON personality_proposals(card_message_id);
