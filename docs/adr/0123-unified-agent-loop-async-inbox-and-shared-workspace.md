# ADR-0123: Unified AgentLoop Engine, Minimal Async Subagents, Shared Persistent Workspace & True Async Main-Thread Inbox

- **Status**: Accepted (2026-12-31; Stage 0.1 Contracts Revised 2026-12-31)
- **Domains**: Architecture / Protocol / DB / Capabilities / Worker / Orchestrator / Interaction / Steward / Watch / Chrome Extension / Runner / Web UI / Docs / Testing
- **Supersedes / Amends**:
  - Supersedes the Clean-Room Verifier (`worker/evaluator/**`), Acceptance Pipeline (`orchestrator/acceptance/**`), amnesic/sidecar `acceptance-presentation.ts`, SOP pipeline shells (`worker-sop-pipelines.ts`, `builtin-sops.ts`), `worker/acceptance.ts`, and `watch/carrier-floor.ts` 8-gate verification routing from ADR-0041, ADR-0042, ADR-0056, ADR-0069 (Phase 3 evaluator/carrier-floor), ADR-0113 (3-layer verification funnel), and ADR-0116 (acceptance routing)
  - Amends ADR-0021 / ADR-0034 / ADR-0040 / ADR-0047 / ADR-0122 (unifies Main and Subagent execution onto one `AgentLoop` engine driven by declarative `TOOL_GROUPS`; consolidates fragmented tools into `web_fetch`, `shell_job`, `workspace_snapshot`, and `manage_subagents(list|inspect|pause|resume|stop)`; replaces `delegate_worker`/`steer_worker`/`inspect_worker` bureaucracy with the minimal 3-tool async subagent model `spawn_subagent`/`send_message`/`manage_subagents` with 4 built-in specialist templates `research`/`worker`/`browser`/`email` + custom `workspace/agents/<slug>.md` templates; keeps `main` strictly lean within `MAIN_FIXED_PREFIX_TOKEN_BUDGET = 6_000`; adds explicit `publish_to_collection` and `publish_board` delivery boundary tools)
  - Amends ADR-0089 / ADR-0096 / ADR-0115 / ADR-0122 (replaces per-run isolated `tasks/<run-id>/` as the default working area with a single persistent `<dataDir>/workspace/` protected by 4 structural zero-heuristic concurrency layers + Linux `bwrap 0.9.0` secret isolation, retaining ONE canonical host plugin/skill store without duplicate `workspace/skills/`; establishes 4-lane decoupling across async inbox, interactive subagents, zero-deferral reminders + reserved Cron pool, and bounded-defer Steward heartbeat; replaces `superseded`-abort concurrent submits with durable SQLite `thread_inbox` + `agent_messages`, `202 Accepted` async enqueue, and step-boundary inbox injection)

## 1. Context & First-Principles Motivation

Ailora evolved over earlier phases into a two-engine, multi-gate architecture: a conversational `main` turn loop in `server-interaction` that could not directly touch files, run shell commands, or inspect workspace state; a separate `worker` ReAct engine in `server-worker` dispatched via heavy structured `delegate_worker` briefs; an 8-check Layer-0 carrier floor in `server-watch`; an 11-tool Clean-Room Verifier subagent (`worker/evaluator/**`) orchestrated by an 11-module acceptance pipeline (`orchestrator/acceptance/**`); a separate presentation takeover step (`interaction/acceptance-presentation.ts`); and hardcoded SOP shells (`worker-sop-pipelines.ts`, `builtin-sops.ts`).

Real-world production usage exposed six compounding structural costs of that design:

1. **Bureaucratic Verification Overhead & Context Amnesia**: Routing simple tasks through `delegate_worker` → per-run ephemeral `tasks/<run-id>/` → carrier floor → clean-room verifier → acceptance decision → presentation takeover multiplied latency, token spend, and failure modes (`env_unavailable`, `budget_checkpoint`, double-summarization) while forcing `main` to guess task metadata up front instead of reasoning directly over real workspace artifacts.
2. **Split Execution Engines & Model Drift**: Maintaining separate loop implementations for `main` and `worker` duplicated streaming, context compaction, tool-result spilling, and safety logic, while tier-switching sidecars risked silently diverging from the user's chosen model and `reasoning_effort`.
3. **Flat Tool-Surface Bloat**: Dumping every specialist tool (`browser`, `send_email`, `git`, `github`, `shell_job_*`, `workspace_*`, `run_tests`, `run_build`, etc.) onto `main` inflated the fixed prompt prefix well past 6,000 tokens and blurred least-privilege boundaries for external email/browser actions.
4. **Ephemeral Per-Run Workspace Fragmentation**: Isolating every single task inside a throwaway `tasks/<run-id>/` forced repeated environment setup, lost installed CLI/Python tooling between turns, and made iterative multi-turn collaboration on real projects awkward.
5. **Heavy Delegation API & Unidirectional Handoffs**: `delegate_worker` required pre-declaring verification briefs, artifact kinds, and route flags, and workers could only report back at terminal completion (`finish`) rather than conversing asynchronously with the real Main Agent.
6. **Interruptive Chat & Cross-Lane Contention**: Blocking `POST /api/threads/:id/messages` until turn completion—superseding in-flight turns on follow-up thoughts—while sharing one flat pool across interactive subagents, reminders, cron jobs, and Steward heartbeat caused wasted turns, reminder delays, and `paused`-run reflection starvation.

