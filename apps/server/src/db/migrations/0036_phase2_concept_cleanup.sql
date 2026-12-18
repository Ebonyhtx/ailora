-- 0036_phase2_concept_cleanup.sql
-- Phase 2 discrete-concept cleanup (ADR-0067 §2.2, approved by user 2026-12-19):
-- 1. Remove the sparks table (no visible management surface; /spark control removed).
-- 2. Drop the inert evolution_proposals history table (dead module/API already removed).
-- 3. Rebuild attention_queue to remove the dead spark_review kind enum and the
--    focus_mode/feedback/score delivery-gate columns (ADR-0060 stopped using them).
-- 4. Rebuild user_state to remove focus_mode and the legacy daily-interruption-budget
--    columns (interruption_budget_daily/interrupts_today/budget_reset_date).
-- 5. Remove legacy alignment/attention-feedback system_meta keys and remap historical
--    removed event_log types to settings.updated so old sync cursors stay replayable.

DROP TABLE IF EXISTS sparks;
DROP TABLE IF EXISTS evolution_proposals;

CREATE TABLE attention_queue_clean (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'digest', 'run_alert')),
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  urgency REAL NOT NULL DEFAULT 0.5,
  actionability REAL NOT NULL DEFAULT 0.5,
  surface_target TEXT NOT NULL CHECK (surface_target IN ('capsule', 'digest', 'goals', 'archive')),
  expires_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  dedupe_key TEXT,
  suppressed_reason TEXT
) STRICT;

INSERT INTO attention_queue_clean (
  id, kind, ref_id, title, urgency, actionability, surface_target,
  expires_at, resolved_at, created_at, dedupe_key, suppressed_reason
)
SELECT
  id, kind, ref_id, title, urgency, actionability, surface_target,
  expires_at, resolved_at, created_at, dedupe_key, suppressed_reason
FROM attention_queue
WHERE kind IN ('approval', 'digest', 'run_alert');

DROP TABLE attention_queue;
ALTER TABLE attention_queue_clean RENAME TO attention_queue;

CREATE INDEX IF NOT EXISTS idx_attention_unresolved ON attention_queue(surface_target, resolved_at);
CREATE INDEX IF NOT EXISTS idx_attention_dedupe ON attention_queue(dedupe_key, resolved_at);

CREATE TABLE user_state_clean (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  timezone TEXT NOT NULL DEFAULT 'UTC',
  locale TEXT NOT NULL DEFAULT 'zh-CN',
  memory_paused INTEGER NOT NULL DEFAULT 0 CHECK (memory_paused IN (0, 1)),
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO user_state_clean (id, timezone, locale, memory_paused, updated_at)
SELECT id, timezone, locale, memory_paused, updated_at FROM user_state;

DROP TABLE user_state;
ALTER TABLE user_state_clean RENAME TO user_state;

DELETE FROM system_meta
WHERE key IN ('alignment_synthesis_v1', 'alignment_version', 'attention_feedback_v1');

UPDATE event_log
SET event_type = 'settings.updated'
WHERE event_type IN ('spark.updated', 'focus.updated', 'evolution.updated');
