# ADR-0123: Unified AgentLoop Engine, Minimal Async Subagents, Shared Persistent Workspace & True Async Main-Thread Inbox

- **Status**: Accepted (2026-12-31)
- **Domains**: Architecture / Protocol / DB / Capabilities / Worker / Orchestrator / Interaction / Steward / Watch / Web UI / Docs / Testing
- **Supersedes / Amends**:
  - Supersedes the Clean-Room Verifier (`worker/evaluator/**`), Acceptance Pipeline (`orchestrator/acceptance/**`), amnesic/sidecar `acceptance-presentation.ts`, SOP pipeline shells (`worker-sop-pipelines.ts`, `builtin-sops.ts`), `worker/acceptance.ts`, and `watch/carrier-floor.ts` 8-gate verification routing from ADR-0041, ADR-0042, ADR-0056, ADR-0069 (Phase 3 evaluator/carrier-floor), ADR-0113 (3-layer verification funnel), and ADR-0116 (acceptance routing)
  - Amends ADR-0021 / ADR-0034 / ADR-0040 / ADR-0047 / ADR-0122 (unifies Main and Subagent execution onto one `AgentLoop` engine; replaces `delegate_worker`/`steer_worker`/`inspect_worker` bureaucracy with the minimal 3-tool async subagent model `spawn_subagent`/`send_message`/`manage_subagents` with built-in `'research'` and `'worker'` templates; adds explicit `publish_to_collection` and `publish_board` delivery boundary tools)
  - Amends ADR-0089 / ADR-0096 / ADR-0115 / ADR-0122 (replaces per-run isolated `tasks/<run-id>/` as the default working area with a single persistent `<dataDir>/workspace/` protected by 4 structural zero-heuristic concurrency layers + Linux `bwrap 0.9.0` secret isolation; replaces `superseded`-abort concurrent submits with durable SQLite `thread_inbox` + `agent_messages`, `202 Accepted` async enqueue, and step-boundary inbox injection)

## 1. Context & First-Principles Motivation

Ailora evolved over earlier phases into a two-engine, multi-gate architecture: a conversational `main` turn loop in `server-interaction` that could not directly touch files, run shell commands, or inspect workspace state; a separate `worker` ReAct engine in `server-worker` dispatched via heavy structured `delegate_worker` briefs; an 8-check Layer-0 carrier floor in `server-watch`; an 11-tool Clean-Room Verifier subagent (`worker/evaluator/**`) orchestrated by an 11-module acceptance pipeline (`orchestrator/acceptance/**`); a separate presentation takeover step (`interaction/acceptance-presentation.ts`); and hardcoded SOP shells (`worker-sop-pipelines.ts`, `builtin-sops.ts`).

Real-world production usage exposed five compounding structural costs of that design:

1. **Bureaucratic Verification Overhead & Context Amnesia**: Routing simple tasks through `delegate_worker` → per-run ephemeral `tasks/<run-id>/` → carrier floor → clean-room verifier → acceptance decision → presentation takeover multiplied latency, token spend, and failure modes (`env_unavailable`, `budget_checkpoint`, double-summarization) while forcing `main` to guess task metadata up front instead of reasoning directly over real workspace artifacts.
2. **Split Execution Engines & Model Drift**: Maintaining separate loop implementations for `main` and `worker` duplicated streaming, context compaction, tool-result spilling, and safety logic, while tier-switching sidecars risked silently diverging from the user's chosen model and `reasoning_effort`.
3. **Ephemeral Per-Run Workspace Fragmentation**: Isolating every single task inside a throwaway `tasks/<run-id>/` forced repeated environment setup, lost installed CLI/Python tooling between turns, and made iterative multi-turn collaboration on real projects awkward.
4. **Heavy Delegation API & Unidirectional Handoffs**: `delegate_worker` required pre-declaring verification briefs, artifact kinds, and route flags, and workers could only report back at terminal completion (`finish`) rather than conversing asynchronously with the real Main Agent.
5. **Interruptive Request-Response Chat**: Blocking `POST /api/threads/:id/messages` until turn completion—and superseding/aborting in-flight turns whenever a user sent a follow-up thought—broke natural asynchronous collaboration and wasted in-flight progress.