This ADR establishes a five-pillar first-principles simplification refined with three architectural contract revisions: one unified `AgentLoop` engine driven by declarative `TOOL_GROUPS`, complete excision of the Clean-Room Verifier and Acceptance Pipeline, a lean `main` surface + 4 specialist subagent templates (+ custom workspace templates), 4-lane execution decoupling, a single persistent shared workspace (with zero duplicate `workspace/skills/`), and a true async SQLite-backed main thread inbox.

## 2. Decision — The Five Pillars & Stage 0.1 Contract Revisions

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
  - `worker/lib/image.ts` (binary image format/dimension/pixel inspection helpers extracted from `worker/evaluator/image.ts`)
  - `worker/lib/fs-guard.ts` (Linux `/proc/self/fd` `O_NOFOLLOW` dirfd containment helpers extracted from `worker/evaluator/session/fs-guard.ts`)
  - `worker/lib/tool-tokens.ts` (`estimateSerializedToolsTokens` extracted from `worker/evaluator/agent.ts`)
  - `worker/lib/toolchain.ts` (`detectWorkspaceToolchain` extracted from `worker/acceptance.ts`)
  - Existing Interactive App / Board secondary-edit hydration (`worker/skills/interactive-app.ts`: `extractCleanBoardHtml`, `verifyInteractiveAppHtml`, `verifyInteractiveAppBundle`, `generateBoardHtmlDetailed`, plus board-edit workspace hydration helper) and `worker/skills/avatar-pack.ts`
  - **Routine Inbox Emitter** (`orchestrator/routine-inbox-emitter.ts`): replaces `builtin-sops.ts` for reminders and scheduled routines by emitting `routine_event` rows into `thread_inbox` (with `REMINDER_INBOX_PRIORITY = 100` for zero-deferral explicit user reminders), supporting `[NO_REPLY]` silent completion and `AttentionGate` coalescence (explicit user reminders remain exempt from silence gates, audited and deduplicated)
  - Preserved intact: `worker/checkpoint-evidence.ts` and web `CheckpointCard`, `orchestrator/run-worker/goal-commit.ts`, `capabilities/browser/verify-clean-room.ts::verifyBundle` (invoked by `publish_board` for `app_bundle` publication smoke verification), and `worker/deliverable-filter.ts`
- **Historical Data & Backup Compatibility**:
  - Existing SQLite `runs` rows with `agent_role = 'verifier'` or `'coordinator'`, historical `subagent_handoffs`, `verification_decisions`, and `acceptance_decisions` rows, and existing backup/restore bundles remain 100% read-only compatible; no table is dropped and `0001_baseline.sql` is never mutated.

### 2.2 Pillar B — Unified Single `AgentLoop` Engine, Declarative `TOOL_GROUPS` & Deterministic Context Guardrails (Revision 1)

1. **Single Engine Within the Locked 19-Element Boundary Matrix**:
   - `server-worker` (`apps/server/src/worker/agent-loop.ts`) hosts the single unified `AgentLoop` execution engine alongside the shared workspace/shell/browser/MCP/media/publish tool factories (`worker/tools/*`).
   - `server-orchestrator` (`apps/server/src/orchestrator/`) hosts `ThreadInboxCoordinator`, `SubagentManager`, and the facade exposing `AgentLoop` + main workspace tool wiring to `server-interaction`.
   - `server-interaction` (`apps/server/src/interaction/`) imports ONLY `server-orchestrator` (plus `server-steward`, `server-approval`, `server-llm`, `server-db`, `server-config`, shared packages) — it **NEVER** imports `server-worker`, `server-capabilities`, or `server-vault`. `server-worker` **NEVER** imports `server-vault`. `scripts/boundary-matrix.mjs` remains unchanged at **19 boundary elements**.
