# 04 · Data Model, Memory System & Backup Architecture

> **Document Status**: Authoritative v9.0 (2026-12-14)  
> **Database Engine**: Single WAL-mode SQLite database (`data/ailora.db`) via Node.js **`node:sqlite`** + **FTS5** (live). **`sqlite-vec`** semantic recall and **`drizzle-orm/node-sqlite`** are planned (`docs/09` P2-4), not yet installed.  
> **Concrete DDL Reference**: [`docs/schemas/0001_initial.sql`](schemas/0001_initial.sql) … [`0004_trash_and_runtime_evolution.sql`](schemas/0004_trash_and_runtime_evolution.sql) · **Tuning & Budgets**: [`docs/13-performance-and-efficiency.md`](13-performance-and-efficiency.md).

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
│   ├── people/<slug>.md       # Projected per-person claims
│   ├── daily/YYYY-MM-DD.md    # Daily verified memory log
│   ├── reflections/           # Isolated Steward inferences (frontmatter: inferred=true)
│   └── inbox/*.md             # Optional user-dropped notes ingested by Steward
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

1. **SQLite `ailora.db` Is the Sole Transactional Authority**: Multi-table writes (`claims`, `claim_versions`, `claims_fts`, `claims_vec`, `sparks`, `event_log`) execute atomically inside `BEGIN IMMEDIATE ... COMMIT`.
2. **Markdown Files Are Deterministic 1-Way Projections**: After claim transactions commit, the Memory Projector writes atomic Markdown exports (`temp → fsync → rename`) so humans can inspect, search, or archive plain `.md` files effortlessly.
3. **Note Drops via `memory/inbox/*.md`**: Users wishing to dump raw notes via filesystem can drop `.md` files into `inbox/`; Steward ingests them into `claims` (`source_uri = "memory/inbox/..."`) and moves processed files cleanly.
4. **Delete Chat ≠ Forget Memory**:
   - Deleting a conversation thread removes thread messages without erasing distilled `claims`.
   - Executing `"忘掉这个"` atomically marks the claim `forgotten`, deletes its rows from `claims_fts` and `claims_vec`, regenerates Markdown projections, emits an `event_log` tombstone, and records an immutable row in `audit_logs`.

---

## 3. Core Tables Overview (See [`schemas/0001_initial.sql`](schemas/0001_initial.sql))

- **System, Pairing & Focus**: `system_meta` (tracks `schema_version`, `embedding_model`, and `embedding_dim`), `devices`, `pairing_invites` (ephemeral QR/SAS handshake state & brute-force attempt counters), `user_state` (singleton storing active `focus_mode`, IANA `timezone`, `locale`, `interruption_budget_daily`, `interrupts_today`, `memory_paused`), `threads` (`main` enforced singleton via partial unique index `idx_threads_single_main` | `branch` with optional `parent_message_id`), `thread_summaries`, `messages` + `messages_fts` (`FTS5` full-text message search).
- **Attention & Quick Capture**:
  - `sparks`: Rapid un-derailing captures (`id`, `content`, `source_thread_id`, `source_message_id`, `status: 'captured' | 'triaged' | 'promoted_goal' | 'archived'`, `linked_goal_id`, `created_at`).
  - `attention_queue`: Triage-scored surfacing items (`id`, `kind: 'approval' | 'digest' | 'spark_review' | 'run_alert'`, `ref_id`, `urgency`, `actionability`, `surface_target: 'capsule' | 'digest' | 'goals' | 'archive'`, `min_focus_mode`, `resolved_at`, `expires_at`).
- **Memory & Versioning**: `claims` (with bi-temporal `valid_at` / `invalid_at` validity intervals + `idx_claims_validity`), `claim_versions`, `claims_fts` (`FTS5`, live recall). `claims_vec` is **schema-planned only**: `sqlite-vec` is not installed yet, so `ModelGateway.embed()` has no production caller and recall runs on FTS5 BM25 + salience (see `docs/09` P2-4).
- **Durable Orchestration, Safety & Registry**: `runs` (with `idempotency_key UNIQUE`, `trace_id`, `timeout_ms`, `durability`), `run_steps`, `run_checkpoints`, `run_context`, `run_incidents`, `approvals` (DB `CHECK (NOT (risk_tier = 'high' AND scope = 'always'))` + `biometric_verified`), `routines`, `goals`, `config_snapshots` (pre-mutation hashes/contents for Tier 1–2 rollback), `mcp_servers` (pinned `manifest_sha256` + egress allowlists).
- **Three-File Identity & User-Grown Apps**: `identity_docs` (authoritative storage for human-facing `IDENTITY.md`, `SOUL.md`, `MEMORY.md`, surfaced as `性格` → `自述` / `心性` / `记忆`) and `boards` (custom **`应用`** entries pinnable to the ribbon, linkable to `library_items`, soft-deletable into the 30-day `回收站`), plus `config_snapshots` and `mcp_servers`.
- **Steward Bidirectional Reconciliation**: Rather than surfacing dozens of granular database claim rows or rollback widgets to end users, `steward/` continuously distills SQLite `claims` and prose reflections into `SOUL.md` & `MEMORY.md`, and atomically reconciles any user edit saved via `PUT /api/identity/files/:name` back into `claims`, `claim_versions`, `claims_fts`, `claims_vec`, and `event_log` inside `BEGIN IMMEDIATE`.
- **Deliverables, Billing, Audit & Sync**: `library_items`, `model_usage` (**written exclusively by `ModelGateway`**), `audit_logs` (**strictly append-only**, protected by `BEFORE UPDATE`/`BEFORE DELETE` SQLite abort triggers), `event_log` (monotonic `seq` cursor).

---

## 4. Three-Tier Memory & Dreaming Lifecycle

| Tier | Contents | Loading & Prompt Cache Strategy | Capacity / Eviction |
| :--- | :--- | :--- | :--- |
| **Core** | Identity, stable preferences, personal rules | Pinned inside **cacheable prefix** (~4k token cap) | LRU + lowest `salience` demoted to Archival |
| **Recall** | Complete conversation messages + `thread_summaries` | Lazy FTS5 + date cursor + rolling compaction summary | Retained until user deletes thread |
| **Archival** | Long-tail verified claims (`claims`) | Dynamic suffix via hybrid `0.7 * cosine + 0.3 * bm25 + recency` | Unlimited; superseded claims stay linked (`supersedes_claim_id`) |

- **Two-Stage Commit, Sleep-Time Consolidation & Isolated Reflections**: Post-turn extractor drafts claims quietly → cheap verifier checks conflicts & quote provenance → verified facts enter `active`, uncertain ones stay `pending`; during idle downtime, **Sleep-Time Compute** consolidation & nightly Dreaming update `valid_at` / `invalid_at` intervals (marking superseded facts non-destructively via `supersedes_claim_id` so chronological queries stay intact) and write speculative reflections strictly to `memory/reflections/` (`inferred = true`), followed by `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;` maintenance.
- **Compact Vector Tracking**: Default `768d` vectors stored in `claims_vec`; switching embedding models reads `system_meta.embedding_model` and schedules a clean background re-index rather than mixing incompatible dimensions.
- **Receipt Provenance & Rollback**: Every reply stores `cited_claim_ids[]` so **Receipt Mode** shows exact quotes on tap; `claim_versions` enables `"恢复到某天记忆"` cleanly.

---

## 5. Backup & Zero-Knowledge Encryption

> **Litestream v0.5+ Compatibility**: Litestream v0.5.1+ removed client-side `age:` YAML encryption (`age encryption is not currently supported` hard-exits). Backup uses two complementary layers:

1. **Continuous WAL Replication (Litestream v0.5+)**: Tails `ailora.db` WAL into LTX frames every `10s–30s` (`24h` snapshots, `30d` retention) to S3/R2/B2/MinIO/SFTP enforcing **SSE-S3 / SSE-KMS / SSE-C** (zero secrets in `ailora.db`).
2. **Daily Client-Side Encrypted Archive**: Consistent `VACUUM INTO` snapshot + `memory/` + `config/` + `library/` + signed `manifest.json` (schema version, SHA-256 digests, timestamp) compressed via `zstd` and encrypted client-side with AES-256-GCM / `age` recovery key (optional `vault.enc` inclusion behind explicit confirmation).
3. **Monthly Automated Restore Drill**: Executes `litestream restore` into `/tmp`, verifies `PRAGMA integrity_check` and row counts, and logs status to `audit_logs`.
