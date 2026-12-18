# 04 · Data Model, Memory System & Backup Architecture

> **Document Status**: Authoritative v9.0 (2026-12-14)  
> **Database Engine**: Single WAL-mode SQLite database (`data/ailora.db`) via Node.js **`node:sqlite`** + **FTS5** (live). **`sqlite-vec`** semantic recall and **`drizzle-orm/node-sqlite`** are planned (`docs/09` P2-4), not yet installed.  
> **Concrete DDL Reference**: forward-only SQL migrations under [`apps/server/src/db/migrations/`](../apps/server/src/db/migrations/0001_initial.sql) (`0001`–`0034`, single source of truth) · **Tuning & Budgets**: [`docs/13-performance-and-efficiency.md`](13-performance-and-efficiency.md).

---

## 1. Authoritative Data Root (`$AILORA_DATA_DIR`)

```text
$AILORA_DATA_DIR/
├── data/
│   └── ailora.db              # Sole transactional source of truth (WAL; ZERO raw secrets)
├── vault/
│   └── vault.enc              # AES-256-GCM + Argon2id credential store (isolated from ailora.db)
│                              # Key/seal file stays OUTSIDE this data root (AILORA_MASTER_KEY,
│                              # AILORA_SEAL_KEY_PATH or per-user config dir seal.key).
├── memory/                    # 1-way human-readable Markdown export
│   ├── memory-projection.md   # Projected verified core & long-term claims (identity_docs.MEMORY.md is the editable card)
│   ├── YYYY-MM-DD.md          # Daily note: verified facts + full local message timeline
│   ├── ALIGNMENT.md           # Versioned inferred relational alignment (user-correctable)
│   ├── people/<slug>.md       # Per-person relation pages (CJK-safe hash slugs) + INDEX.md
│   ├── groups/<slug>.md       # Per-group relation pages + INDEX.md
│   ├── dreams/YYYY-MM-DD.md   # Dreaming synthesis snapshots
│   └── reflections/           # Isolated Steward inferences (frontmatter: inferred=true)
├── config/
│   ├── character.json         # Versioned companion persona & tone
│   ├── theme.tokens.json      # Validated W3C DTCG design tokens
│   ├── mcp.json               # Pinned MCP server allowlist & hashes
│   └── skills/                # Pure-text SKILL.md playbooks
├── library/                   # Content-addressed finished user deliverables & soft-delete trash
├── tasks/<run-id>/            # Ephemeral isolated run workspaces (artifacts/)
├── cache/                     # Rebuildable caches (first purged at >=80% disk)
└── logs/                      # Redacted rotating JSON logs
```

---

## 2. Single Authoritative Source + 1-Way Markdown Projection

1. **SQLite `ailora.db` Is the Sole Transactional Authority**: Multi-table writes (`claims`, `claim_versions`, `claims_fts`, `sparks`, `event_log`) execute atomically inside `BEGIN IMMEDIATE ... COMMIT`. `claims_vec` joins this transaction only after P2-4 installs `sqlite-vec`.
2. **Markdown Files Are Deterministic 1-Way Projections**: After claim transactions commit, the Memory Projector writes atomic Markdown exports (`temp → fsync → rename`) so humans can inspect, search, or archive plain `.md` files effortlessly.
3. **Identity Edits**: Users edit the four identity documents through `PUT /api/identity/files/:name` (with snapshots/history and `POST .../undo`) and `MEMORY.md` edits reconcile into claims immediately. The experimental `memory/inbox/*.md` dropzone scanning and `/api/memory/inbox/*` endpoints were retired in 2026-12-17 (pending claims stay out of recall; claim lineage/explain remains).
4. **Delete Chat ≠ Forget Memory**:
   - Deleting a conversation thread removes thread messages without erasing distilled `claims`.
   - Executing `"忘掉这个"` atomically marks the claim `forgotten`, deletes its rows from `claims_fts`, regenerates Markdown projections, emits an `event_log` tombstone, and records an immutable row in `audit_logs`. (`claims_vec` cleanup joins this path after P2-4.)

---

## 3. Core Tables Overview (See [`0001_initial.sql`](../apps/server/src/db/migrations/0001_initial.sql))

