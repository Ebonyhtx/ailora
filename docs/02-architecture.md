# 02 · System Architecture: Five-Layer Durable Execution Runtime

> **Document Status**: Authoritative v9.0 (2026-12-14)  
> **Architecture Pattern**: **SQLite-Backed Durable Execution Runtime** — five layers (`interaction`, `orchestrator`, `worker`, `watch`, `capabilities`, `steward`) plus cross-cutting enforcers (`approval`, `vault`, `llm`, `db`, `config`, `protocol`). The historical “4-Plane” model is superseded by [`adr/0017-unified-five-layer-runtime.md`](adr/0017-unified-five-layer-runtime.md).
> **Boundary Authority**: `eslint.config.mjs` defines 11 server elements; `scripts/check-boundaries.mjs` is the fast secondary gate.

---

## 1. System Topology

```text
  [ Web PWA (shipped) ]     [ Mobile Expo (v1.1) ]     [ Desktop Tauri (v1.1) ]
            │                        │                           │
            └────────────────────────┴───────────────────────────┘
                                     │ HTTPS + WSS (cookie session + seq cursor)
                                     ▼
  ┌──────────────────────────────────────────────────────────────────────────┐
  │ 1 · INTERACTION (`src/interaction/`)                                    │
  │  - AuthN/Z, device presence, multiplexed WSS event bus, outbox dedup     │
  │  - Prefix-stable context composer + One Agent Core (Turn profile)         │
  │  - Direct Turn (Q&A / explicit /spark / inline memory)                  │
  │  - `delegate_worker` handoff + post-turn claim validator                 │
  └───────────────┬──────────────────────────────────────────▲───────────────┘
                  │ SpawnRunCommand (via delegate_worker)    │ event_log deltas
                  ▼                                          │ (summary + refs)
  ┌──────────────────────────────────────────────────────────┴───────────────┐
  │ 2 · ORCHESTRATOR (`src/orchestrator/`)                                   │
  │  - SQLite run engine: SOP/DAG + bounded ReAct                            │
  │  - Cron/interval scheduler, checkpointer, watchdogs                      │
  │  - SOP DAG validation + ConcurrentRunPool                                 │
  └───────────────┬──────────────────────────────────────────────────────────┘
                  │ RunSpec / step execution
                  ▼
  ┌──────────────────────────────────────────────────────────────────────────┐
  │ 3 · WORKER (`src/worker/`)                                               │
  │  - Built-in peer agent runtime: 12 universal tools + `finish`            │
  │  - Read-before-modify guards, atomic multi-hunk edits                    │
  │  - Skill catalog (`SKILL.md` index + on-demand `read_skill`)             │
  │  - External adapters: codex / claude_code / acp / http_agent             │
  │  - Deliverable publish → Collection + reply cards                        │
  └───────────────┬──────────────────────────────────────────────────────────┘
                  │ capability request (idempotency_key + scope)
                  ▼
  ┌──────────────────────────────────────────────────────────────────────────┐
  │ 4 · CAPABILITIES (`src/capabilities/`)                                   │
  │  - Host connectors: email / github / http-fetch / search                 │
  │  - MCP: StreamableHTTP via host egress (PKCE wiring planned)             │
  │  - Sandbox broker (`--network=none`, read-only, cap-drop=ALL)            │
  │  - Lazy Playwright sidecar (`ailora-browser`, 5m idle shutdown)          │
  └───────────────┬──────────────────────────────────────────────────────────┘
                  │
  ┌───────────────┴──────────────────────────────────────────────────────────┐
  │ 5 · STEWARD (`src/steward/`)          + READ-ONLY WATCH (`src/watch/`)    │
  │  - Post-turn claims/sparks, compaction, dreaming, housekeeping           │
  │  - Attention triage & anti-interruption budget                           │
  │  - Watch: acceptance inspection + footprint/goal projection (no writes)  │
  └──────────────────────────────────────────────────────────────────────────┘

  Cross-cutting (never bypassable):
    approval/ (policy gate) · vault/ (secrets) · llm/ (ModelGateway + model_usage)
    db/ (node:sqlite + migrations) · config/ · protocol/ (Zod contracts)
```

---

