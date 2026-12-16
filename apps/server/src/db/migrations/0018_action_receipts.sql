-- ADR-0041 §7 Phase 3: runtime-generated direct-turn action receipts.

CREATE TABLE IF NOT EXISTS action_receipts (
  receipt_id TEXT PRIMARY KEY CHECK (length(receipt_id) > 0),
  turn_id TEXT NOT NULL CHECK (length(turn_id) > 0),
  thread_id TEXT NOT NULL CHECK (length(thread_id) > 0),
  tool_name TEXT NOT NULL CHECK (length(tool_name) > 0),
  tool_call_id TEXT NOT NULL CHECK (length(tool_call_id) > 0),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'awaiting_approval')),
  effect_kind TEXT NOT NULL CHECK (effect_kind IN (
    'preference_updated', 'companion_renamed', 'memory_tidied',
    'personality_proposed', 'commitment_set', 'watch_updated',
    'task_delegated', 'run_reply_ready', 'other'
  )),
  target_ref TEXT,
  safe_summary_key TEXT NOT NULL CHECK (length(safe_summary_key) > 0),
  run_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_action_receipts_turn
  ON action_receipts(turn_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_action_receipts_thread
  ON action_receipts(thread_id, created_at DESC);