This ADR establishes a five-pillar first-principles simplification: one unified `AgentLoop` engine, complete excision of the Clean-Room Verifier and Acceptance Pipeline, a minimal 3-tool async subagent model, a single persistent shared workspace with structural concurrency safety, and a true async SQLite-backed main thread inbox.

## 2. Decision — The Five Pillars

### 2.1 Pillar A — Complete Excision of Clean-Room Verifier, Acceptance Pipeline & SOP Shells

Zero dual-track feature toggles are permitted. The following modules are permanently excised:

- **Excised Modules**:
  - `apps/server/src/worker/evaluator/**` (11-tool clean-room evaluator runtime, session, evidence ledger, verdict validator, budgets, fuses)
  - `apps/server/src/orchestrator/acceptance/**` (acceptance pipeline, route derivation, carrier-floor orchestration, evaluator dispatch, retry policy, repair loop, handoff/decision orchestration)
  - `apps/server/src/interaction/acceptance-presentation.ts` (post-acceptance sidecar presentation takeover; replaced by waking the real Main Agent via `thread_inbox`)
  - `apps/server/src/worker/worker-sop-pipelines.ts` and `apps/server/src/orchestrator/run-worker/builtin-sops.ts` (hardcoded SOP pipeline shells)
  - `apps/server/src/worker/acceptance.ts` (declared-check acceptance harness, after extracting `detectWorkspaceToolchain`)
  - `apps/server/src/watch/carrier-floor.ts` (8-gate Layer-0 carrier floor routing)
  - `packages/protocol/src/evaluator.ts` (marked `@deprecated` in Stage 0 so parallel worktrees compile cleanly; deleted in WS-A alongside the 9 verifier-only tools in `packages/protocol/src/tool-registry.ts`: `artifact_read`, `artifact_glob`, `artifact_grep`, `verify_exec`, `verify_job_start`, `verify_job_poll`, `verify_job_kill`, `verify_browser`, `submit_verdict`, and the `'verifier'` profile tag on `read_library`/`inspect_image`)
- **Extracted & Preserved Real Utilities**:
  - `image.ts` (binary image format/dimension/pixel inspection helpers extracted from `worker/evaluator/image.ts`)
  - `fs-guard.ts` (Linux `/proc/self/fd` `O_NOFOLLOW` dirfd containment helpers extracted from `worker/evaluator/session/fs-guard.ts`)
  - `estimateSerializedToolsTokens` (extracted from `worker/evaluator/agent.ts`)
  - `detectWorkspaceToolchain` (extracted from `worker/acceptance.ts`)
  - Existing Interactive App / Board secondary-edit hydration (`worker/skills/interactive-app.ts`: `extractCleanBoardHtml`, `verifyInteractiveAppHtml`, `verifyInteractiveAppBundle`, `generateBoardHtmlDetailed`, plus board-edit workspace hydration helper) and `worker/skills/avatar-pack.ts`
  - **Routine Inbox Emitter** (`orchestrator/routine-inbox-emitter.ts`): replaces `builtin-sops.ts` for reminders and scheduled routines by emitting `routine_event` rows into `thread_inbox`, supporting `[NO_REPLY]` silent completion and `AttentionGate` coalescence (explicit user reminders remain exempt from silence gates, audited and deduplicated)
  - Preserved intact: `worker/checkpoint-evidence.ts` and web `CheckpointCard`, `orchestrator/run-worker/goal-commit.ts`, `capabilities/browser/verify-clean-room.ts::verifyBundle` (invoked by `publish_board` for `app_bundle` publication smoke verification), and `worker/deliverable-filter.ts`
- **Historical Data & Backup Compatibility**:
  - Existing SQLite `runs` rows with `agent_role = 'verifier'` or `'coordinator'`, historical `subagent_handoffs`, `verification_decisions`, and `acceptance_decisions` rows, and existing backup/restore bundles remain 100% read-only compatible; no table is dropped and `0001_baseline.sql` is never mutated.

