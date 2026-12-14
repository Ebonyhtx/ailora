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
  │  - Built-in peer agent runtime: canonical toolset + `finish`             │
  │  - Read-hash persistence, session/round transcript, deterministic idempotency │
  │  - Repo map prefix cache, sandbox project checks, acceptance evidence    │
  │  - Skill catalog (`SKILL.md` index + on-demand `read_skill`)             │
  │  - External adapters: codex / claude_code / acp / http_agent             │
  │  - Deliverable publish → Collection + reply cards                        │
  └───────────────┬──────────────────────────────────────────────────────────┘
                  │ capability request (idempotency_key + scope)
                  ▼
  ┌──────────────────────────────────────────────────────────────────────────┐
  │ 4 · CAPABILITIES (`src/capabilities/`)                                   │
  │  - Host connectors: email / github / http-fetch / search                 │
  │  - MCP: StreamableHTTP OAuth 2.1 PKCE + stateless stdio_sandbox          │
  │  - Sandbox broker (`--network=none`, read-only, cap-drop=ALL)            │
  │  - BrowserBroker + lazy CDP sidecar / MV3 extension / narrow PWA viewer  │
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
- **Handoff**: `onBeforePostRunReply` routes worker results back into the originating thread with a unified `content_blocks` payload: board previews plus **one `delivery_group` block** aggregating deliverables across the run tree (with `worker_label` per item); legacy `attachments` stay mirrored for older clients. Collection publishing dedupes by `(source_run_id, content_hash)`, boards without `entry_library_item_id` still emit `board_preview`, and non-builtin adapter artifacts are published into the group. Routine runs respect quiet hours and `[NO_REPLY]`.
- **Acceptance gate (Wave 3)**: after a completed attempt on a run with explicit `acceptance_criteria`, `BuiltInRunWorker` calls `WatchObserver.inspectAcceptance`. A rejection records a `next_step='reopen'` checkpoint, stores plain-language feedback in `run_context.acceptance_feedback`, and re-executes the adapter once; a second rejection transitions to `failed` (`ERR_ACCEPTANCE_FAILED`, `acceptance_status='failed'`) with a plain-language summary. Criterion-less runs are advisory and never blocked.

### 3.3 Worker (`src/worker/`)
- **Canonical tools (`builtin-tools.ts` is authoritative)**: `read`, `write`, `edit`, `apply_patch`, `git_status`, `git_diff`, `glob`, `grep`, `shell`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `spawn_subagent`, `update_plan`, `ask_user`, `finish`.
- **Plan tool**: `update_plan({ steps?, advance_to?, complete_current? })` publishes/advances the user-facing checklist; steps are stored by `plan-store` with Orchestrator-owned statuses (`pending|running|done|failed|blocked|skipped`).
- **Safety & edits**: read hashes persist in `run_context.worker_read_hashes`; `write` refuses to clobber an existing file unless read, matched by `expected_hash`, or explicitly `overwrite: true`; `edit` requires a fresh read hash or matching `expected_hash` and matches exactly/line-level by default (`fuzzy: true` enables indentation/anchored fuzzy matching and returns a `diff` preview); `apply_patch` parses unified diffs with exact/line-level context, preflight + atomic multi-file write + rollback + `dry_run`. `git_status`/`git_diff` are read-only.
- **Transcript & durable state**: each outer round projects new `run_steps` into a bounded `<tool_transcript>` message (tool name, sanitized input, bounded output, `output_ref`). `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback` and `tool_idem:*` live in `run_context`; workspace mutations bump the version and side-effecting tools carry deterministic idempotency keys.
- **Repo map**: `repo-map.ts` builds a bounded mtime-cached prefix (paths/languages, package scripts, test files, exported symbols) with no vector DB; stale entries refresh when file mtimes change.
- **Sandbox & acceptance**: `shell` and declared `package.json` checks (`test`/`typecheck`/`lint`) run through the broker with the shared `DEFAULT_SANDBOX_IMAGE`; checks record `worker.acceptance` evidence rows and persist `acceptance_result`. Checks are hard-gated only for runs with explicit `acceptance_criteria`.
- **Skills**: `skill-catalog.ts` indexes bundled and `workspace/custom-skills/` `SKILL.md` bundles in a compact prefix and exposes on-demand reading through `read({ path: "skill:<slug>" })` (persisted with `write({ path: "skill:<slug>", content })`). Every custom bundle is re-vetted on load (`manifest.json` must exist and pass pinned sha256 + dangerous-pattern checks); tampered bundles are quarantined in `skill_registry` and hidden from catalog/read.
- **Deliverables**: `finish.deliverable_paths` (up to 24) / `publish_to_collection` publish files into `library_items`; auto-publish covers all candidate files (max 24), deduped by `(source_run_id, content_hash)`; the reply carries board previews and one `delivery_group` block.

### 3.4 Watch (`src/watch/`)
- Read-only observer: acceptance inspection (`inspectAcceptance` reads persisted `run_context.acceptance_result` for deterministic check verdicts before optional LLM evaluation), footprint/step projection (`plan-projection.ts`: projects `run_plan_steps`, evidence links, worker groups, maps `awaiting_approval` running steps to `blocked`, and returns `has_plan: false` for legacy runs), goal progress.
- May import only `db`, `llm`, `config`, `protocol`; never mutates runs or contacts the user.