- **System, Pairing & Focus**: `system_meta` (tracks `schema_version`, `embedding_model`, `embedding_dim`, `ui_prefs_v1`, `approval_policy_v1`, model config and attention feedback), `devices`, `pairing_invites` (ephemeral QR/SAS handshake state & brute-force attempt counters), `user_state` (singleton storing active `focus_mode`, IANA `timezone`, `locale`, `interruption_budget_daily`, `interrupts_today`, `memory_paused`), `threads` (`main` enforced singleton via partial unique index `idx_threads_single_main` | `branch` with optional `parent_message_id`), `thread_summaries`, `messages` + `messages_fts` (`FTS5` full-text message search).
- **Attention, Handoff, Skills & Steward Jobs (Wave 4 migration `0007`)**: `attention_queue` gains `dedupe_key`, `suppressed_reason`, `feedback`, `feedback_at`, `score`; canonical `subagent_handoffs` (migration `0019`) stores durable Handoff envelopes (freshness, artifacts, evidence, acceptance, decision, delivery_status), while the legacy `run_handoffs` table is archive-only `legacy_run_handoffs_archive` after release N+1 (migration `0021`, no runtime reads/writes); `skill_registry` tracks system/user skill source, status, manifest hash, tool grants, usage/success rates and quarantine reasons; `steward_jobs` records leases, idempotency keys and dry-run flags; `evolution_proposals` stores proposal/evaluation/canary/rollback state.
- **Browser, Policies, Pre-Approvals & Receipt (Wave 5 migration `0008`)**: `browser_sessions` (provider/state/pause_reason/url/title/site/allowed_domains/profile_key/control_actor/tab_id/card refs/screenshots/snapshot/action timestamps), `browser_session_events` (actor/action/url/ok/detail), `browser_bridge_tokens` (hashed token, TTL, last_used/revoked), `browser_tab_grants` (per-token tab origin grants), `connector_policies` (`allow|ask|deny`), `approval_preapprovals` (merchant/max_amount_usd/currency/constraints/expires_at/revoked_at), `mcp_oauth_sessions` (single-use state, PKCE verifier/challenge, resource indicator, redirect/token endpoint, token handle, expiry/consumed_at); `messages.cited_claim_ids_json` stores actually recalled claim IDs for Receipt Mode; `interaction_cards` accepts `reminder` and `browser_session` kinds. Migration also backfills `USER.md` if missing and historical `runs.worker_label`.
- **Watch/Routine Links & Capability Grants (migrations `0013`–`0014`)**: migration `0013` adds `routines.goal_id`, `runs.routine_id`, `runs.goal_id` and backfills existing links; migration `0014` adds `capability_grants` (`id`, `connector`, `destination`, `use_case`, `source_approval_id`, `granted_by_device_id`, `created_at`, `updated_at`, `revoked_at`, `use_count`, `last_used_at`) with a partial unique index `idx_capability_grants_active_unique(connector, destination, use_case) WHERE revoked_at IS NULL` so explicit scope grants merge/dedupe and can be revoked; payments, permanent deletes, and external sends are rejected and never stored there. Migration `0023_goal_routine_lifecycle.sql` adds `routines.paused_by`/`resume_enabled`, backfills canonical `routines.goal_id` from legacy `goals.routine_id` and `config_json.goal_id`, restores high-confidence goal-lifecycle orphans, strips `config_json.goal_id`, rebuilds `goals` without the legacy `routine_id` column, and records `migration_0023_report`. Migration `0033_routines_source_prompt.sql` adds `routines.source_text` (complete user wording, no 400-char field cap) and `routines.source_message_id` (`REFERENCES messages(id) ON DELETE SET NULL`) with `idx_routines_source_message`; legacy rows with null `source_text` fall back to `config_json.intent`, and deleting the source message preserves `source_text` while clearing the reference (ADR-0067). Migration `0022_browser_session_grants.sql` adds `browser_session_grants` (`run_id`, `site`, `action_class` click/type, `source_approval_id`, `granted_by_device_id`, `created_at`, `revoked_at`) with a partial unique index per active `(run_id, site, action_class)` and a run index (ADR-0046). Migration `0034_plugins.sql` adds `plugins` (`name`, `display_name`, `description`, `version`, `source_type`, `source_ref`, `archive_sha256`, `manifest_sha256`, `enabled`, `status`, `error_json`, timestamps), `plugin_components` (`plugin_name`, `component_type`, `component_key`, `source_path`, `display_name`, `digest`, `enabled`, `status`, `config_json`, `allowed_tools_json`, `egress_domains_json`, `vetting_status`, `quarantine_reason`, `approval_state`, `approved_digest`, `approval_id`, `approved_at`, `error_json`, usage counters), and `approval_elicitation_context` (approval/plugin/component/server/tool/fingerprint/mode/url/requested schema/message/content handle/consumed timestamps); it also rebuilds `interaction_cards` with `plugin_setup`/`plugin_component_approval` kinds, rebuilds `mcp_oauth_sessions` without a blocking FK, and migrates legacy `mcp_servers`/`skill_registry` rows one-to-one into synthetic legacy plugins (read-only archival tables; no runtime dual write/read). MCP elicitation submitted content lives only in the vault handle (`cred://mcp-elicitation-<approvalId>`), never in SQLite or logs.
- **Memory Autonomy & Inline Proposal Cards (migrations `0009`–`0010`)**: `interaction_cards` gains the `proposal` card kind (rebuilt with existing rows preserved); `personality_proposals` adds `card_id` and `card_message_id` plus `idx_personality_proposals_card` to link a pending edit to its inline stream slip; `system_meta.ui_prefs_v1.auto_approve_personality_edits` (default `true`, restore-aware) gates auto-approval for `USER.md`/`SOUL.md`/`IDENTITY.md`; migration `0010` enables it once for existing local desks (users can switch it off again), while `user_state.memory_paused` remains the independent daily-detail capture pause.
- **Attention & Quick Capture**:
  - `sparks`: Rapid un-derailing captures (`id`, `content`, `source_thread_id`, `source_message_id`, `status: 'captured' | 'triaged' | 'promoted_goal' | 'archived'`, `linked_goal_id`, `created_at`).
  - `attention_queue`: Triage-scored surfacing items (`id`, `kind: 'approval' | 'digest' | 'run_alert'` (legacy `spark_review` rows are read-only in the DB CHECK; no new rows are written), `ref_id`, `urgency`, `actionability`, `surface_target: 'capsule' | 'digest' | 'goals' | 'archive'`, `min_focus_mode`, `resolved_at`, `expires_at`).