### 2.2 Pillar B — Unified Single `AgentLoop` Engine & Deterministic Context Guardrails

1. **Single Engine Within the Locked 19-Element Boundary Matrix**:
   - `server-worker` (`apps/server/src/worker/agent-loop.ts`) hosts the single unified `AgentLoop` execution engine alongside the shared workspace/shell/browser/MCP/media/publish tool factories (`worker/tools/*`).
   - `server-orchestrator` (`apps/server/src/orchestrator/`) hosts `ThreadInboxCoordinator`, `SubagentManager`, and the facade exposing `AgentLoop` + main workspace tool wiring to `server-interaction`.
   - `server-interaction` (`apps/server/src/interaction/`) imports ONLY `server-orchestrator` (plus `server-steward`, `server-approval`, `server-llm`, `server-db`, `server-config`, shared packages) — it **NEVER** imports `server-worker`, `server-capabilities`, or `server-vault`. `server-worker` **NEVER** imports `server-vault`. `scripts/boundary-matrix.mjs` remains unchanged at **19 boundary elements**.
2. **100% User-Authoritative Model & `reasoning_effort`**:
   - Both `main` and subagent `AgentLoop` runs strictly honor the user's selected model and explicit `reasoning_effort` (zero silent downgrade, zero hidden `fast_cheap` tier substitution, zero reasoning-level stripping on retries per ADR-0075).
   - Background maintenance (`server-steward`) strictly respects the user's configured maintenance model and reasoning level.
3. **Three Deterministic Context Guardrails (Zero Keyword/Regex Classification)**:
   - **8–12 KiB Tool Output Auto-Spill**: Any tool output exceeding `TOOL_OUTPUT_SPILL_DEFAULT_BYTES` (`12_288` B, configurable within `8_192..12_288` B) spills atomically to `<dataDir>/workspace/.scratch/tool-outputs/<tool>-<sha8>.txt` and returns a bounded head/tail preview with the exact readable path.
   - **Zero-LLM Observation Masking**: Deterministic quantized-block masking (`steward/context-masking.ts`, injected into `AgentLoop`) compacts older large observations and attachments outside the recent window without mutating SQLite/files or breaking prompt-cache prefixes.
   - **60% / 75% Context Compaction**: Post-turn async soft compaction triggers at `60%` of the active model's real context window while prompt caches are warm; pre-turn/in-loop synchronous compaction triggers at `75%` (40% low-water target, 90% hard cap).
4. **First-Principles Delegation Contract & Non-Blocking Soft Step Nudge**:
   - The system contract teaches `main` directly from first principles when to execute inline vs. parallelize/offload via `spawn_subagent` — zero keyword/regex intent routers or closed task-type classifiers.
   - When a main turn reaches `>= 4` (`SOFT_DELEGATION_NUDGE_HEAVY_STEPS = 4`) heavy workspace/shell/browser steps, `AgentLoop` injects a concise, non-blocking soft nudge reminding `main` it may spawn background subagents if work is long-running or parallelizable; `main` retains full judgment.
5. **Step-Boundary Inbox Polling**:
   - At every inter-step boundary inside `AgentLoop`, an injected `pollInbox()` hook atomically drains newly arrived `thread_inbox` rows (for `main`) or undelivered `agent_messages` (for subagents) and appends them to the live loop trajectory without aborting in-flight progress.
6. **Fail-Closed `origin_channel === 'inbound_email'` Taint Isolation**:
   - Preserved structurally across the unified `AgentLoop`: untrusted delimiter wrapping on every input/replay/recall surface; strips inline memory tools, `manage_watch`, `present_setup_card`, `manage_plugin`, `save_skill`, `git`, and `mcp_list_tools`; forces `builtin` execution with `permissionMode = 'ask'` and `network_profile = 'none'`; blocks `acp`/`a2a` dispatch, MCP `readOnlyHint` bypass, Steps 2/3/4 auto-allows, and `browser_site_states` injection.

### 2.3 Pillar C — Minimal 3-Tool Async Subagent Model