### 3.5 Capabilities (`src/capabilities/`)
- **Host connectors**: typed adapters gated by `approval/` and `vault/` egress.
- **MCP**: pinned `StreamableHTTPClientTransport` through host egress. Manifest digest is verified on every live operation; OAuth 2.1 PKCE S256 + RFC 8707 `resource` is wired through `POST /api/mcp-servers/:id/oauth/start` and `/oauth/callback` (single-use `mcp_oauth_sessions`, token stored in vault as `cred://mcp-oauth-<id>`). Elicitation honors `deny` (decline) and `approval_gated` via an injected host decision callback (default fail-closed decline when no callback is supplied; no elicitation approval UI yet). Stateless `stdio_sandbox` servers run one-shot `initialize`/`tools/list`/`tools/call` JSON-RPC through `sandbox-broker` `stdin_text`; stateful stdio servers are rejected.
- **Untrusted compute**: `sandbox-broker` only (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, `tasks/<run-id>/` mount) with the shared `DEFAULT_SANDBOX_IMAGE` contract (server `AILORA_SANDBOX_IMAGE` defaults to the same value; broker allowlist is the sole authority). Core never mounts `/var/run/docker.sock`.
- **Browser (Wave 5, ADR-0023)**: `orchestrator/browser-broker.ts` owns one action contract across providers and persists `browser_sessions`; `capabilities/browser-provider.ts` connects Playwright over CDP to the lazy `ailora-browser` sidecar (core never embeds Chromium), validates downloads into `tasks/<run-id>/quarantine/`, and wraps page text as untrusted data (bounded to 12k chars). `orchestrator/browser-bridge.ts` serves `/browser-bridge` for the unpacked Chrome/Edge MV3 extension in `extensions/ailora-browser/` with hashed pairing tokens and per-tab grants. Narrow-viewport (`<=640px`) web clients get a `浏览` tab + `BrowserSessionDialog`; native `apps/mobile`/`apps/desktop` remain v1.1 planned.
- **Connector policy & pre-approvals**: `approval/policy.ts` stores Allow/Ask/Deny per connector (default `ask`; `deny` blocks HTTP/browser). `approval/preapproval.ts` binds purchases to merchant/amount/use-case with <=15m TTL; checkout still requires a fresh `once` approval at execution time. HTTP 429 / challenge and browser 429 are non-retryable hard stops.

### 3.6 Steward (`src/steward/`)
- Post-turn claim/spark extraction with `source_message_id` + `source_quote` provenance.
- Bi-temporal claims (`valid_at` / `invalid_at` / `supersedes_claim_id`), salience decay, nightly dreaming, isolated `memory/reflections/*.md` (`inferred`).
- 4-file identity reconciliation (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`) with snapshots/undo, daily notes `memory/YYYY-MM-DD.md`, CJK-safe people/groups relation pages, user-editable `PROACTIVE_PREFERENCES.md`, versioned inferred `ALIGNMENT.md`, `memory/inbox/*.md` candidates, and claim lineage/explain.
- Standalone **Attention Gate** (`attention-gate.ts`): focus-mode-aware scoring, quiet hours, daily interruption budget, dedupe/cooldown, expiry, and feedback debt; never composes or rewrites user-facing prose.
- Durable **Handoff Envelopes** (`run_handoffs`): main Agent checks freshness/novelty, Attention Gate decides capsule/digest/archive; workers never message the user directly.
- `SkillSteward` registry/vetting/quality quarantine (system skills read-only), `EvolutionSteward` proposal/eval/canary/rollback, and dry-run/lease/idempotent hygiene with 80%/90% disk policy, 30-day log retention, entropy metrics, and recycle-bin reminders 3 days before expiry.
- Day-0 reset: preview inventory, explicit second confirmation, wipes messages/files/runs/memory/identity/recycle bin/pending approvals and (by default) vault credentials; audit logs stay append-only with one content-free reset row.

---

## 4. Runtime Data Flows

1. **Chat turn** → interaction inserts user message → router decides direct vs durable → reply (with slips or deliverable cards) → steward claims in background.
2. **Durable run** → orchestrator spawns run → worker executes tools → capabilities gated by approval/vault → finish publishes deliverables → orchestrator posts reply + attachments → watch records footprint.
3. **Scheduled routine** → scheduler leases due routine → orchestrator runs SOP/worker → durable Handoff envelope → main Agent re-checks freshness/novelty → Attention Gate enforces quiet hours / focus / daily budget / dedupe → capsule delivers to chat, otherwise digest/archive.
4. **Worker failure** → watchdog increments incident → reopen (max 3) or fail-closed; no silent retry loops.

---

## 5. Known Gaps (tracked in `docs/09`)

- `sqlite-vec` / Drizzle are not installed; recall uses FTS5 BM25 + salience.
- Native `apps/mobile` and `apps/desktop` do not exist yet (v1.1). Mobile browser support today is the narrow-screen PWA `浏览` tab + screenshot/state dialog, not native remote streaming/WebRTC or an on-device WebView; `mobile-viewer` reuses the managed engine.
- The Chrome/Edge MV3 extension is an unpacked artifact (`extensions/ailora-browser/`) with unit/bridge tests only: not store-packaged, and `debugger` permission is optional/unused.
- MCP `approval_gated` elicitation has the policy + SDK handler but no UI/approval decision callback wired in `main.ts`, so it fails closed with decline; stateful `stdio_sandbox` servers are unsupported.
- Encrypted backup ships an `ailora-enc-v1` scrypt+AES-256-GCM envelope, but there is no 24-word recovery kit or client-side `.tar.zst.enc` archive; Litestream replication remains a deployment template.
- Dreaming-to-skill proposal loop and sandbox trial runs of custom skills are not wired.
- Optional LSP diagnostics remain unwired (see `docs/17` §2.2).
