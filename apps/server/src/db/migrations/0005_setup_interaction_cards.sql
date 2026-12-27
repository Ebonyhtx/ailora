-- 0005_setup_interaction_cards.sql (ADR-0103)
-- Extends `interaction_cards.card_kind` with conversational setup cards
-- (`email_setup` and `external_agent_setup`) for chat-first onboarding.
-- @verify-foreign-keys

CREATE TABLE interaction_cards_next (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (
    card_kind IN (
      'question', 'form', 'approval', 'theme', 'reminder',
      'browser_session', 'proposal', 'routine_setup',
      'plugin_setup', 'plugin_component_approval',
      'email_setup', 'external_agent_setup'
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

INSERT INTO interaction_cards_next (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence,
  expires_at, resolved_at, created_at, updated_at
)
SELECT
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence,
  expires_at, resolved_at, created_at, updated_at
FROM interaction_cards;

DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_next RENAME TO interaction_cards;

CREATE INDEX idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

CREATE INDEX idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