## 2. Boundary Matrix (enforced by `eslint.config.mjs`)

| Element | May import |
| :--- | :--- |
| `server-config` | (none) |
| `server-db` | `config` |
| `server-llm` | `config`, `db`, `vault`, `protocol` |
| `server-vault` | `config` |
| `server-approval` | `db`, `config`, `protocol` |
| `server-capabilities` | `approval`, `vault`, `llm`, `db`, `config`, `protocol` |
| `server-worker` | `capabilities`, `approval`, `llm`, `db`, `config`, `protocol`, `model-option-map` |
| `server-watch` | `db`, `llm`, `config`, `protocol` (read-only) |
| `server-orchestrator` | `worker`, `watch`, `capabilities`, `approval`, `llm`, `db`, `config`, `protocol`, `model-option-map` |
| `server-steward` | `db`, `llm`, `vault`, `config`, `protocol` |
| `server-interaction` | everything except raw sandbox drivers, MCP subprocess managers, Playwright internals, and vault decryption APIs |

`packages/{core,protocol,design-tokens,model-option-map}` contain **zero JSX** and zero DOM/RN imports.

---

## 3. Layer Specifications

### 3.1 Interaction (`src/interaction/`)
- **Gateway & Sync Bus**: terminates HTTPS REST + WebSocket, authenticates session cookies / device tokens, tracks presence, deduplicates outbox writes via `client_mutation_id`, streams monotonic `event_log` updates.
- **Prefix-Stable Context Assembly (`composeState`)**:
  1. **Immutable prefix**: system contract + `character.json` + active capability/MCP tool schemas + pinned core memory (~4k token cap).
  2. **Semi-static anchor**: rolling thread summary once the window overflows.
  3. **Dynamic suffix**: local time/timezone + focus mode + run deltas + recalled claims + recent turns.
- **Routing (ADR-0021)**:
  - **Control fast paths**: only explicit `/spark`, `/stop`, and `/run` (or `forceDurableRun`) are resolved deterministically before the model. `/spark` captures a thought; `/stop` cancels active work; `/run <intent>` spawns an explicit durable task.
  - **Direct Turn**: conversation runs through the one Agent Core under the `conversation` tool profile (read-only + presentation/desk controls + `delegate_worker` + `inline_memory`). Plain chat and preferences finish inline without a `run`.
  - **Durable handoff**: only the model's `delegate_worker` tool spawns a self-contained Task (`goal`, `constraints`, `acceptance_criteria`, `deliverables`, `context_refs`) and returns immediately. Semantic phrase routing (`isDocumentIntent`, SOP phrase matching, L2 planner) has been removed; `AILORA_LEGACY_SEMANTIC_ROUTER=1` is a temporary one-release rollback flag.
  - **Post-turn validator**: a reply that claims completion without a matching successful tool in the same turn is replaced (after one corrective retry) by an honest not-done reply.

### 3.2 Orchestrator (`src/orchestrator/`)
- Owns `runs`, `run_plan_steps`, `run_steps`, `run_checkpoints`, `run_context`, `run_incidents`, and `routines`.
- **Plan state machine (`db/plan-store.ts`)**: `update_plan` proposals replace steps or advance the current pointer; the model never writes arbitrary terminal statuses. Orchestrator transitions finalize plan steps on completion/cancel/failure, and record `runs.acceptance_status`. `run_steps` rows link to `run_plan_steps` via `plan_step_id` with `worker_id` / `tool_name` / `approval_state` / `output_ref`.
- **Worker attribution**: every Run carries `worker_id`, `worker_label`, and `worker_role` (`lead` / `subagent` / `scheduled` / `sop`); subagents spawned through `spawn_subagent` get their own plan/evidence worker group.
- **SOP/DAG runner**: typed pipelines (`sop.digest.daily`, `sop.review.weekly`, `sop.library.triage`) with human gates and a bounded-exploration fallback.
- **Bounded ReAct loop**: `max_rounds`, `max_cost_usd`, `timeout_ms: 60m`.
- **Watchdogs**: zero-LLM heartbeats, hard timeouts, budget ceilings, incident breaker (`max_reopens = 3`); strictly read-only.
- **Handoff**: `onBeforePostRunReply` routes worker results back into the originating thread with a unified `content_blocks` payload: board previews plus **one `delivery_group` block** aggregating deliverables across the run tree (with `worker_label` per item); legacy `attachments` stay mirrored for older clients. Routine runs respect quiet hours and `[NO_REPLY]`.

