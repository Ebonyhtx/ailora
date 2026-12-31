# 01 · Agent Boundaries & Delivery Lifecycle

> Active normative rules for `Ebonyhtx/ailora` (`AGENTS.md` is the compact index). Historical Phase 0–5 and review-hardening chronicles are archived in [`docs/archive/core-phase-ledger.md`](../archive/core-phase-ledger.md).

## 1. Documentation Precedence & Public/Private Boundary

1. **`docs/` and `AGENTS.md` are the single authoritative public source of truth.**
2. **Public vs. Private Separation**: Public repository docs live strictly in `docs/`. Local notes and archives stay gitignored (enforced by `node scripts/check-public-repo.mjs`)—never reference local-only notes, third-party inspiration origins, or internal draft chatter in tracked files.
3. **UI/UX Authority**: Governed by [`docs/06-ui-ux-spec.md`](../06-ui-ux-spec.md) and [`docs/12-cross-platform-ux-matrix.md`](../12-cross-platform-ux-matrix.md). [`docs/prototype/ailora-ui-v4-preview.html`](../prototype/ailora-ui-v4-preview.html) is a historical visual explorer only; live DOM guarded by `apps/web/src/__tests__/web.test.tsx` and `scripts/e2e-live.mjs` is authoritative.
4. **ADR First**: Changes to layer boundaries, wire contracts, DB schemas, security rules, or top-level dependencies MUST begin with an ADR in `docs/adr/`.
5. **Agent Boundary Authority**: Core role and workspace contracts originate from [`ADR-0040`](../adr/0040-agent-role-boundaries-and-tool-profiles.md) and [`ADR-0047`](../adr/0047-two-layer-roles-remove-coordinator.md), as superseded/unified by [`ADR-0123`](../adr/0123-unified-agent-loop-async-inbox-and-shared-workspace.md).

## 2. Unified `AgentLoop`, Roles & Minimal 3-Tool Async Subagent Model (ADR-0123)

- **Single Execution Engine**: Both `main` and async subagents run on one unified `AgentLoop` engine hosted in `server-worker` (`worker/agent-loop.ts`) and exposed to `server-interaction` solely via `server-orchestrator` (`server-interaction` never imports `server-worker`, `server-capabilities`, or `server-vault`; `server-worker` never imports `server-vault`).
- **100% User-Authoritative Model & `reasoning_effort`**: `AgentLoop` strictly honors the user's selected model and explicit `reasoning_effort` for both `main` and subagents — zero silent downgrade, zero hidden tier-switching sidecars, zero reasoning stripping on retries (ADR-0075). Background maintenance (`steward`) respects the user's configured maintenance model.
- **Roles, Templates & Depth**:
  - `main` (depth `0`): the sole user-facing companion and presentation exit. Runs on the unified `AgentLoop` with direct workspace/fs/shell/browser/MCP/media/publish tools, presentation tools (`present_media`, `present_question`, `present_setup_card`), memory/watch/commitment/plugin/recall tools, and the minimal 3-tool subagent API (`spawn_subagent`, `send_message`, `manage_subagents`).
  - Subagents (depth `1`, `runs.agent_role = 'worker'`): launched asynchronously by `main` via `spawn_subagent` using one of two built-in templates:
    - **`'research'`** (`RESEARCH_SUBAGENT_TOOL_NAMES`): strictly read-only tools (`read`, `glob`, `grep`, `read_library`, `read_skill`, `web_fetch`, `web_search`, `inspect_image`, `transcribe_audio`, `mcp_list_tools`, `send_message`) paired with a Linux `bwrap` read-only workspace mount (`--ro-bind`) — double read-only enforcement.
    - **`'worker'`**: full workspace/fs/shell/browser/MCP/media/publish tools (`publish_to_collection`, `publish_board`) plus `send_message`; strictly excludes `spawn_subagent`, `manage_subagents`, presentation tools, and all memory/persona/watch/commitment/plugin writes (`SUBAGENT_FORBIDDEN_TOOL_NAMES`).
  - `context_mode`: `'fresh'` (default — clean brief-only context) or `'fork'` (bounded read-only snapshot of recent thread context).
  - `isolation`: `'shared'` (default — persistent shared `<dataDir>/workspace/` with per-subagent default `runs/<slug>-<shortId>/` cwd and SHA-256 optimistic locking) or `'git_worktree'` (isolated Git worktree branch).
  - **Hard Caps**: `MAX_SUBAGENT_DEPTH = 1` (subagents cannot spawn), `MAX_ACTIVE_SUBAGENTS = 6` concurrent active subagents enforced atomically under `BEGIN IMMEDIATE`.
  - **Retired Roles & Excised Verification Bureaucracy**: Clean-room `verifier` (`worker/evaluator/**`), the multi-gate acceptance pipeline (`orchestrator/acceptance/**`), `interaction/acceptance-presentation.ts`, hardcoded SOP shells (`worker-sop-pipelines.ts`, `builtin-sops.ts`), `worker/acceptance.ts`, and `watch/carrier-floor.ts` 8-gate routing are excised with zero dual-track toggles. Historical SQLite `runs` rows with `agent_role = 'verifier'` or `'coordinator'`, historical handoff/decision tables, and backup/restore payloads remain read-only compatible. Deterministic checks, `steward`, `AttentionGate`, `RoutineInboxEmitter`, and `WATCH` are runtime maintenance layers, not subagents.
