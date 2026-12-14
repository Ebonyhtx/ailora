-- 0007_steward_lifecycles.sql
-- Wave 4 (ADR-0022): four-file identity (USER.md), Attention Gate metadata, durable handoffs,
-- skill lifecycle registry, steward job leases/dry-run ledger, and evolution proposals.

-- 1. Four-file identity docs: rebuild CHECK to include USER.md
CREATE TABLE identity_docs_v2 (
  doc_key TEXT PRIMARY KEY CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md')),
  content_md TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  last_edited_by TEXT NOT NULL CHECK (last_edited_by IN ('user', 'steward')),
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO identity_docs_v2 (doc_key, content_md, sha256, version, last_edited_by, updated_at)
  SELECT doc_key, content_md, sha256, version, last_edited_by, updated_at FROM identity_docs;
DROP TABLE identity_docs;
ALTER TABLE identity_docs_v2 RENAME TO identity_docs;

-- 2. Personality / profile proposals may target USER.md too
CREATE TABLE personality_proposals_v2 (
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  doc_key TEXT NOT NULL CHECK (doc_key IN ('IDENTITY.md', 'SOUL.md', 'USER.md')),
  base_sha256 TEXT NOT NULL,
  proposed_content_md TEXT NOT NULL,
  diff_md TEXT NOT NULL,
  reason_md TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO personality_proposals_v2 (
  id, thread_id, run_id, doc_key, base_sha256, proposed_content_md,
  diff_md, reason_md, status, decided_at, created_at, updated_at
) SELECT id, thread_id, run_id, doc_key, base_sha256, proposed_content_md,
  diff_md, reason_md, status, decided_at, created_at, updated_at FROM personality_proposals;
DROP TABLE personality_proposals;
ALTER TABLE personality_proposals_v2 RENAME TO personality_proposals;
CREATE INDEX IF NOT EXISTS idx_personality_proposals_status
  ON personality_proposals(status, created_at DESC);

-- 3. Interaction cards gain 'reminder' kind for recycle-bin retention slips in 请示
CREATE TABLE interaction_cards_v2 (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  card_kind TEXT NOT NULL CHECK (card_kind IN ('question', 'form', 'approval', 'theme', 'reminder')),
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
INSERT INTO interaction_cards_v2 (
  id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
) SELECT id, thread_id, message_id, run_id, approval_id, card_kind, title,
  questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
  FROM interaction_cards;
DROP TABLE interaction_cards;
ALTER TABLE interaction_cards_v2 RENAME TO interaction_cards;
CREATE INDEX IF NOT EXISTS idx_interaction_cards_thread
  ON interaction_cards(thread_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interaction_cards_status_expires
  ON interaction_cards(status, expires_at);

-- 4. Attention Gate columns (dedupe, scoring, suppression reason, feedback)
ALTER TABLE attention_queue ADD COLUMN dedupe_key TEXT;
ALTER TABLE attention_queue ADD COLUMN suppressed_reason TEXT;
ALTER TABLE attention_queue ADD COLUMN feedback TEXT;
ALTER TABLE attention_queue ADD COLUMN feedback_at TEXT;
ALTER TABLE attention_queue ADD COLUMN score REAL NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_attention_dedupe
  ON attention_queue(dedupe_key, resolved_at);

-- 5. Durable handoff envelopes from Tasks/Workers back to the main Agent
CREATE TABLE IF NOT EXISTS run_handoffs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  parent_run_id TEXT,
  thread_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  summary_md TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  acceptance TEXT NOT NULL DEFAULT 'unknown',
  freshness_json TEXT NOT NULL DEFAULT '{}',
  suggested_delivery TEXT NOT NULL DEFAULT 'inline',
  decision TEXT NOT NULL DEFAULT 'pending',
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  decided_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_run_handoffs_thread
  ON run_handoffs(thread_id, created_at DESC);

-- 6. Skill lifecycle registry (system skills read-only; user skills persistent)
CREATE TABLE IF NOT EXISTS skill_registry (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('system', 'user')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('candidate', 'active', 'quarantined', 'deprecated')),
  manifest_sha256 TEXT,
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  egress_domains_json TEXT NOT NULL DEFAULT '[]',
  version TEXT NOT NULL DEFAULT '1.0',
  usage_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 1.0,
  quarantine_reason TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- 7. Steward job ledger (leases, idempotency, dry-run, audit)
CREATE TABLE IF NOT EXISTS steward_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  lease_owner TEXT,
  lease_expires_at TEXT,
  idempotency_key TEXT UNIQUE,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

-- 8. Controlled self-evolution proposals (never modify kernel/approval/vault/auth/audit)
CREATE TABLE IF NOT EXISTS evolution_proposals (
  id TEXT PRIMARY KEY,
  proposal_type TEXT NOT NULL CHECK (proposal_type IN ('prompt_patch', 'sop', 'skill', 'memory_merge')),
  target TEXT NOT NULL,
  summary TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'evaluating', 'canary', 'active', 'rejected', 'rolled_back')),
  metrics_json TEXT NOT NULL DEFAULT '{}',
  rollback_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_evolution_proposals_status
  ON evolution_proposals(status, created_at DESC);