### 3.3 Worker (`src/worker/`)
- **Core tools**: the 12 universal tools (`read`, `write`, `edit`, `shell`, `glob`, `grep`, `list`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `spawn_subagent`) plus `update_plan`, `ask_user`, and `finish`.
- **Plan tool**: `update_plan({ steps?, advance_to?, complete_current? })` publishes/advances the user-facing checklist; steps are stored by `plan-store` with Orchestrator-owned statuses (`pending|running|done|failed|blocked|skipped`).
- **Safety**: `write` refuses to overwrite an existing file that was not read in this run; `edit` requires a fresh read hash and rejects stale hashes; multi-hunk edits apply atomically or roll back.
- **Skills**: `skill-catalog.ts` indexes bundled and `workspace/custom-skills/` `SKILL.md` bundles in a compact prefix and exposes `read_skill` on demand.
- **Deliverables**: `finish.deliverable_paths` / `publish_to_collection` publish files into `library_items`; the reply carries board previews and one `delivery_group` block.

### 3.4 Watch (`src/watch/`)
- Read-only observer: acceptance inspection (`inspectAcceptance`), footprint/step projection (`plan-projection.ts`: projects `run_plan_steps`, evidence links, worker groups, maps `awaiting_approval` running steps to `blocked`, and returns `has_plan: false` for legacy runs), goal progress.
- May import only `db`, `llm`, `config`, `protocol`; never mutates runs or contacts the user.

### 3.5 Capabilities (`src/capabilities/`)
- **Host connectors**: typed adapters gated by `approval/` and `vault/` egress.
- **MCP**: pinned `StreamableHTTPClientTransport` through host egress. Manifest-digest, OAuth 2.1 + PKCE S256, RFC 8707 resource-indicator, and approval-gated elicitation helpers exist, but the live OAuth/elicitation flow is **not wired yet** (P2-6). `stdio_sandbox` runners remain planned.
- **Untrusted compute**: `sandbox-broker` only (`--network=none`, `--read-only`, `--cap-drop=ALL`, `tasks/<run-id>/` mount). Core never mounts `/var/run/docker.sock`.
- **Browser**: lazy `ailora-browser` CDP sidecar; read-only inspection today, interactive takeover planned.

### 3.6 Steward (`src/steward/`)
- Post-turn claim/spark extraction with `source_message_id` + `source_quote` provenance.
- Bi-temporal claims (`valid_at` / `invalid_at` / `supersedes_claim_id`), salience decay, nightly dreaming, isolated `memory/reflections/*.md` (`inferred`).
- 3-file identity reconciliation (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`), nightly housekeeping (7-day task TTL, cache GC, disk guards, 30-day trash purge).
- Attention triage: focus-mode-aware scoring and `max_proactive_per_day` budget; never messages the user directly.

---

## 4. Runtime Data Flows

1. **Chat turn** → interaction inserts user message → router decides direct vs durable → reply (with slips or deliverable cards) → steward claims in background.
2. **Durable run** → orchestrator spawns run → worker executes tools → capabilities gated by approval/vault → finish publishes deliverables → orchestrator posts reply + attachments → watch records footprint.
3. **Scheduled routine** → scheduler leases due routine → orchestrator runs SOP → handoff checks quiet hours / `[NO_REPLY]` / proactive budget → triage decides capsule/digest/archive.
4. **Worker failure** → watchdog increments incident → reopen (max 3) or fail-closed; no silent retry loops.

---

## 5. Known Gaps (tracked in `docs/09`)

- `sqlite-vec` / Drizzle are not installed; recall uses FTS5 BM25 + salience.
- Acceptance verifier, proactive daily budget on routine delivery, and checkpoint forking are implemented as modules but not fully wired into the live path.
- MCP `stdio_sandbox` runners, PKCE wiring, and skill vetting at catalog load are pending.
- Generated artifact auto-attachment covers the common single-deliverable path; multi-file and direct-turn inline blocks still need work.