Replaces `delegate_worker`, `steer_worker`, and `inspect_worker` (marked `@deprecated` in Stage 0 for clean Stage 1 compilation, removed in WS-C) with three orthogonal, persistent tools:

| Tool | Profiles | Contract |
| :--- | :--- | :--- |
| `spawn_subagent` | `main` | Launches an async subagent Run (`template: 'research' \| 'worker'`, `context_mode: 'fresh' \| 'fork'`, `isolation: 'shared' \| 'git_worktree'`, optional `name` slug, `goal`, `workspace_cwd`, `constraints`, `expected_recipients`, `expected_sites`, `runtime_backend`, `target_agent`, budgets). Returns immediately with `run_id`, `subagent_name`, `workspace_cwd`. |
| `send_message` | `main`, `worker` (both `research` & `worker` templates) | Persistent bidirectional messaging backed by STRICT `agent_messages`. Subagent -> `main` (`progress \| question \| done \| error`, optional `deliverables`) persists the row AND enqueues a `subagent_message` into `thread_inbox`, waking the **real Main Agent with its full toolset**. `main` -> subagent (`instruction`) persists the row and delivers at the subagent's next step boundary (or resumes a waiting subagent). |
| `manage_subagents` | `main` | Lifecycle control (`list \| status \| cancel \| pause \| resume`) over subagents on the thread. |

- **Two Built-In Subagent Templates**:
  - **`'research'`** (`RESEARCH_SUBAGENT_TOOL_NAMES`): strictly read-only tools (`read`, `glob`, `grep`, `read_library`, `read_skill`, `web_fetch`, `web_search`, `inspect_image`, `transcribe_audio`, `mcp_list_tools`, `send_message`) paired with a Linux `bwrap` read-only workspace mount (`--ro-bind`) — double read-only enforcement.
  - **`'worker'`**: full workspace/fs/shell/browser/MCP/media/publish tools (`publish_to_collection`, `publish_board`) plus `send_message`; strictly excludes `spawn_subagent`, `manage_subagents`, presentation tools (`present_media`, `present_question`, `present_setup_card`), and all memory/persona/watch/commitment/plugin writes (`SUBAGENT_FORBIDDEN_TOOL_NAMES`).
- **Context & Isolation Modes**:
  - `context_mode`: `'fresh'` (default — starts cleanly from the explicit `goal`/`constraints` brief) or `'fork'` (seeds a bounded read-only snapshot of recent thread context).
  - `isolation`: `'shared'` (default — shares `<dataDir>/workspace/` with per-subagent default `runs/<slug>-<shortId>/` cwd and SHA-256 optimistic locking) or `'git_worktree'` (allocates an isolated Git worktree branch for concurrent repo edits).
- **Hard Guardrails (Zero Exceptions)**:
  - `MAX_SUBAGENT_DEPTH = 1` (only `main` at depth 0 spawns subagents; subagents at depth 1 cannot spawn).
  - `MAX_ACTIVE_SUBAGENTS = 6` concurrent active subagents enforced atomically inside `BEGIN IMMEDIATE`.
  - Budgets & fuses (`max_rounds`, recursive subtree `SUM(model_usage.cost_usd) <= run.max_cost_usd`, `timeout_ms`, repeat-call and degenerate-stream fuses).
  - **Sole Presentation Exit**: subagents NEVER emit user-visible chat bubbles, cards, or attachments directly; only `main` speaks to the user and calls `present_media` / `present_question` / `present_setup_card`.
  - **Fail-Closed `approval/`**: state-mutating external actions, skill/MCP installs, payments, hard deletes, credential fills, and external messaging/email remain strictly gated by `approval/` + `PermissionEngine` + `SealedVault` (`cred://` handles only).

### 2.4 Pillar D — Single Persistent Shared Workspace & Zero-Heuristic Concurrency Protection