2. **Consolidated Tool Surface & Declarative `TOOL_GROUPS` (Revision 1)**:
   - Overlapping/fragmented tools are consolidated into clean action-dispatched primitives in `packages/protocol/src/tool-registry.ts`:
     - `read_webpage` merged into `web_fetch` (`read_webpage` marked `deprecated: true` until WS-B/A removes legacy callers).
     - Five `shell_job_{start,poll,write,kill,list}` tools merged into unified `shell_job(action: 'start' | 'poll' | 'write' | 'kill' | 'list')` (legacy 5 marked `deprecated: true` until WS-B/C removes callers).
     - Three `workspace_{checkpoint,restore,diff}` tools merged into unified `workspace_snapshot(action: 'save' | 'restore' | 'diff')` (legacy 3 marked `deprecated: true` until WS-C removes callers).
     - `manage_subagents` standardized to `action: 'list' | 'inspect' | 'pause' | 'resume' | 'stop'` (`inspect` returns concise `SubagentInspectSummarySchema` with steps, elapsed ms, written files, and last error; supports `reason` and `include_recent`).
   - Composable `TOOL_GROUPS` (`core_hands`, `light_perception`, `main_recall`, `main_presentation`, `main_desk`, `main_memory`, `main_subagents`, `delivery_exits`, `deferred_mcp`, `worker_engineering`, `media_audio`, `browser_control`, `email_send`, `subagent_coordination`) compose exact role/template toolsets declaratively without flat dumping:
     - **Lean `main` Base Toolset** (`MAIN_BASE_TOOL_NAMES` + `toolsForMainAgent()`, `MAIN_FIXED_PREFIX_TOKEN_BUDGET = 6_000`, `sysTok + toolsTok <= 6,000`):
       - Core file/command hands (6): `read`, `write`, `edit`, `glob`, `grep`, `shell`
       - Light perception/query (5): `web_search`, `web_fetch`, `read_library`, `read_skill`, `inspect_image`
       - Recall/presentation/desk (10): `recall_messages`, `recall_episodes`, `recall_run_logs`, `present_media`, `present_question`, `present_setup_card`, `manage_plugin`, `manage_watch`, `manage_commitment`, `manage_collection_trash` (+ 4 compact inline memory tools `update_preference`, `update_companion_name`, `tidy_memory`, `propose_personality_edit`)
       - Async subagent orchestration (3): `spawn_subagent`, `send_message`, `manage_subagents`
       - Explicit delivery exits (2): `publish_to_collection`, `publish_board`
       - Conditional deferred MCP (2, `MAIN_DEFERRED_MCP_TOOL_NAMES`): `mcp_list_tools`, `mcp_call` mounted on `main` **ONLY** when `>= 1` enabled MCP server exists (and never on `inbound_email` tainted turns).
     - **Explicitly Excluded from `main`** (`MAIN_EXCLUDED_SPECIALIST_TOOL_NAMES`): `browser`, `send_email`, `github`, `git`, `apply_patch`, `shell_job`, `run_tests`, `run_build`, `workspace_snapshot`, `transcribe_audio`, `save_skill`, `commit_goal_changes`, `update_plan`, `request_human_checkpoint`.
     - `MAIN_CORE_WORKSPACE_TOOL_NAMES` + `MAIN_DEFERRED_MCP_TOOL_NAMES` permanently replace the bloated 35-tool `UNIFIED_MAIN_WORKSPACE_TOOL_NAMES` array.
3. **100% User-Authoritative Model & `reasoning_effort`**:
   - Both `main` and subagent `AgentLoop` runs strictly honor the user's selected model and explicit `reasoning_effort` (zero silent downgrade, zero hidden `fast_cheap` tier substitution, zero reasoning-level stripping on retries per ADR-0075).
   - Background maintenance (`server-steward`) strictly respects the user's configured maintenance model and reasoning level.
4. **Three Deterministic Context Guardrails (Zero Keyword/Regex Classification)**:
   - **8–12 KiB Tool Output Auto-Spill**: Any tool output exceeding `TOOL_OUTPUT_SPILL_DEFAULT_BYTES` (`12_288` B, configurable within `8_192..12_288` B) spills atomically to `<dataDir>/workspace/.scratch/tool-outputs/<tool>-<sha8>.txt` and returns a bounded head/tail preview with the exact readable path.
   - **Zero-LLM Observation Masking**: Deterministic quantized-block masking (`steward/context-masking.ts`, injected into `AgentLoop`) compacts older large observations and attachments outside the recent window without mutating SQLite/files or breaking prompt-cache prefixes.
   - **60% / 75% Context Compaction (Paired Tool-Call Safe)**: Post-turn async soft compaction triggers at `60%` of the active model's real context window while prompt caches are warm; pre-turn/in-loop synchronous compaction triggers at `75%` (40% low-water target, 90% hard cap), strictly preserving paired tool-call / tool-result boundaries so providers never reject orphaned tool results.
5. **First-Principles Delegation Contract & Non-Blocking Soft Step Nudge**:
   - The system contract teaches `main` directly from first principles when to execute inline vs. parallelize/offload via `spawn_subagent` — zero keyword/regex intent routers or closed task-type classifiers.
   - When a main turn reaches `>= 4` (`SOFT_DELEGATION_NUDGE_HEAVY_STEPS = 4`) heavy workspace/shell steps, `AgentLoop` injects a concise, non-blocking soft nudge reminding `main` it may spawn background subagents if work is long-running, parallelizable, or requires specialist capabilities (`browser`, `email`, `worker`, `research`); `main` retains full judgment.
6. **Step-Boundary Inbox Polling**:
   - At every inter-step boundary inside `AgentLoop`, an injected `pollInbox()` hook atomically drains newly arrived `thread_inbox` rows (for `main`, priority-ordered `priority DESC, created_at ASC`) or undelivered `agent_messages` (for subagents) and appends them to the live loop trajectory without aborting in-flight progress.
7. **Fail-Closed `origin_channel === 'inbound_email'` Taint Isolation**:
   - Preserved structurally across the unified `AgentLoop` and Steward claim extraction: untrusted delimiter wrapping on every input/replay/recall surface; strips inline memory tools, `manage_watch`, `present_setup_card`, `manage_plugin`, `save_skill`, `git`, and `mcp_list_tools`/`mcp_call`; forces `builtin` execution with `permissionMode = 'ask'` and `network_profile = 'none'`; blocks `acp`/`a2a` dispatch, MCP `readOnlyHint` bypass, Steps 2/3/4 auto-allows, `browser_site_states` injection, and tainted claim persistence in Steward.

### 2.3 Pillar C — Minimal 3-Tool Async Subagent Model & 4 Built-In Specialist Templates (Revision 1)

