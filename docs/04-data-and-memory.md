# 04 · Data Model, Memory System & Backup Architecture

> **Document Status**: Authoritative v9.0 (2026-12-14)  
> **Database Engine**: Single WAL-mode SQLite database (`data/ailora.db`) via Node.js **`node:sqlite`** + **FTS5** (live). **`sqlite-vec`** semantic recall and **`drizzle-orm/node-sqlite`** are planned (`docs/09` P2-4), not yet installed.  
> **Concrete DDL Reference**: [`docs/schemas/0001_initial.sql`](schemas/0001_initial.sql) … [`0007_steward_lifecycles.sql`](schemas/0007_steward_lifecycles.sql) · **Tuning & Budgets**: [`docs/13-performance-and-efficiency.md`](13-performance-and-efficiency.md).

---

## 1. Authoritative Data Root (`$AILORA_DATA_DIR`)

```text
$AILORA_DATA_DIR/
├── data/
│   └── ailora.db              # Sole transactional source of truth (WAL; ZERO raw secrets)
├── vault/
│   └── vault.enc              # AES-256-GCM + Argon2id credential store (isolated from ailora.db)
├── memory/                    # 1-way human-readable Markdown export + optional inbox dropzone
│   ├── MEMORY.md              # Projected verified core & long-term claims
│   ├── YYYY-MM-DD.md          # Daily note: verified facts + full local message timeline
│   ├── ALIGNMENT.md           # Versioned inferred relational alignment (user-correctable)
│   ├── people/<slug>.md       # Per-person relation pages (CJK-safe hash slugs) + INDEX.md
│   ├── groups/<slug>.md       # Per-group relation pages + INDEX.md
│   ├── dreams/YYYY-MM-DD.md   # Dreaming synthesis snapshots
│   ├── reflections/           # Isolated Steward inferences (frontmatter: inferred=true)
│   └── inbox/*.md             # User-dropped notes -> pending claims until confirmed
├── config/
│   ├── character.json         # Versioned companion persona & tone
│   ├── theme.tokens.json      # Validated W3C DTCG design tokens
│   ├── mcp.json               # Pinned MCP server allowlist & hashes
│   └── skills/                # Pure-text SKILL.md playbooks
├── library/                   # Content-addressed finished user deliverables & soft-delete trash
├── tasks/<run-id>/            # Ephemeral isolated run workspaces (task.json, RESULT.md, artifacts/)
├── cache/                     # Rebuildable caches (first purged at >=80% disk)
└── logs/                      # Redacted rotating JSON logs
```

---

## 2. Single Authoritative Source + 1-Way Markdown Projection

1. **SQLite `ailora.db` Is the Sole Transactional Authority**: Multi-table writes (`claims`, `claim_versions`, `claims_fts`, `sparks`, `event_log`) execute atomically inside `BEGIN IMMEDIATE ... COMMIT`. `claims_vec` joins this transaction only after P2-4 installs `sqlite-vec`.
2. **Markdown Files Are Deterministic 1-Way Projections**: After claim transactions commit, the Memory Projector writes atomic Markdown exports (`temp → fsync → rename`) so humans can inspect, search, or archive plain `.md` files effortlessly.
3. **Note Drops via `memory/inbox/*.md` (shipped, Wave 4)**: `POST /api/memory/inbox/ingest` reads markdown notes into `pending` claims with file#line provenance and dedupe; they stay out of recall until `POST /api/memory/inbox/:id/confirm` promotes them to durable memory. Users edit the four identity Markdown files through `PUT /api/identity/files/:name` (with snapshots/history and `POST .../undo`) and `MEMORY.md` edits reconcile into claims immediately.
4. **Delete Chat ≠ Forget Memory**:
   - Deleting a conversation thread removes thread messages without erasing distilled `claims`.
   - Executing `"忘掉这个"` atomically marks the claim `forgotten`, deletes its rows from `claims_fts`, regenerates Markdown projections, emits an `event_log` tombstone, and records an immutable row in `audit_logs`. (`claims_vec` cleanup joins this path after P2-4.)

---

## 3. Core Tables Overview (See [`schemas/0001_initial.sql`](schemas/0001_initial.sql))