1. **Canonical Directory Layout (`<dataDir>/workspace/`)**:
   - `workspace/skills/` — host-managed, mounted read-only (`bwrap --ro-bind`); written **only** via host-approved `manage_plugin(install_skill)` out-of-band confirmation.
   - `workspace/tools/` — persistent CLI tools and Python `.venv` shared across turns and subagents.
   - `workspace/projects/` — persistent multi-turn user projects and Git repositories.
   - `workspace/files/` — shared general working files across turns.
   - `workspace/runs/<slug>-<shortId>/` — per-subagent default working directory.
   - `workspace/.scratch/tool-outputs/` — automatic 8–12 KiB tool output spill directory (never auto-published).
   - Historical `<dataDir>/tasks/` remains read-only for legacy run inspection and backup/restore compatibility.
2. **Four Zero-Heuristic Structural Concurrency Protections**:
   - **Default Per-Subagent Subdir**: every spawned subagent defaults its `workspace_cwd` to `workspace/runs/<slug>-<shortId>/`, avoiding blind collisions on scratch work.
   - **`research` Double Read-Only**: `'research'` subagents have zero mutating tools AND a kernel-enforced read-only workspace mount (`--ro-bind`).
   - **Real-Time SHA-256 Optimistic Locking (`ERR_FILE_CONFLICT`)**: `fs-tools` (`write`, `edit`, `apply_patch`) tracks each file's SHA-256 at read time and re-hashes the target file immediately before atomic commit; any concurrent modification fails closed with `ERR_FILE_CONFLICT` (`409`, carrying `path`, `expected_sha256`, `actual_sha256`, `actual_bytes`, `hint`) so the agent re-reads and merges cleanly instead of silently clobbering.
   - **Explicit `git_worktree` Isolation**: parallel code-editing subagents pass `isolation: 'git_worktree'` to work on isolated branches/worktrees inside a Git project.
3. **Linux `bwrap 0.9.0` Zero-Docker Isolation (Zero `EROFS` on Writable Workspace)**:
   - Keeps `<dataDir>/vault/`, `<dataDir>/data/ailora.db*` (and `<dataDir>/ailora.db*`), `seal.key`, `<dataDir>/local-runner/`, `<dataDir>/voice/`, and `<dataDir>/memory/` strictly `denyRead + denyWrite`, and `workspace/skills/` strictly `--ro-bind`.
   - Never places `<dataDir>/workspace` or non-secret ancestors of writable workspace paths in `denyWrite`, preventing `EROFS` on writable directories (`projects/`, `files/`, `tools/`, `runs/`, `.scratch/`).
4. **Explicit Delivery Boundary**:
   - Files created anywhere inside `<dataDir>/workspace/` are workspace working state and NEVER auto-publish to Collection or chat.
   - Deliverables cross the user-visible boundary **only** through explicit `publish_to_collection` (or `write(publish_to_collection: true)`), `publish_board` (enforcing static CSP/syntax scan + `verifyInteractiveAppHtml` / `verifyBundle`), and `main`-only `present_media`.

### 2.5 Pillar E — True Async Main-Thread Inbox & Non-Interruptive Streaming UX

1. **Forward-Only Pure-LF Migration `0010_unified_agent_inbox_and_subagents.sql`**:
   - Adds STRICT `thread_inbox` (`id`, `thread_id`, `kind IN ('user_message','subagent_message','routine_event')`, `status IN ('pending','processing','processed','failed')`, `sender_role`, `sender_id`, `source_run_id`, `source_message_id`, `dedupe_key`, `client_message_id`, `payload_json`, `priority`, `attempt_count`, `claimed_by`, `claimed_at`, `created_at`, `processed_at`, `error`) with FIFO pending, status, and partial unique dedupe/client-message indexes.
   - Adds STRICT `agent_messages` (`id`, `thread_id`, `run_id`, `from_role`, `from_agent_id`, `to_role`, `to_agent_id`, `kind IN ('instruction','progress','question','done','error')`, `content`, `deliverables_json`, `metadata_json`, `created_at`, `delivered_at`) with run, undelivered, and thread indexes.
   - Adds nullable metadata columns to `runs`: `template` (`'research' | 'worker'`), `context_mode` (`'fresh' | 'fork'`), `workspace_cwd`, `isolation` (`'shared' | 'git_worktree'`), `subagent_name`, preserving 100% compatibility with all existing production `runs` rows (including historical `'verifier'` and `'coordinator'` rows) and the 19-column `v_active_runs` view.