- **Memory & Versioning**: `claims` (with bi-temporal `valid_at` / `invalid_at` validity intervals + `idx_claims_validity`), `claim_versions`, `claims_fts` (`FTS5`, live recall). `claims_vec` is **schema-planned only**: `sqlite-vec` is not installed yet, so `ModelGateway.embed()` has no production caller and recall runs on FTS5 BM25 + salience (see `docs/09` P2-4).
- **Durable Orchestration, Safety & Registry**: `runs` (with `idempotency_key UNIQUE`, `trace_id`, `timeout_ms`, `durability`; Wave 2 adds `worker_id`, `worker_label`, `worker_role`, `plan_version`, `acceptance_status`; `SpawnRunCommand.acceptance_criteria` persists into `acceptance_criteria_json`), `run_plan_steps` (ordered checklist per run with `status`, `acceptance_criterion`, `started_at`/`finished_at`), `run_steps` (evidence ledger extended with `plan_step_id`, `worker_id`, `tool_name`, `approval_state`, `output_ref`; Wave 3 projects new rows as bounded `<tool_transcript>` and records `worker.acceptance` check evidence), `run_checkpoints`, `run_context`, `run_incidents`, `approvals` (DB `CHECK (NOT (risk_tier = 'high' AND scope = 'always'))` + `biometric_verified`), `routines`, `goals`, `config_snapshots` (pre-mutation hashes/contents for Tier 1–2 rollback), `mcp_servers` (pinned `manifest_sha256` + egress allowlists); Wave 1 adds `personality_proposals` and `run_steers` (scaffolded steering inbox, dropped in migration `0032`; `router_signals(worker.steer)` via `enqueueSteer` is the sole durable steering transport since ADR-0059, with pending dead non-steer signals closed by `0032`). Wave 3 adds **no migration**: `run_context` stores bounded per-run JSON keys `worker_read_hashes`, `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback`, and `tool_idem:<key>`; `boards.source_run_id` + `boards.deliverable_key` (migration `0012`; legacy duplicates in `config_json` were removed by release N+1) link boards (including updated boards and those without `entry_library_item_id`) to the run reply tree.
- **Four-File Identity & User-Grown Apps**: `identity_docs` (authoritative storage for human-facing `IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`, surfaced as `性格` → `自述` / `心性` / `关于你` / `记忆`) and `boards` (custom **`应用`** entries, `kind = 'html_app'` only after migration `0029`, pinnable to the ribbon, linkable to `library_items`, soft-deletable into the 30-day `回收站`), plus `config_snapshots` (prior versions/undo and alignment snapshots) and `mcp_servers`.
- **Steward Bidirectional Reconciliation**: Rather than surfacing dozens of granular database claim rows or rollback widgets to end users, `steward/` continuously distills SQLite `claims` and prose reflections into `SOUL.md` & `MEMORY.md`, and atomically reconciles any user edit saved via `PUT /api/identity/files/:name` back into `claims`, `claim_versions`, `claims_fts`, and `event_log` inside `BEGIN IMMEDIATE`.
- **Deliverables, Billing, Audit & Sync**: `library_items`, `model_usage` (**written exclusively by `ModelGateway`**), `audit_logs` (**strictly append-only**, protected by `BEFORE UPDATE`/`BEFORE DELETE` SQLite abort triggers), `event_log` (monotonic `seq` cursor).