- **Persistent Bidirectional `send_message` & Sole Presentation Exit**:
  - Subagents report progress, questions, completions, or errors via `send_message(to='main', kind='progress'|'question'|'done'|'error')`, persisting into STRICT `agent_messages` and enqueuing a `subagent_message` entry into `thread_inbox` that wakes the **real Main Agent with its full toolset** (never an amnesic sidecar).
  - `main` sends follow-up instructions via `send_message(to=<run_id|name>, kind='instruction')`, polled by the subagent at its next step boundary.
  - **Sole Presentation Exit**: Only `main` writes user-visible bubbles, cards, and attachments (`present_media`, `present_question`, `present_setup_card`). Subagent messages are private internal input; E2E asserts zero direct user bubbles/cards from subagents.
- **Explicit Delivery Boundary**:
  - Working/scratch files anywhere in `<dataDir>/workspace/` NEVER auto-publish into Collection or chat.
  - User-facing deliverables cross the boundary **only** via explicit `publish_to_collection` (or `write(publish_to_collection: true)`), `publish_board` (static CSP/syntax scan + `verifyInteractiveAppHtml` / `verifyBundle`), and `main`-only `present_media`.

## 3. Shared Persistent Workspace & Zero-Heuristic Concurrency Protection

- **Canonical `<dataDir>/workspace/` Layout (ADR-0123 Pillar D)**:
  - `workspace/skills/` — host-managed, mounted read-only (`bwrap --ro-bind`), written exclusively via host-approved `manage_plugin(install_skill)` out-of-band confirmation.
  - `workspace/tools/` — persistent CLI tools and Python `.venv` shared across turns and subagents.
  - `workspace/projects/` — persistent multi-turn user projects and Git repositories.
  - `workspace/files/` — shared general working files across turns.
  - `workspace/runs/<slug>-<shortId>/` — default working directory for each spawned subagent.
  - `workspace/.scratch/tool-outputs/` — automatic 8–12 KiB tool output spill storage.
  - Historical `<dataDir>/tasks/` remains read-only for legacy run inspection and backup compatibility.
- **Four Zero-Heuristic Structural Concurrency Layers**:
  1. Per-subagent default `workspace/runs/<slug>-<shortId>/` working directory.
  2. `'research'` template double read-only enforcement (read-only tool profile + OS sandbox `--ro-bind`).
  3. `fs-tools` real-time SHA-256 optimistic locking on `write`/`edit`/`apply_patch`, failing closed with `ERR_FILE_CONFLICT` (`409`) whenever another writer modified the file after read.
  4. Explicit `isolation: 'git_worktree'` for concurrent multi-agent edits inside a Git repository.
- **Linux `bwrap 0.9.0` Zero-Docker Secret Isolation**:
  - Keeps `<dataDir>/vault/`, `<dataDir>/data/ailora.db*` (and `<dataDir>/ailora.db*`), `seal.key`, `<dataDir>/local-runner/`, `<dataDir>/voice/`, and `<dataDir>/memory/` under `denyRead + denyWrite` (and `workspace/skills/` under `--ro-bind`) without placing `<dataDir>/workspace` or non-secret ancestors of writable workspace paths in `denyWrite`, preventing `EROFS` on writable workspace directories.

## 4. Context Guardrails, Async Thread Inbox, Budgets & Progress States

- **Three Deterministic Context Guardrails (Zero Keyword/Regex Classification)**:
  1. **8–12 KiB Tool Output Auto-Spill** (`TOOL_OUTPUT_SPILL_DEFAULT_BYTES = 12_288`, range `8_192..12_288`): oversized tool output spills atomically to `workspace/.scratch/tool-outputs/` with a bounded head/tail preview and readable path.
  2. **Zero-LLM Observation Masking** (`steward/context-masking.ts`): deterministic quantized-block stubs for older large observations/attachments without mutating SQLite/files or breaking prompt-cache prefixes.
  3. **60% / 75% Context Compaction**: post-turn async soft compaction at `60%` while caches are warm; pre-turn/in-loop synchronous compaction at `75%` (40% low-water target, 90% hard cap).