2. **Non-Blocking `POST /api/threads/:id/messages` (`202 Accepted` / `200` Dedupe)**:
   - Persists the user message and enqueues a `pending` `thread_inbox` entry inside one `BEGIN IMMEDIATE` transaction, immediately returning **`202 Accepted`** (`PostThreadMessageAccepted`, `deduplicated: false`) — or **`200 OK`** (`deduplicated: true`) on idempotent `client_mutation_id` / `client_message_id` replay.
3. **Per-Thread Single-Active `ThreadInboxCoordinator`**:
   - Coordinates at most one active `AgentLoop` consumer per thread.
   - New user messages arriving during an active main turn are **never** dropped and **never** `superseded`-abort the in-flight turn; instead, the active `AgentLoop` drains `thread_inbox` at its next step boundary and integrates the new message cleanly (or starts the next turn immediately once the active turn finishes).
   - An in-flight turn aborts **only** on explicit user Stop button (`POST /api/threads/:id/stop`) or `/stop`.
4. **Protocol Sync Events & Cotton Paper UI**:
   - Adds `EventTypeSchema` events (`inbox.enqueued`, `inbox.updated`, `subagent.message`, `subagent.status`) and `WsServerFrameSchema` frames (`inbox.updated`, `subagent.message`, `subagent.status`).
   - Cotton Paper Composer remains permanently ready to type and send while streaming; a discreet secondary Stop button (`>= 44×44px` touch target) appears alongside Send during active streaming.
   - Subagent status panels show clean template/status/progress information with zero obsolete `verifier`, `env_unavailable`, or `budget_checkpoint` labels.

## 3. Stage 1 Workstream Ownership & Clean Deletion Ledger

Stage 0 locks ADR-0123, core docs, migration `0010`, and `@ailora/protocol` contracts cleanly on `main`. Stage 1 executes in four parallel workstreams:

| Workstream | Scope & Ownership |
| :---: | :--- |
| **WS-A** | Excise `worker/evaluator/**`, `orchestrator/acceptance/**`, `interaction/acceptance-presentation.ts`, `worker/worker-sop-pipelines.ts`, `orchestrator/run-worker/builtin-sops.ts`, `worker/acceptance.ts`, `watch/carrier-floor.ts`, and deprecated `packages/protocol/src/evaluator.ts` (+ 9 verifier-only tools & `'verifier'` profile tags in `tool-registry.ts`, `media.ts`, `index.ts`); extract `worker/media-image.ts`, `worker/safe-fs-io.ts`, `estimateSerializedToolsTokens`, `worker/toolchain.ts`, board hydration + `avatar-pack`, and build `orchestrator/routine-inbox-emitter.ts`; clean legacy verifier/acceptance hooks across routes, watchdog, recovery, and LLM budgets while preserving read-only compatibility for historical `verifier` rows. |
| **WS-B** | Build unified `AgentLoop` (`worker/agent-loop.ts`) and subagent runtime (`orchestrator/agent-loop-runtime.ts`, `orchestrator/subagent-tools.ts`, `db/agent-messages-store.ts`) implementing minimal 3-tool async subagents (`spawn_subagent`, `send_message`, `manage_subagents`), deleting legacy `delegate_worker`/`steer_worker`/`inspect_worker`; enforce 100% user-selected model & `reasoning_effort` (plus `steward` maintenance model), 8–12 KiB auto-spill (`workspace/.scratch/tool-outputs/`), zero-LLM `context-masking`, 60%/75% compaction, concise first-principles delegation contract + non-blocking soft nudge at `>= 4` heavy steps, step-boundary `pollInbox`, `MAX_SUBAGENT_DEPTH = 1`, `MAX_ACTIVE_SUBAGENTS = 6`, persistent `agent_messages` waking real Main Agent via `thread_inbox`, and fail-closed `inbound_email` taint isolation. |
| **WS-C** | Build persistent shared `<dataDir>/workspace/` layout (`config/shared-workspace.ts`: `skills/`, `tools/`, `projects/`, `files/`, `runs/<slug>-<shortId>/`, `.scratch/tool-outputs/`; read-only legacy `tasks/`), Linux `bwrap 0.9.0` secret isolation (`vault/`, `data/ailora.db*`, `ailora.db*`, `seal.key`, `local-runner/`, `voice/`, `memory/` `denyRead+denyWrite`; `workspace/skills/` `--ro-bind`; zero `EROFS` on writable workspace; `'research'` double read-only), `fs-tools` real-time SHA-256 optimistic locking (`ERR_FILE_CONFLICT`) + read-only mode, `isolation: 'git_worktree'`, explicit `publish_to_collection`/`publish_board` delivery boundary, and housekeeping/backup compatibility. |
| **WS-D** | Build `db/thread-inbox-store.ts` & per-thread single-active `ThreadInboxCoordinator`, update `POST /api/threads/:id/messages` to return `202 Accepted` (`200` dedupe) and remove `superseded` turn aborts (abort only on explicit Stop / `/stop`), emit `inbox.updated`/`subagent.status`/`subagent.message` WS events, update Cotton Paper Composer (always-ready send + discreet `>= 44×44px` secondary Stop button during streaming) and subagent status UI (zero obsolete `verifier`/`env_unavailable`/`budget_checkpoint` labels). |