Replaces `delegate_worker`, `steer_worker`, and `inspect_worker` (marked `@deprecated` in Stage 0 for clean Stage 1 compilation, removed in WS-B) with three orthogonal, persistent tools:

| Tool | Profiles | Contract |
| :--- | :--- | :--- |
| `spawn_subagent` | `main` | Launches an async subagent Run (`template`: built-in `'research' \| 'worker' \| 'browser' \| 'email'` OR custom `workspace/agents/<slug>.md` slug; `context_mode: 'fresh' \| 'fork'`; `isolation: 'shared' \| 'git_worktree'`; optional `name`, `goal`, `workspace_cwd`, `constraints`, `expected_recipients` (max 20, least-privilege binding for `email`), `expected_sites`, `runtime_backend: 'builtin' \| 'acp' \| 'a2a'`, `target_agent`, budgets, `goal_id`). Returns immediately with `run_id`, `subagent_name`, `workspace_cwd`. |
| `send_message` | `main`, `worker` (all subagent templates) | Persistent bidirectional messaging backed by STRICT `agent_messages`. Subagent → `main` (`progress \| question \| done \| error`, optional `deliverables`) persists the row AND enqueues a `subagent_message` into `thread_inbox`, waking the **real Main Agent with its full toolset**. `main` → subagent (`instruction`) persists the row and delivers at the subagent's next step boundary (or resumes a waiting subagent). |
| `manage_subagents` | `main` | Lifecycle control (`list \| inspect \| pause \| resume \| stop`, optional `reason`, `instruction`, `include_recent`) over subagents on the thread; `inspect` returns `SubagentInspectSummarySchema` (steps completed, elapsed ms, written files, last error). |

- **Four Built-In Subagent Specialist Templates (`SUBAGENT_TEMPLATE_TOOLS`)**:
  - **`'research'`** (`RESEARCH_SUBAGENT_TOOL_NAMES`): `read`, `glob`, `grep`, `read_library`, `read_skill`, `web_search`, `web_fetch`, `inspect_image`, `transcribe_audio`, `mcp_list_tools`, `mcp_call` (runtime strictly enforces ONLY MCP tools with `readOnlyHint === true && destructiveHint !== true`), `send_message`, paired with a Linux `bwrap` read-only workspace mount (`--ro-bind`) — double read-only enforcement.
  - **`'worker'`** (`WORKER_SUBAGENT_TOOL_NAMES`): `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `git`, `github`, `workspace_snapshot`, `commit_goal_changes`, `shell`, `shell_job`, `run_tests`, `run_build`, `inspect_image`, `transcribe_audio`, `web_search`, `web_fetch`, `read_library`, `read_skill`, `save_skill`, `mcp_list_tools`, `mcp_call`, `publish_to_collection`, `publish_board`, `update_plan`, `request_human_checkpoint`, `send_message`.
  - **`'browser'`** (`BROWSER_SUBAGENT_TOOL_NAMES`): `browser`, `inspect_image`, `read`, `write`, `web_fetch`, `publish_to_collection`, `update_plan`, `request_human_checkpoint`, `send_message`.
  - **`'email'`** (`EMAIL_SUBAGENT_TOOL_NAMES`): `send_email`, `read`, `read_library`, `request_human_checkpoint`, `send_message` (**STRICTLY NO `shell`, NO `write`, NO `edit`, NO `apply_patch`, NO `browser`, NO `mcp_call`, NO `mcp_list_tools`**; paired with `expected_recipients` least-privilege binding).
- **Custom Workspace Templates (`<dataDir>/workspace/agents/<slug>.md`)**:
  - Validated via `CustomSubagentTemplateSlugSchema` (`/^[a-z0-9][a-z0-9_-]{0,47}$/`, rejecting reserved names `main`, `verifier`, `coordinator`).
  - Resolved via `resolveCustomSubagentTools(baseTemplate, requestedToolsOrGroups?)` which expands `TOOL_GROUPS` or canonical non-deprecated tool names, **ALWAYS** subtracts `SUBAGENT_FORBIDDEN_TOOL_NAMES` (`spawn_subagent`, `manage_subagents`, `present_*`, `manage_plugin`, `manage_watch`, `manage_commitment`, `manage_collection_trash`, all inline memory/persona write tools, `recall_*`, and deprecated legacy tools), and guarantees `send_message`.
- **Context & Isolation Modes**:
  - `context_mode`: `'fresh'` (default — starts cleanly from the explicit `goal`/`constraints` brief) or `'fork'` (seeds a bounded read-only snapshot of recent thread context).
  - `isolation`: `'shared'` (default — shares `<dataDir>/workspace/` with per-subagent default `runs/<slug>-<shortId>/` cwd and SHA-256 optimistic locking) or `'git_worktree'` (allocates an isolated Git worktree branch for concurrent repo edits).
- **Hard Guardrails (Zero Exceptions)**:
  - `MAX_SUBAGENT_DEPTH = 1` (only `main` at depth 0 spawns subagents; subagents at depth 1 cannot spawn).
  - `MAX_ACTIVE_SUBAGENTS = 6` (Lane 2 interactive) and `MAX_ACTIVE_CRON_SUBAGENTS = 2` (Lane 3 reserved Cron) enforced atomically inside `BEGIN IMMEDIATE`.
  - Budgets & fuses (`max_rounds`, recursive subtree `SUM(model_usage.cost_usd) <= run.max_cost_usd`, `timeout_ms`, repeat-call and degenerate-stream fuses).
  - **Sole Presentation Exit**: subagents NEVER emit user-visible chat bubbles, cards, or attachments directly; only `main` speaks to the user and calls `present_media` / `present_question` / `present_setup_card`.
  - **Fail-Closed `approval/`**: state-mutating external actions, skill/MCP installs, payments, hard deletes, credential fills, and external messaging/email remain strictly gated by `approval/` + `PermissionEngine` + `SealedVault` (`cred://` handles only).