- **First-Principles Delegation & Soft Step Nudge**: Concise first-principles delegation contract with zero keyword/regex intent classification; `AgentLoop` injects a non-blocking soft nudge at `>= 4` (`SOFT_DELEGATION_NUDGE_HEAVY_STEPS = 4`) heavy workspace steps in a main turn suggesting optional offloading via `spawn_subagent`.
- **True Async Main-Thread Inbox (`thread_inbox` + `ThreadInboxCoordinator`, ADR-0123 Pillar E)**:
  - `POST /api/threads/:id/messages` atomically persists the user message and enqueues a `pending` `thread_inbox` row (`user_message`) inside `BEGIN IMMEDIATE`, returning **`202 Accepted`** (or **`200 OK`** on idempotent `client_mutation_id` / `client_message_id` dedupe).
  - `ThreadInboxCoordinator` maintains at most one active `AgentLoop` per thread. New messages arriving during an active turn NEVER `superseded`-abort the in-flight turn; `AgentLoop` polls `thread_inbox` at step boundaries and integrates new messages seamlessly.
  - Explicit abort happens ONLY via the user Stop button (`POST /api/threads/:id/stop`) or `/stop`.
  - Scheduled reminders and routines enqueue `routine_event` rows into `thread_inbox` via `RoutineInboxEmitter` with `[NO_REPLY]` silent completion and `AttentionGate` coalescence (explicit user reminders remain exempt from silence gates, audited and deduplicated).
- **Budgets, Fuses & Streaming**:
  - Every Run enforces `max_rounds`, recursive subtree `SUM(model_usage.cost_usd) <= run.max_cost_usd`, `timeout_ms`, repeat-call and degenerate-stream (`ERR_LLM_DEGENERATE_STREAM`, `20 m / 64 MiB` OOM ceiling) fuses.
  - Direct turns stream natively via `chat.delta` (`chat.delta.replace` forbidden), recording unforgeable `ActionReceiptLedger` receipts; invalid turns emit typed retryable `chat.error` (`ERR_TURN_RESPONSE_INVALID`) without assistant prose; non-Anthropic (`openai_chat`) tool-less rescues omit ghost `tools`/`toolChoice: 'none'`; control actions emit `system.notice`.
  - `llm/projection.ts` is the sole canonical text projection boundary (`containsInternalFailureLeak` last-resort guard).
  - Progress chrome uses `progress.state` (`working | checking | awaiting_user | needs_attention | idle`), `run.activity`, `inbox.updated`, `subagent.status`, and `subagent.message` (structured metadata only; zero direct subagent chat bubbles, zero obsolete `verifier` / `env_unavailable` / `budget_checkpoint` labels).
- **Fail-Closed `origin_channel === 'inbound_email'` Taint Isolation**: Preserved across the unified `AgentLoop` (untrusted wrapping, stripping memory/watch/setup/plugin/skill-save/git/mcp-discovery tools, forcing `builtin` + `permissionMode='ask'` + `network_profile='none'`, blocking `acp`/`a2a`, MCP `readOnlyHint` bypass, Steps 2/3/4 auto-allows, and `browser_site_states`).

## 5. Plugins, Workspaces & External Worker Runtimes

- **Agent Plugins, `agentskills.io` & MCP Elicitation (ADR-0062/0063/0093/0098/0122)**: Agent Plugins 1.0.0 (`agent_plugin_v1`) and first-class `agentskills.io` directory skills (`agentskills_dir_v1`, directory-tree SHA-256 + explicit non-wildcard `allowed_tools`/`egress_domains`) share `plugins` + `plugin_components`, mounted read-only persistently at `workspace/skills/` (`bwrap --ro-bind` / Docker `skill_mounts`), surfaced via the Tier-1 dynamic index in `buildLiveWorkspaceSnapshot`, and installed via single-card out-of-band confirmation (`manage_plugin` `install_skill` / `register_mcp` using strictly `cred://` handles, never model-self-approved). Direct stateful `stdio` (`McpStdioPool`), DNS-pinned `streamable_http`/`sse`, and brokered `stdio_sandbox` run behind `approval/`. Consecutive 3 runtime failures auto-quarantine (`PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD = 3`). Elicitation retries only read-only annotated tools using single-use vault handles (`cred://mcp-elicitation-<approvalId>`).
- **Goal/App Workspace Boundary (ADR-0072)**: Goals and Apps share an implicit hidden workspace thread (`threads.kind = 'workspace'`, excluded from `GET /api/threads` and direct DELETE). Goal files commit exclusively via `commit_goal_changes` CAS (`data/goals/<goal-id>/blobs/<sha256>`, 64 MiB/file, 128 MiB/commit); App state uses STRICT `app_kv` with >128 KiB CAS spill.
- **External Worker Runtime & Outbound Runner (ADR-0071/0099/0102)**: Active external backends are outbound ACP (`ailora-runner`, 19th boundary element) and `a2a` (through `OutboundHttpGuard`, `runtime_billing = external_unmetered`). Historical `codex`/`claude_code`/`http_agent` rows remain read-only.
- **Startup Recovery**: `runStartupRecovery` marks unfinished runs `interrupted` and reconciles stuck `processing` `thread_inbox` rows inside `BEGIN IMMEDIATE` without fabricating replies or auto-resuming LLM calls.
- **Proactive Steward (ADR-0060/0070/0115)**: Pending approval/checkpoint heartbeat candidates route deterministically with zero LLM call; routine completion alerts coalesce in `AttentionGate`; non-urgent proactive nudges defer while the user is actively engaged; routine post-turn claim extraction batches across turns/idle windows.