---

## 4. Three-Tier Memory & Dreaming Lifecycle

| Tier | Contents | Loading & Prompt Cache Strategy | Capacity / Eviction |
| :--- | :--- | :--- | :--- |
| **Core** | Identity, stable preferences, personal rules | Pinned inside **cacheable prefix** (~4k token cap) | LRU + lowest `salience` demoted to Archival |
| **Recall** | Complete conversation messages + `thread_summaries` | Lazy FTS5 + date cursor + rolling compaction summary | Retained until user deletes thread |
| **Archival** | Long-tail verified claims (`claims`) | Dynamic suffix via FTS5 `bm25 + salience + recency` today; `0.7 * cosine + 0.3 * bm25 + recency` is the P2-4 target | Unlimited; superseded claims stay linked (`supersedes_claim_id`) |

- **Two-Stage Commit, Sleep-Time Consolidation & Isolated Reflections**: Post-turn extractor drafts claims quietly → cheap verifier checks conflicts & quote provenance → verified facts enter `active`, uncertain ones stay `pending`; during idle downtime, **Sleep-Time Compute** consolidation & nightly Dreaming update `valid_at` / `invalid_at` intervals (marking superseded facts non-destructively via `supersedes_claim_id` so chronological queries stay intact) and write speculative reflections strictly to `memory/reflections/` (`inferred = true`), followed by `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;` maintenance.
- **Compact Vector Tracking (planned)**: `claims_vec` is commented out in the schema. When P2-4 installs `sqlite-vec`, default `768d` vectors will be tracked via `system_meta.embedding_model`, with a clean background re-index on model changes rather than mixing incompatible dimensions.
- **Receipt Provenance & Rollback**: `claim_versions` powers history rollback. Wave 5 stores per-reply `cited_claim_ids_json` from actually recalled claims; `GET /api/messages/:id/receipt` returns cited claims (`source_quote`, `source_uri`, status/version) and provenance (run/steps/sources/attachments/approval ids). The API is shipped; there is no dedicated Receipt UI page yet.

---

## 5. Backup: selective ZIP + `ailora-enc-v1` encryption (recovery kit planned)

> **Honest status (2026-12-14)**: Ailora ships a **selective `.zip`** (`POST /api/backup/export`, `format:"zip"`, `schema_version:"2.0"`) containing `manifest.json`, `snapshot.json`, `files/...`, and `snapshot/ailora-backup.sqlite`. Passing `format:"encrypted"` (or `encrypt:true`) wraps the ZIP in an authenticated **`ailora-enc-v1`** envelope (scrypt N=16384, r=8, p=1, key_len=32 from a random salt + AES-256-GCM with AAD `ailora-enc-v1`) and returns `{ schema_version:"2.0", format:"ailora-enc-v1", filename:"*.enc.json", envelope }`; `POST /api/backup/restore` accepts `{ format:"encrypted", envelope, passphrase, dry_run? }`. Passphrases come from the request or `AILORA_BACKUP_PASSPHRASE` and are never persisted/logged. There is still **no 24-word recovery kit** and no `ailora-archive-v1.tar.zst.enc` client archive.

1. **Selective ZIP / encrypted envelope export & restore (shipped)**: Users choose conversations, memories, settings, library files, boards/apps, and routines; restore supports `dry_run=true` and writes atomically. Encrypted export/restore is covered by `browser-hardening.test.ts`.
2. **Continuous WAL replication (deployment template)**: `deploy/litestream.yml` + `deploy/compose.yaml` provide an opt-in Litestream v0.5 sidecar for S3/R2/B2/MinIO/SFTP with SSE-S3/SSE-KMS/SSE-C. Litestream v0.5.1+ rejects client-side `age:` YAML encryption, so replication relies on server-side encryption and bucket access control.
3. **Recovery kit + automated drill (planned)**: 24-word offline recovery key and automated monthly `litestream restore` drill remain design targets; `docs/14` documents the manual drill operators can run today.