- **System, Pairing & Focus**: `system_meta` (tracks `schema_version`, `embedding_model`, and `embedding_dim`), `devices`, `pairing_invites` (ephemeral QR/SAS handshake state & brute-force attempt counters), `user_state` (singleton storing active `focus_mode`, IANA `timezone`, `locale`, `interruption_budget_daily`, `interrupts_today`, `memory_paused`), `threads` (`main` enforced singleton via partial unique index `idx_threads_single_main` | `branch` with optional `parent_message_id`), `thread_summaries`, `messages` + `messages_fts` (`FTS5` full-text message search).
- **Attention, Handoff, Skills & Steward Jobs (Wave 4 migration `0007`)**: `attention_queue` gains `dedupe_key`, `suppressed_reason`, `feedback`, `feedback_at`, `score`; `run_handoffs` stores durable Handoff envelopes (freshness, artifacts, evidence, acceptance, decision, delivery_status); `skill_registry` tracks system/user skill source, status, manifest hash, tool grants, usage/success rates and quarantine reasons; `steward_jobs` records leases, idempotency keys and dry-run flags; `evolution_proposals` stores proposal/evaluation/canary/rollback state. `interaction_cards` accepts `reminder` cards used for recycle-bin expiry notices in `请示`.
- **Attention & Quick Capture**:
  - `sparks`: Rapid un-derailing captures (`id`, `content`, `source_thread_id`, `source_message_id`, `status: 'captured' | 'triaged' | 'promoted_goal' | 'archived'`, `linked_goal_id`, `created_at`).
  - `attention_queue`: Triage-scored surfacing items (`id`, `kind: 'approval' | 'digest' | 'spark_review' | 'run_alert'`, `ref_id`, `urgency`, `actionability`, `surface_target: 'capsule' | 'digest' | 'goals' | 'archive'`, `min_focus_mode`, `resolved_at`, `expires_at`).
- **Memory & Versioning**: `claims` (with bi-temporal `valid_at` / `invalid_at` validity intervals + `idx_claims_validity`), `claim_versions`, `claims_fts` (`FTS5`, live recall). `claims_vec` is **schema-planned only**: `sqlite-vec` is not installed yet, so `ModelGateway.embed()` has no production caller and recall runs on FTS5 BM25 + salience (see `docs/09` P2-4).
- **Durable Orchestration, Safety & Registry**: `runs` (with `idempotency_key UNIQUE`, `trace_id`, `timeout_ms`, `durability`; Wave 2 adds `worker_id`, `worker_label`, `worker_role`, `plan_version`, `acceptance_status`; `SpawnRunCommand.acceptance_criteria` persists into `acceptance_criteria_json`), `run_plan_steps` (ordered checklist per run with `status`, `acceptance_criterion`, `started_at`/`finished_at`), `run_steps` (evidence ledger extended with `plan_step_id`, `worker_id`, `tool_name`, `approval_state`, `output_ref`; Wave 3 projects new rows as bounded `<tool_transcript>` and records `worker.acceptance` check evidence), `run_checkpoints`, `run_context`, `run_incidents`, `approvals` (DB `CHECK (NOT (risk_tier = 'high' AND scope = 'always'))` + `biometric_verified`), `routines`, `goals`, `config_snapshots` (pre-mutation hashes/contents for Tier 1–2 rollback), `mcp_servers` (pinned `manifest_sha256` + egress allowlists); Wave 1 adds `personality_proposals` and `run_steers` (scaffolded steering inbox; router signals remain the active durable transport). Wave 3 adds **no migration**: `run_context` stores bounded per-run JSON keys `worker_read_hashes`, `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback`, and `tool_idem:<key>`; `boards.config_json.source_run_id` links boards (including updated boards and those without `entry_library_item_id`) to the run reply tree.
- **Four-File Identity & User-Grown Apps**: `identity_docs` (authoritative storage for human-facing `IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`, surfaced as `性格` → `自述` / `心性` / `关于你` / `记忆`) and `boards` (custom **`应用`** entries pinnable to the ribbon, linkable to `library_items`, soft-deletable into the 30-day `回收站`), plus `config_snapshots` (prior versions/undo and alignment snapshots) and `mcp_servers`.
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
- **Receipt Provenance & Rollback (partial)**: `claim_versions` exists and powers history rollback. Per-reply `cited_claim_ids[]` and the `GET /api/messages/:id/receipt` endpoint are **not implemented**; the UI must not promise exact-quote receipt mode yet.

---

## 5. Backup: shipped ZIP export vs. planned encryption

> **Honest status (2026-12-14)**: Ailora ships a **selective, unencrypted `.zip`** (`POST /api/backup/export`, `format: "ailora-zip"`, `schema_version: "2.0"`). It contains `manifest.json`, `snapshot.json`, `files/...`, and `snapshot/ailora-backup.sqlite`. There is no client-side encrypted archive and no 24-word recovery kit yet; both remain P2-8.

1. **Selective ZIP export/restore (shipped)**: Users choose messages, collection files, boards, personal vault, and settings; restore supports `dry_run=true` and writes atomically. This is the supported manual backup path.
2. **Continuous WAL replication (deployment template)**: `deploy/litestream.yml` + `deploy/compose.yaml` provide an opt-in Litestream v0.5 sidecar for S3/R2/B2/MinIO/SFTP with SSE-S3/SSE-KMS/SSE-C. Litestream v0.5.1+ rejects client-side `age:` YAML encryption, so replication relies on server-side encryption and bucket access control.
3. **Encrypted archive + automated restore drill (planned)**: AES-256-GCM client-side archive, offline recovery key, and monthly `litestream restore` integrity drill are design targets, not shipped behavior. `docs/14` documents the manual drill that operators can run today.