### 2.4 Pillar D — Single Persistent Shared Workspace, Zero-Heuristic Concurrency & Single Skill Store (Revision 3)

1. **Canonical Directory Layout (`<dataDir>/workspace/`, `SHARED_WORKSPACE_SUBDIRS`)**:
   - `SHARED_WORKSPACE_SUBDIRS = ['tools', 'projects', 'files', 'goals', 'agents', 'runs', '.scratch'] as const` — **ZERO duplicate `workspace/skills/` directory!** The single canonical host plugin/skill store remains authoritative and is mounted read-only into sandboxes (`bwrap --ro-bind` / Docker `/skills:ro` / `$AILORA_SKILLS_DIR`).
   - `workspace/tools/` — persistent CLI tools and Python `.venv` shared across turns and subagents.
   - `workspace/projects/` — persistent multi-turn user projects and Git repositories.
   - `workspace/files/` — shared general working files across turns.
   - `workspace/goals/<goal-id>/` — projected Goal workspaces synced atomically via `commit_goal_changes` CAS (`data/goals/<goal-id>/blobs/<sha256>`) and indexed by `/api/search` (`workspace_documents` + FTS5 + bounded device search).
   - `workspace/agents/<slug>.md` — user/workspace-defined custom subagent templates.
   - `workspace/runs/<slug>-<shortId>/` — per-subagent default working directory.
   - `workspace/.scratch/tool-outputs/` — automatic 8–12 KiB tool output spill directory (never auto-published).
   - Historical `<dataDir>/tasks/` remains read-only for legacy run inspection and backup/restore compatibility.
2. **Four Zero-Heuristic Structural Concurrency Protections**:
   - **Default Per-Subagent Subdir**: every spawned subagent defaults its `workspace_cwd` to `workspace/runs/<slug>-<shortId>/`, avoiding blind collisions on scratch work.
   - **`research` Double Read-Only**: `'research'` subagents have zero mutating tools (plus `mcp_call` restricted to `readOnlyHint === true && destructiveHint !== true`) AND a kernel-enforced read-only workspace mount (`--ro-bind`).
   - **Real-Time SHA-256 Optimistic Locking (`ERR_FILE_CONFLICT`)**: `fs-tools` (`write`, `edit`, `apply_patch`) tracks each file's SHA-256 at read time and re-hashes the target file immediately before atomic commit; any concurrent modification fails closed with `ERR_FILE_CONFLICT` (`409`, carrying `path`, `expected_sha256`, `actual_sha256`, `actual_bytes`, `hint`) so the agent re-reads and merges cleanly instead of silently clobbering.
   - **Explicit `git_worktree` Isolation**: parallel code-editing subagents pass `isolation: 'git_worktree'` to work on isolated branches/worktrees inside a Git project.
3. **Linux `bwrap 0.9.0` Zero-Docker Isolation (Zero `EROFS` on Writable Workspace)**:
   - Keeps `<dataDir>/vault/`, `<dataDir>/data/ailora.db*` (and `<dataDir>/ailora.db*`), `seal.key`, `<dataDir>/local-runner/`, `<dataDir>/voice/`, and `<dataDir>/memory/` strictly `denyRead + denyWrite`, and the single canonical host plugin/skill store strictly `--ro-bind` (`/skills:ro` / `$AILORA_SKILLS_DIR`).
   - Never places `<dataDir>/workspace` or non-secret ancestors of writable workspace paths in `denyWrite`, preventing `EROFS` on writable directories (`tools/`, `projects/`, `files/`, `goals/`, `agents/`, `runs/`, `.scratch/`).
4. **Explicit Delivery Boundary**:
   - Files created anywhere inside `<dataDir>/workspace/` are workspace working state and NEVER auto-publish to Collection or chat.
   - Deliverables cross the user-visible boundary **only** through explicit `publish_to_collection` (or `write(publish_to_collection: true)`), `publish_board` (enforcing static CSP/syntax scan + `verifyInteractiveAppHtml` / `verifyBundle`), and `main`-only `present_media`.

### 2.5 Pillar E — 4-Lane Decoupling, True Async Main-Thread Inbox & Non-Interruptive Streaming UX (Revision 2)

