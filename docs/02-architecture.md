# 02 · System Architecture: 4-Plane Durable Execution Kernel

> **Document Status**: Authoritative v3.1 (2026-12-11)  
> **Architecture Pattern**: **SQLite-Backed Durable Execution Kernel** (`interaction` + `orchestrator` + `capabilities` + `steward`, guarded by `approval` + `vault`).

---

## 1. System Topology Diagram

```text
  [ Web PWA (MVP) ]     [ Mobile Expo (v1.1) ]     [ Desktop Tauri (v1.1) ]
          │                       │                           │
          └───────────────────────┴───────────────────────────┘
                                  │ HTTPS + WSS (Device Token + seq cursor)
                                  ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 1 · INTERACTION & PRESENCE (`src/interaction/`)                   │
  │  - AuthN/Z, Device Presence, Multiplexed WSS Event Bus, Outbox Dedup    │
  │  - Attention Capsule Aggregator (pending approvals, digests, sparks)    │
  │  - Prefix-Stable Context Composer (80%+ prompt cache reuse)             │
  │  - Dual-Mode Turn Router:                                               │
  │      ├─ Fast Path: Direct Q&A / Spark Capture / Memory Lookup (<5s)     │
  │      └─ Job Path:  Spawn Durable Run in Plane 2 & reply immediately     │
  └───────────────┬─────────────────────────────────────────▲───────────────┘
                  │ SpawnRunCommand                         │ EventLog Deltas
                  ▼                                         │ (summary + refs)
  ┌─────────────────────────────────────────────────────────┴───────────────┐
  │ PLANE 2 · DURABLE ORCHESTRATOR & SCHEDULER (`src/orchestrator/`)        │
  │  - SQLite-Backed Run Engine:                                            │
  │      ├─ Deterministic SOP / DAG Runner (Digest, Weekly Review, Triage)  │
  │      └─ Bounded ReAct Loop (max_rounds, max_cost_usd, timeout_ms)       │
  │  - Persistent Cron/Interval Scheduler (lease-locked in SQLite)          │
  │  - Step Checkpointer (async / exit / sync) + Suspend / Resume / Fork    │
  │  - Embedded Deterministic Watchdog (liveness, budget, loop-breaker=3)   │
  │  - Optional Milestone Verifier (cheap model check on critical outputs)  │
  └───────────────┬─────────────────────────────────────────────────────────┘
                  │ StepExecution (idempotency_key + credential_scope)
                  ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 3 · ISOLATED CAPABILITIES & COMPUTE (`src/capabilities/`)         │
  │  - Tier A · First-Party Connectors: Email, GitHub, Search, RSS, HTTP    │
  │  - Tier B · Pinned MCP Clients: `@modelcontextprotocol/sdk` (Stdio via  │
  │             `sandbox-broker` OR StreamableHTTP via Host Egress)         │
  │  - Tier C · Sandbox Compute (`sandbox-broker`) + Lazy Browser (`CDP`)   │
  └───────────────┬─────────────────────────────────────────────────────────┘
                  │ Surrogate Handle (cred://...)
                  ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ CROSS-CUTTING ENFORCERS (Never Bypassable)                              │
  │  - APPROVAL (`src/approval/`): Policy ∩ Scope ∩ Out-of-Band User Grant │
  │  - VAULT    (`src/vault/`):    AES-256-GCM Vault + Host Egress Injection│
  └─────────────────────────────────────────────────────────────────────────┘
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 4 · MEMORY & ATTENTION STEWARD (`src/steward/`)                   │
  │  - Async Post-Turn Claim + Spark Triage + Rolling Thread Compaction     │
  │  - Nightly Dreaming (dedup, salience decay, isolated `inferred` logs)   │
  │  - Attention Triage Engine (Focus-Mode aware scoring & anti-fatigue)    │
  │  - Nightly Housekeeping (workspace TTL, cache GC, 80%/90% disk guard)   │
  └─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Plane-by-Plane Engineering Specifications

### Plane 1: Interaction & Presence (`src/interaction/`)
- **Gateway & Sync Bus**: Terminates HTTPS REST + WebSocket (`GET /ws`). Authenticates device SHA-256 token hashes, tracks active presence, deduplicates offline outbox writes via `client_mutation_id`, and streams monotonic `event_log` updates.
- **Attention Capsule Aggregator**: Maintains a lightweight real-time projection (`attention_queue` + open `approvals`) so unresolved items surface cleanly at the top of the UI regardless of scroll depth.
- **Prefix-Stable Context Assembly (`composeState`)**:
  Structured explicitly to maximize provider **Prompt Caching** (Anthropic / OpenAI / Gemini prefix reuse):
  1. **Immutable Prefix (Cache-Friendly)**: System Contract + `character.json` + Active Capability/MCP Tool Schemas + Pinned Core Memory Block (~4k token cap).
  2. **Semi-Static Anchor**: Rolling Thread Summary (`thread_summaries`) when active conversation exceeds sliding window.
  3. **Dynamic Suffix (Per-Turn)**: Local time/timezone + active **Focus Mode** (`deep_focus | work | life | quiet`) + Active Run deltas + Hybrid-recalled Archival Claims (`0.7 vec + 0.3 FTS5`) + Recent sliding turns.
- **Dual-Mode Turn Routing**:
  - **Direct Turn (Fast Path)**: Simple Q&A, direct memory lookup, and instant **Thought Spark** capture (`"记一下..."`) resolve inline without spawning a `Run` or cluttering `轨迹`.
  - **Durable Job Handoff**: Multi-step research, tool workflows, scheduled jobs, or approval-gated actions enqueue a `Run` in Plane 2 and yield immediately so chat stays fluid.

### Plane 2: Durable Orchestrator & Scheduler (`src/orchestrator/`)
- **Unified SQLite Execution Engine**: Owns `runs`, `run_steps`, `run_checkpoints`, `run_context`, `run_incidents`, and `routines`.
- **Two Execution Modes**:
  1. **Declarative SOP / DAG Workflows**: Typed JSON/TS pipelines (`sop.digest.daily`, `sop.review.weekly`, `sop.library.triage`) passing artifact references and typed JSON between steps, with `HumanGate` interrupts and an explicit fallback escape hatch to bounded exploration if a fixed parser encounters novel structure.
  2. **Bounded ReAct Loop**: Constrained by `max_rounds: 12`, `max_cost_usd`, and `timeout_ms: 60m`.
- **Deterministic Watchdogs & Checkpointing**:
  - Zero-LLM heartbeats, hard step timeouts, direct `model_usage` budget ceilings, and incident circuit breakers (`max_reopens = 3`).
  - Step checkpoints (`async` / `exit` / `sync` durability) + mandatory `idempotency_key` on side-effecting capabilities.

### Plane 3: Isolated Capabilities & Compute (`src/capabilities/`)
- **Tier A · First-Party Host Connectors (`connectors/`)**: Typed TS adapters (IMAP/SMTP, GitHub, Web Fetch/Search, Calendar, RSS) invoking host-side Vault Egress after Approval checks.
- **Tier B · Pinned MCP Clients (`mcp/`)**: Uses `@modelcontextprotocol/sdk` (`docs/schemas/mcp.schema.json`):
  - Local/untrusted MCP servers run via `StdioClientTransport` inside `sandbox-broker` (`--network=none` or allowlisted bridge).
  - Remote MCP servers prefer **stateless per-request `StreamableHTTPClientTransport`** (`protocol_version` `2025-11-25` / `2026-07-28`) through Host Egress with pinned manifest hashes, **OAuth 2.1 + PKCE (`S256`) + RFC 9728/8707 resource indicators**, `approval/`-gated server `elicitation` (`elicitation_policy`), and advisory-only tool hints (`read_only_hint` never weakens Ailora policy risk tiers).
- **Tier C · Sandbox Compute & Lazy Browser**:
  - Untrusted code/shell runs via `sandbox-broker` (`--network=none`, `--read-only`, `--cap-drop=ALL`, `tasks/<run-id>/` only). `ailora-core` **never** mounts `/var/run/docker.sock`.
  - `ailora-browser` (Playwright Chromium CDP) starts **lazily on demand** and **auto-sleeps after 5m idle** (`0 MB` idle RAM on 2C/2G hosts).
- **Interactive Artifacts & Custom Boards (`画板`)**: Outputs (Markdown reports, CSV/JSON tables, Mermaid diagrams, code diffs, isolated HTML previews) and user-grown interactive Custom Boards (`boards`, `html_app` / `gallery` / `dashboard` / `collection` / `note`) persist in `library_items` / `boards` and communicate with Brain state strictly over Zod-validated `BoardBridge` contracts inside the **Right Reading Spread** or Top Studio Ribbon views.

### Plane 4: Memory & Attention Steward (`src/steward/`)
- **Async Post-Turn Extraction & Compaction**: Extracts factual claims (`source_message_id` + `source_quote`), classifies quick Sparks, and updates `thread_summaries` once raw turn history passes compaction thresholds.
- **3-File Living Identity Maintenance (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`)**: Reconciles all background claims, salience decay, and companion reflections (including prose impressions of the user inside `SOUL.md`) into the 3 human-facing documents stored in `identity_docs`. User edits to these 3 files reconcile transactionally back into `claims` + `claim_versions` (`BEGIN IMMEDIATE`), freeing the default UI from raw memory tables or rollback controls.
- **Sleep-Time Compute & Nightly Dreaming**: During idle downtime, `steward/` runs **Sleep-Time Compute** consolidation—deduplicating claims, resolving historical intervals via bi-temporal `claims.valid_at` / `invalid_at` + `supersedes_claim_id` (non-destructive invalidation without losing timeline history), applying salience decay, and storing speculative reflections strictly inside `memory/reflections/*.md` (`inferred = true`).
- **Attention Triage Engine & Interruption Budgeting**:
  Computes an attention priority score against the user's current **Focus Mode** and daily interruption budget:
  - `capsule`: Urgent approvals or critical anomalies (suppressed to `digest` during `deep_focus` unless safety/expiry critical).
  - `digest`: Actionable highlights queued for the next Morning/Evening Digest.
  - `goals`: Live updates to tracked monitors (`Goals & Trackers`).
  - `archive`: Routine completions logged silently (`NO_REPLY`).
- **Nightly Housekeeping**: Cleans `tasks/` older than 7 days, trims `cache/` at `>=80%` disk, protects writes at `>=90%`.