## 4. Verification & Acceptance Invariants

1. **Zero Excised Paths**: `worker/evaluator`, `orchestrator/acceptance`, `acceptance-presentation.ts`, `worker-sop-pipelines.ts`, `builtin-sops.ts`, `worker/acceptance.ts`, and `watch/carrier-floor.ts` are deleted with zero dual-track toggles; historical `verifier`/`coordinator` SQLite rows remain read-only compatible.
2. **19 Boundary Elements Intact**: `node scripts/check-boundaries.mjs` and ESLint boundaries pass with `server-interaction` never importing `server-worker`, `server-capabilities`, or `server-vault`, and `server-worker` never importing `server-vault`.
3. **Subagent & Presentation Invariants**: `MAX_SUBAGENT_DEPTH = 1`, `MAX_ACTIVE_SUBAGENTS = 6`, `'research'` double read-only (tool + bwrap `--ro-bind`), Sole Presentation Exit (zero direct user bubbles/cards from subagents), and fail-closed `approval/` + `inbound_email` taint isolation.
4. **Shared Workspace & Concurrency**: `<dataDir>/workspace/` layout enforced; `fs-tools` detects concurrent writes with `ERR_FILE_CONFLICT` (`409`); `git_worktree` isolates parallel repo edits; `bwrap` keeps `vault/`, `ailora.db*`, `seal.key`, `local-runner/`, `voice/`, `memory/` `denyRead+denyWrite` without `EROFS` on writable workspace paths; scratch files never enter Collection unless explicitly published via `publish_to_collection`/`publish_board`/`present_media`.
5. **Async Inbox & Streaming UX**: `POST /api/threads/:id/messages` returns `202 Accepted` (`200` on dedupe); concurrent messages inject at step boundaries without `superseded`-aborting in-flight turns; only explicit Stop or `/stop` aborts; real desktop (`1360×900`) and mobile (`390×844`) screenshots verify the always-ready Composer, discreet `>= 44×44px` secondary Stop button, and clean subagent status chrome.

## 5. Consequences

- **Positive**: Dramatically lower latency and token overhead by removing multi-layer verification bureaucracy; seamless direct main-thread execution on a persistent shared workspace; genuine parallel background collaboration via 3 clean subagent tools waking the real Main Agent; non-interruptive asynchronous messaging; and simpler, auditable code with strict security boundaries preserved.
- **Compatibility**: Forward-only pure-LF migration `0010` is strictly additive (`thread_inbox`, `agent_messages`, nullable `runs` metadata columns). Historical `runs`, `subagent_handoffs`, `verification_decisions`, `acceptance_decisions`, `<dataDir>/tasks/`, and backup archives remain 100% readable.