1. **Four Isolated Execution Lanes**:
   - **Lane 1 — Main Async Thread Inbox**: `POST /api/threads/:id/messages` atomically persists the user message and enqueues a `pending` `thread_inbox` row inside `BEGIN IMMEDIATE`, returning **`202 Accepted`** (`PostThreadMessageAccepted`, `deduplicated: false`) or **`200 OK`** (`deduplicated: true`) on idempotent `client_mutation_id`/`client_message_id` replay. Per-thread single-active `ThreadInboxCoordinator` injects follow-up messages at `AgentLoop` step boundaries with ZERO `superseded` aborts (abort occurs ONLY on explicit Stop button `POST /api/threads/:id/stop` or `/stop`).
   - **Lane 2 — Interactive Subagents (`runs.lane = 'interactive'`)**: Hard concurrency cap `MAX_ACTIVE_SUBAGENTS = 6`, `MAX_SUBAGENT_DEPTH = 1`, queried atomically via `idx_runs_lane_active`.
   - **Lane 3 — Zero-Deferral Reminders & Reserved Cron Pool (`runs.lane = 'cron'`)**:
     - Explicit user reminders enqueue into `thread_inbox` with `REMINDER_INBOX_PRIORITY = 100`. Because `idx_thread_inbox_pending` orders `(thread_id, status, priority DESC, created_at ASC)`, reminders jump immediately to the head of the queue with ZERO deferral and remain exempt from silence gates (audited and deduplicated).
     - Scheduled Cron agent runs execute in their own dedicated lane `runs.lane = 'cron'` with `MAX_ACTIVE_CRON_SUBAGENTS = 2` — NEVER competing with or starving interactive Lane 2's 6 slots!
   - **Lane 4 — Steward Heartbeat & Bounded Deferral**:
     - Scheduled heartbeat windows cap active-turn deferral at `HEARTBEAT_WINDOW_MAX_DEFER_MS = 5 * 60_000` (5 minutes); quiet reflection caps deferral at `HEARTBEAT_REFLECTION_MAX_DEFER_MS = 30 * 60_000` (30 minutes).
     - Fixes `apps/server/src/steward/heartbeat.ts:442` starvation where long-lived `status = 'paused'` runs permanently blocked reflection/heartbeat — only actively executing (`queued`/`running`) runs count toward bounded deferral; `paused` runs never starve Lane 4.
2. **Forward-Only Pure-LF Migration `0010_unified_agent_inbox_and_subagents.sql`**:
   - Adds STRICT `thread_inbox` with `idx_thread_inbox_pending ON thread_inbox(thread_id, status, priority DESC, created_at ASC)`, status index, source-run index, and partial unique dedupe/client-message indexes.
   - Adds STRICT `agent_messages` (`instruction | progress | question | done | error`) with run, undelivered, and thread indexes.
   - Adds metadata columns to `runs`: `template` (`CHECK (template IS NULL OR (length(template) >= 1 AND length(template) <= 48))`, supporting all 4 built-in templates plus custom `<slug>.md` templates without future schema migrations), `lane` (`TEXT NOT NULL DEFAULT 'interactive' CHECK (lane IN ('interactive', 'cron'))`), `context_mode` (`'fresh' | 'fork'`), `workspace_cwd`, `isolation` (`'shared' | 'git_worktree'`), `subagent_name`, plus indexes `idx_runs_thread_active_subagents` and `idx_runs_lane_active` — preserving 100% compatibility with all existing production `runs` rows (including historical `'verifier'` and `'coordinator'` rows) and the 19-column `v_active_runs` view.
3. **Protocol Sync Events & Cotton Paper UI**:
   - Adds `EventTypeSchema` events (`inbox.enqueued`, `inbox.updated`, `subagent.message`, `subagent.status`) and `WsServerFrameSchema` frames (`inbox.updated`, `subagent.message`, `subagent.status` carrying optional `lane` and `error_summary`).
   - Cotton Paper Composer remains permanently ready to type and send while streaming; a discreet secondary Stop button (`>= 44×44px` touch target) appears alongside Send during active streaming.
   - Subagent status panels show clean template/lane/status/progress/error information with zero obsolete `verifier`, `env_unavailable`, or `budget_checkpoint` labels.

### 2.6 Six Cross-Subsystem Boundaries (Revision 3)

1. **Goals Projection, CAS & Search**:
   - Goal workspaces project into `<dataDir>/workspace/goals/<goal-id>/` so `main` and `'worker'` subagents read them naturally inside the shared workspace, while durable Goal mutations still cross atomic `commit_goal_changes` CAS (`data/goals/<goal-id>/blobs/<sha256>`, 64 MiB/file, 128 MiB/commit) and `/api/search` (`workspace_documents` + FTS5 + bounded device search) remains intact.
2. **Full Subagent Lifecycle (`SubagentLifecycleStateSchema`)**:
   - Enforces the full lifecycle (`queued | running | paused | awaiting_approval | awaiting_user | interrupted | completed | failed | cancelled`): `manage_subagents(list|inspect|pause|resume|stop)`, structured diagnosable errors surfaced via `send_message(kind='error')` + `subagent.status.error_summary`, cascading stop of active child subagents when the user explicitly stops/cancels, and startup recovery (`runStartupRecovery`) marking unfinished subagents `interrupted` + reconciling stuck `processing` `thread_inbox` rows inside `BEGIN IMMEDIATE` without fabricating replies or auto-resuming LLM calls.
3. **Single Canonical Host Plugin/Skill Store & Shared `McpStdioPool`**:
   - Removes duplicate `workspace/skills/` from `SHARED_WORKSPACE_SUBDIRS`. The single host plugin/skill store (`plugins` + `plugin_components`) is mounted read-only (`--ro-bind` / `/skills:ro` / `$AILORA_SKILLS_DIR`) for both `main` and subagents.
   - One shared `McpStdioPool` serves `main` (when `>= 1` enabled MCP server exists) and subagents without duplicating child stdio servers; `'research'` subagents strictly filter `mcp_call` to `readOnlyHint === true && destructiveHint !== true`.
4. **Steward Housekeeping, Disk Metrics, Paired Tool-Call Compaction & Claims Taint Filter**:
   - Steward housekeeping monitors disk waterlines/metrics across `<dataDir>/workspace/` and sweeps expired `.scratch/tool-outputs/` spill files.
   - Context compaction keeps assistant tool-call / tool-result message pairs intact so compacted histories never fail provider validation.
   - Steward post-turn claim extraction filters out `origin_channel === 'inbound_email'` tainted turns/messages so untrusted email data never enters durable memory/claims.
5. **Chrome Extension Async 202 Fix (`bridge_chat_ack` vs `chat.delta(done)`) & Gate A34**:
   - Under async `thread_inbox`, `/browser-bridge` `chat_send` immediately enqueues into `thread_inbox` and returns `chat_ack` (`bridge_chat_ack` acknowledging enqueue only); the MV3 Side Panel MUST stay in streaming state until `chat.delta(done: true)` / `chat.error` / `system.notice` arrives rather than treating `bridge_chat_ack` as turn completion. Gated by **`pnpm e2e:extension`** (Gate **A34**).
6. **Encrypted Backup Exclusions, Day-0 Reset & External ACP/A2A Runners (Gate A35)**:
   - Encrypted backups exclude ephemeral/regenerable workspace trees (`.venv/`, `node_modules/`, `workspace/runs/`, `workspace/.scratch/`) while preserving durable user state (`workspace/projects/`, `workspace/files/`, `workspace/goals/`, `workspace/agents/`, canonical plugin/skill store, SQLite, Vault, Goal CAS, `app_kv`).
   - Day-0 reset cleanly purges `<dataDir>/workspace/`, `thread_inbox`, `agent_messages`, threads, CAS, and `app_kv`.
   - External runners (`ailora-runner` ACP 19th boundary element and A2A via `OutboundHttpGuard`) unify under `spawn_subagent(runtime_backend: 'builtin' | 'acp' | 'a2a', target_agent?)` (blocked fail-closed on `inbound_email`). Gated by **`pnpm e2e:runner`** (Gate **A35**).

## 3. Stage 1 Workstream Ownership & Clean Deletion Ledger

Stage 0 + Stage 0.1 lock ADR-0123, core docs, migration `0010`, and `@ailora/protocol` contracts cleanly on `main`. Stage 1 executes in four parallel workstreams:

| Workstream | Scope & Ownership |
| :---: | :--- |
| **WS-A** | Excise `worker/evaluator/**`, `orchestrator/acceptance/**`, `interaction/acceptance-presentation.ts`, `worker/worker-sop-pipelines.ts`, `orchestrator/run-worker/builtin-sops.ts`, `worker/acceptance.ts`, `watch/carrier-floor.ts`, and deprecated `packages/protocol/src/evaluator.ts` (+ 9 verifier-only tools & `'verifier'` profile tags in `tool-registry.ts`, `media.ts`, `index.ts`); extract `worker/lib/{image,fs-guard,tool-tokens,toolchain}.ts`, board hydration + `avatar-pack`, and build `orchestrator/routine-inbox-emitter.ts` (`REMINDER_INBOX_PRIORITY = 100`, `[NO_REPLY]` + `AttentionGate`); clean legacy verifier/acceptance hooks while preserving read-only compatibility for historical `verifier` rows. |
| **WS-B** | Build unified `AgentLoop` (`worker/agent-loop.ts`) composed declaratively from `TOOL_GROUPS` (`toolsForMainAgent` `<= 6,000` fixed prefix tokens + conditional deferred MCP; 4 built-in templates `research`/`worker`/`browser`/`email` + custom `workspace/agents/<slug>.md` loader) and subagent runtime (`orchestrator/agent-loop-runtime.ts`, `orchestrator/subagent-tools.ts`, `db/agent-messages-store.ts`) implementing `spawn_subagent` (incl. `runtime_backend` ACP/A2A + `email` `expected_recipients`), `send_message`, and `manage_subagents(list|inspect|pause|resume|stop)`; delete legacy `delegate_worker`/`steer_worker`/`inspect_worker`/`read_webpage`; enforce 4-lane caps (`interactive` 6, `cron` 2), 100% user-selected model & `reasoning_effort`, 8–12 KiB spill, zero-LLM masking, paired-tool-call 60%/75% compaction, Steward `paused` starvation fix (`5m`/`30m` defer) & claims taint filter, shared `McpStdioPool` + `research` `readOnlyHint` filter, and full `inbound_email` taint isolation. |
| **WS-C** | Build persistent shared `<dataDir>/workspace/` layout (`config/shared-workspace.ts`: `tools/`, `projects/`, `files/`, `goals/`, `agents/`, `runs/<slug>-<shortId>/`, `.scratch/tool-outputs/`; ZERO duplicate `workspace/skills/`; read-only legacy `tasks/`), Linux `bwrap 0.9.0` secret isolation + single canonical host skill store `--ro-bind` (zero `EROFS` on writable workspace; `'research'` double read-only), `fs-tools` real-time SHA-256 optimistic locking (`ERR_FILE_CONFLICT`) + read-only mode, unified `shell_job` & `workspace_snapshot` tools (removing deprecated 5 `shell_job_*` & 3 `workspace_*`), `isolation: 'git_worktree'`, Goals projection into `workspace/goals/<goal-id>/` + CAS + `/api/search`, explicit `publish_to_collection`/`publish_board` delivery boundary, Steward housekeeping disk metrics, Day-0 reset, and encrypted backup exclusions (`.venv`, `node_modules`, `runs/`, `.scratch/`). |
| **WS-D** | Build `db/thread-inbox-store.ts` (priority DESC ordering for `REMINDER_INBOX_PRIORITY = 100`) & per-thread single-active `ThreadInboxCoordinator`, update `POST /api/threads/:id/messages` to return `202 Accepted` (`200` dedupe) and remove `superseded` turn aborts (abort only on explicit Stop / `/stop` with cascading subagent stop), fix Chrome extension MV3 Side Panel `bridge_chat_ack` vs `chat.delta(done)` async 202 protocol (`pnpm e2e:extension`), emit `inbox.updated`/`subagent.status`/`subagent.message` WS frames, update Cotton Paper Composer (always-ready send + discreet `>= 44×44px` secondary Stop button during streaming) and subagent status UI (zero obsolete `verifier`/`env_unavailable`/`budget_checkpoint` labels). |

## 4. Verification & Acceptance Invariants

1. **Zero Excised Paths**: `worker/evaluator`, `orchestrator/acceptance`, `acceptance-presentation.ts`, `worker-sop-pipelines.ts`, `builtin-sops.ts`, `worker/acceptance.ts`, and `watch/carrier-floor.ts` are deleted with zero dual-track toggles; historical `verifier`/`coordinator` SQLite rows remain read-only compatible.
2. **19 Boundary Elements Intact**: `node scripts/check-boundaries.mjs` and ESLint boundaries pass with `server-interaction` never importing `server-worker`, `server-capabilities`, or `server-vault`, and `server-worker` never importing `server-vault`.
3. **Lean Main & 4-Template Least Privilege**: `main` mounts only `MAIN_BASE_TOOL_NAMES` (+ conditional 2 deferred MCP tools when `>= 1` enabled MCP server exists), strictly excludes `MAIN_EXCLUDED_SPECIALIST_TOOL_NAMES`, and stays within `MAIN_FIXED_PREFIX_TOKEN_BUDGET = 6_000`; `email` template NEVER contains `shell`, `write`, `browser`, `mcp_call`, or `mcp_list_tools`; `research` enforces `--ro-bind` + `mcp_call` `readOnlyHint && !destructiveHint`; custom `workspace/agents/<slug>.md` templates always subtract `SUBAGENT_FORBIDDEN_TOOL_NAMES`; `MAX_SUBAGENT_DEPTH = 1`; Sole Presentation Exit holds across all templates.
4. **4-Lane Decoupling**: Lane 1 async inbox (`202 Accepted` / `200` dedupe, step-boundary injection, abort only on Stop/`/stop`); Lane 2 `interactive` cap 6; Lane 3 `REMINDER_INBOX_PRIORITY = 100` zero-deferral + `cron` reserved cap 2 (never competing with Lane 2); Lane 4 Steward `5m`/`30m` bounded defer and zero `paused`-run starvation.
5. **Shared Workspace, Single Skill Store & Backup**: `SHARED_WORKSPACE_SUBDIRS = ['tools', 'projects', 'files', 'goals', 'agents', 'runs', '.scratch']` (no duplicate `skills/`); `ERR_FILE_CONFLICT` (`409`); `git_worktree`; `bwrap` secret isolation without `EROFS`; explicit `publish_to_collection`/`publish_board`/`present_media` delivery boundary; encrypted backup exclusions (`.venv`, `node_modules`, `runs/`, `.scratch/`) + Day-0 reset.
6. **Cross-Surface E2E Gates**: `pnpm e2e:phase2`, `pnpm e2e:smoke`, **`pnpm e2e:extension` (A34)** verifying MV3 Side Panel async 202 `bridge_chat_ack` vs `chat.delta(done)`, **`pnpm e2e:runner` (A35)** verifying outbound ACP/A2A `spawn_subagent(runtime_backend)` dispatch, and desktop (`1360×900`) / mobile (`390×844`) visual screenshot verification.

## 5. Consequences

- **Positive**: Dramatically lower latency and token overhead by removing multi-layer verification bureaucracy and keeping `main` lean (`<= 6,000` fixed prefix tokens); clean least-privilege separation across 4 specialist templates (`research`, `worker`, `browser`, `email`) + custom `workspace/agents/<slug>.md` templates; 4-lane isolation eliminating reminder delays, Cron/interactive contention, and Steward starvation; seamless shared workspace with one canonical skill store; non-interruptive asynchronous messaging across Web and Chrome Side Panel; and simpler, auditable code with strict security boundaries preserved.
- **Compatibility**: Forward-only pure-LF migration `0010` is strictly additive (`thread_inbox`, `agent_messages`, nullable `runs` metadata columns + `lane DEFAULT 'interactive'`). Historical `runs`, `subagent_handoffs`, `verification_decisions`, `acceptance_decisions`, `<dataDir>/tasks/`, and backup archives remain 100% readable.
