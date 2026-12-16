# 02 · System Architecture: Five-Layer Durable Execution Runtime

> **Document Status**: Authoritative v9.0 (2026-12-15)  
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
- **Handoff**: `onBeforePostRunReply` routes worker results back into the originating thread with a unified `content_blocks` payload: board previews plus **one `delivery_group` block** aggregating deliverables across the run tree (with `worker_label` per item); legacy `attachments` stay mirrored for older clients. Every non-reminder run outcome is re-voiced by Ailora's presenter `composeAiloraRunReply` (ADR-0039) before handoff/persistence/chat posting; the presented summary replaces the raw worker report in `run_handoffs` and `runs.summary_md`, and deliverable/board blocks still come solely from the persisted ledger. Collection publishing dedupes by `(source_run_id, content_hash)`, boards without `entry_library_item_id` still emit `board_preview`, and non-builtin adapter artifacts are published into the group. A run may own multiple keyed boards via `boards(source_run_id, deliverable_key)` (migration `0012`); `finish.publish_boards[]` publishes verified apps separately with explicit partial-failure status, and `delegate_worker.project_apps[]` fans out one independent durable app Run per app. Routine runs respect quiet hours and `[NO_REPLY]`.
- **Acceptance gate (Wave 3)**: after a completed attempt on a run with explicit `acceptance_criteria`, `BuiltInRunWorker` calls `WatchObserver.inspectAcceptance`. A rejection records a `next_step='reopen'` checkpoint, stores plain-language feedback in `run_context.acceptance_feedback`, and re-executes the adapter once; a second rejection transitions to `failed` (`ERR_ACCEPTANCE_FAILED`, `acceptance_status='failed'`) with a plain-language summary. Criterion-less runs are advisory and never blocked.

### 3.3 Worker (`src/worker/`)
- **Canonical tools (unified registry, ADR-0034)**: `packages/protocol/src/tool-registry.ts` is the single source of truth for tool names, profiles, descriptions, Zod input schemas, read-only/mutating flags, side-effect scopes, approval requirements/use cases, risk tiers, idempotency policy and result budgets. `worker/builtin-tools.ts` implements the 37 durable Worker tools: `read`, `read_library`, `read_skill`, `save_skill`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `git`, `github`, `workspace_checkpoint`, `workspace_restore`, `workspace_diff`, `shell`, `shell_job_start`, `shell_job_poll`, `shell_job_write`, `shell_job_kill`, `shell_job_list`, `package_install`, `run_tests`, `run_build`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `mcp_list_tools`, `spawn_subagent`, `list_children`, `wait_subagent`, `collect_subagent`, `steer_subagent`, `cancel_subagent`, `update_plan`, `ask_user`, `finish`. `git_status`/`git_diff` are retired; the unified `git` tool supports `status|diff|init|add|commit|branch|checkout|merge|log|show|worktree`; the `github` tool wraps the typed `capabilities/github-connector.ts` host connector (`create_branch`, `create_pull_request`, `push_files` via the Git Data API) under an explicit high-risk `github` approval grant, with Vault surrogate injection through `HostHttpConnector`.
- **Plan tool**: `update_plan({ steps?, add_steps?, update_steps?, remove_steps?, advance_to?, complete_current? })` publishes/advances the user-facing checklist; steps are stored by `plan-store` with Orchestrator-owned statuses (`pending|running|done|failed|blocked|skipped`) and optional `depends_on`, `owner_run_id`, `artifact_refs`, `parallel_group` (migration `0012`).
- **Workspace boundary & edits**: `resolveWorkerFile` confines every read/write/edit/apply_patch/glob/grep/finish path to the current `spec.workspaceSubdir`, rejecting `..`/absolute paths and symlink/junction escapes; workers cannot reach `tasks/<other-run>`, `memory/`, `notes/` or `library/` by path prefix, and Collection reads go only through explicit read-only `read_library(item_id)`. Shared `worker/file-ops.ts` (read-hash guard, idempotency cache, atomic write/rollback) backs `write`/`edit`/`apply_patch`. Read hashes persist in `run_context.worker_read_hashes`; `write` refuses to clobber an existing file unless read, matched by `expected_hash`, or explicitly `overwrite: true`; `edit` requires a fresh read hash or matching `expected_hash` and matches exactly/line-level by default (`fuzzy: true` enables indentation/anchored fuzzy matching and returns a `diff` preview); `apply_patch` parses unified diffs with exact/line-level context, preflight + atomic multi-file write + rollback + `dry_run`.
- **Sandbox authorization, jobs & long-horizon primitives**: `shell` and every sandbox job route authorize through `ActionAuthorizer` (connector `sandbox`, use cases `worker_shell_exec`, `worker_acceptance_check`, `worker_shell_job`, `worker_package_install`, `worker_external_agent`, `worker_mcp_stdio`) and carry a short-lived HMAC-SHA256 `approval_token` bound to immutable request fields; `sandbox-broker` verifies signature/expiry/binding on every job route (`SANDBOX_APPROVAL_TOKEN_TTL_MS` 60s, max 10m) and rejects missing/tampered/expired tokens. Persistent jobs persist in `sandbox_jobs` and survive core restart; package installs use the controlled `/cache` volume and an opt-in broker package-network profile (`AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK`, default false); `run_tests`/`run_build` execute project tests/builds with filters and sub-workspace paths in the sandbox. Workspace snapshots (`workspace_snapshots`, files under `tasks/<run-id>/.snapshots/`) power `workspace_checkpoint`/`workspace_restore`/`workspace_diff`. `context-compaction.ts` persists a rolling summary + evidence index in `run_context.worker_rolling_summary` and retrieves excerpts on resume; `search-engine.ts` provides controlled ripgrep search with a deterministic TypeScript fallback; `mcp_list_tools` exposes per-server tool schemas.
- **External CLI adapters**: `codex`/`claude_code`/`acp` run only through `sandbox-broker` (`worker_external_agent` authorization, scrubbed env, no network, workspace-only mount), then scan changed artifacts, run declared checks and derive `acceptancePassed` from actual results; missing binaries/broker/approval fail closed.
- **Transcript & durable state**: each outer round projects new `run_steps` into a bounded `<tool_transcript>` message (tool name, sanitized input, bounded output, `output_ref`). `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback`, `worker_rolling_summary` and `tool_idem:*` live in `run_context`; workspace mutations bump the version and side-effecting tools carry deterministic idempotency keys.
- **Repo map**: `repo-map.ts` builds a bounded mtime-cached prefix (paths/languages, package scripts, test files, exported symbols) with no vector DB; stale entries refresh when file mtimes change.
- **Sandbox & acceptance**: `shell`, persistent jobs, package/test/build tools and declared `package.json` checks (`test`/`typecheck`/`lint`) run through the broker with the shared `DEFAULT_SANDBOX_IMAGE`; checks record `worker.acceptance` evidence rows and persist `acceptance_result`. Checks are hard-gated only for runs with explicit `acceptance_criteria`.
- **Skills**: `skill-catalog.ts` indexes bundled and `workspace/custom-skills/` `SKILL.md` bundles in a compact prefix and exposes `read_skill({ slug, activate? })` / `save_skill(...)` (no `skill:` magic path). Every custom bundle is re-vetted on load (`manifest.json` must exist and pass pinned sha256 + dangerous-pattern checks); tampered bundles are quarantined in `skill_registry` and hidden from catalog/read. An active custom skill's `allowed_tools` and `egress_domains` are enforced at runtime via `assertSkillAuthorized` for subsequent tool calls and outbound HTTP/search/browser egress.
- **Browser verification**: `BrowserBroker.verifyHtml` (exposed through `BrowserToolBridge` and `browser(action="smoke_test_html")`) verifies self-contained HTML in the managed browser sidecar/CDP, never `chromium.launch` in core. `verifyInteractiveAppHtml` keeps static checks (1 MiB cap, CSP/eval ban, JS parse, control hints) as the deterministic floor: when no sidecar/CDP is available it falls back to static verification with `verifiable: true`, `smokeTestedInBrowser: false` and an explicit warning; real browser runs that report errors still fail publishing/finish (ADR-0037).
- **Child lifecycle & deliverables**: `spawn_subagent` children expose `list_children`, `wait_subagent`, `collect_subagent`, `steer_subagent`, `cancel_subagent`; `finish` refuses to complete while required children are still active (`wait_for_children` default true). `finish.deliverable_paths` (up to 24) / `publish_to_collection` publish files into `library_items`; `finish.publish_boards[]` (max 8) verifies each app and publishes keyed boards (`deliverable_key`) with explicit partial-failure reporting. Auto-publish covers all candidate files (max 24), deduped by `(source_run_id, content_hash)`; the reply carries board previews and one `delivery_group` block.

### 3.4 Watch (`src/watch/`)
- Read-only observer: acceptance inspection (`inspectAcceptance` reads persisted `run_context.acceptance_result` for deterministic check verdicts before optional LLM evaluation), footprint/step projection (`plan-projection.ts`: projects `run_plan_steps`, evidence links, worker groups, maps `awaiting_approval` running steps to `blocked`, and returns `has_plan: false` for legacy runs), goal progress.
- May import only `db`, `llm`, `config`, `protocol`; never mutates runs or contacts the user.

### 3.5 Capabilities (`src/capabilities/`)
- **Host connectors**: typed adapters gated by `approval/` and `vault/` egress.
- **MCP**: pinned `StreamableHTTPClientTransport` through host egress. Manifest digest is verified on every live operation; OAuth 2.1 PKCE S256 + RFC 8707 `resource` is wired through `POST /api/mcp-servers/:id/oauth/start` and `/oauth/callback` (single-use `mcp_oauth_sessions`, token stored in vault as `cred://mcp-oauth-<id>`). Elicitation honors `deny` (decline) and `approval_gated` via an injected host decision callback (default fail-closed decline when no callback is supplied; no elicitation approval UI yet). Stateless `stdio_sandbox` servers run one-shot `initialize`/`tools/list`/`tools/call` JSON-RPC through `sandbox-broker` `stdin_text`; stateful stdio servers are rejected.
- **Untrusted compute**: `sandbox-broker` only (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, `tasks/<run-id>/` mount) with the shared `DEFAULT_SANDBOX_IMAGE` contract (server `AILORA_SANDBOX_IMAGE` defaults to the same value; broker allowlist is the sole authority). Every job route requires the shared broker token plus a broker-verified HMAC approval envelope; package installs may use an opt-in package network profile and controlled `/cache` volume (`AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK` default false, `AILORA_SANDBOX_PACKAGE_CACHE_DIR`). Core never mounts `/var/run/docker.sock`.
- **Browser (Wave 5, ADR-0023)**: `orchestrator/browser-broker.ts` owns one action contract across providers and persists `browser_sessions`; `capabilities/browser-provider.ts` connects Playwright over CDP to the lazy `ailora-browser` sidecar (core never embeds Chromium), validates downloads into `tasks/<run-id>/quarantine/`, and wraps page text as untrusted data (bounded to 12k chars). `orchestrator/browser-bridge.ts` serves `/browser-bridge` for the unpacked Chrome/Edge MV3 extension in `extensions/ailora-browser/` with hashed pairing tokens and per-tab grants. Narrow-viewport (`<=640px`) web clients get a `浏览` tab + `BrowserSessionDialog`; native `apps/mobile`/`apps/desktop` remain v1.1 planned.
   - **Connector policy, capability grants & pre-approvals**: `approval/policy.ts` stores Allow/Ask/Deny per connector (default `ask`; `deny` blocks HTTP/browser). `approval/preapproval.ts` binds purchases to merchant/amount/use-case with <=15m TTL; checkout still requires a fresh `once` approval at execution time. `capability_grants` (migration `0014`) stores deduplicated/revocable scope grants keyed by `(connector, destination, use_case)`; only explicit read-only allowlisted scopes (`worker_web_fetch`, `worker_web_search`, `interaction_web_read`, `read_docs`, `read_feed`) are grantable, approval slips offer `以后同范围都准许` (`remember_scope: true`) only for those, and Settings shows merged capability switches only. `ActionAuthorizer` default-allows own-workspace reversible sandbox work (`own_workspace`, no approval row/card/Settings entry), then explicit approval → run grant → capability grant → routine-bound pre-approval (`permission_mode="auto"`); payments, permanent deletes, and external sends are non-delegable and remain per-action. HTTP 429 / challenge and browser 429 are non-retryable hard stops (ADR-0037).

### 3.6 Steward (`src/steward/`)
- Post-turn claim/spark extraction with `source_message_id` + `source_quote` provenance.
- Bi-temporal claims (`valid_at` / `invalid_at` / `supersedes_claim_id`), salience decay, nightly dreaming, isolated `memory/reflections/*.md` (`inferred`).
- 4-file identity reconciliation (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`) with snapshots/undo, daily notes `memory/YYYY-MM-DD.md`, CJK-safe people/groups relation pages, user-editable `PROACTIVE_PREFERENCES.md`, versioned inferred `ALIGNMENT.md`, `memory/inbox/*.md` candidates, and claim lineage/explain.
- Standalone **Attention Gate** (`attention-gate.ts`): focus-mode-aware scoring, quiet hours, daily interruption budget (effective default `3` via `resolveEffectiveDailyLimit`), dedupe/cooldown, expiry, and feedback debt; never composes or rewrites user-facing prose. `/api/attention/capsule`, `/digest`, and `/look-candidates` expose non-pushing items consumed by the companion panel.
- Durable **Handoff Envelopes** (`run_handoffs`): main Agent checks freshness/novelty (including semantic fast-model `evaluateMainPreferenceGate` for routine results; skips recorded via `suppressByPreference`), Attention Gate decides capsule/digest/archive; this is the single chat-exit path for run results, reminders, and worker questions (`reconcileRunCompletion` deduplicates existing Handoff attention rows). Workers never message the user directly.
- `SkillSteward` registry/vetting/quality quarantine (system skills read-only; run outcomes feed `recordOutcome` via worker `active_skill_slug`), `EvolutionSteward` proposal/eval/canary/rollback (automatic interval scanning disabled), and dry-run/lease/idempotent hygiene with 80%/90% disk policy, 30-day log retention, single-owner archival decay, entropy metrics, and recycle-bin reminders 3 days before expiry (audited). Production maintenance jobs run through `withStewardJob`; REM dreaming runs once per local night; read-only morning/noon/evening look candidates are prepared into `system_meta.steward_look_latest_v1` (ADR-0038).
- Day-0 reset: preview inventory, explicit second confirmation, wipes messages/files/runs/memory/identity/recycle bin/pending approvals and (by default) vault credentials; audit logs stay append-only with one content-free reset row.

---

## 4. Runtime Data Flows

1. **Chat turn** → interaction inserts user message → router decides direct vs durable → reply (with slips or deliverable cards) → steward claims in background.
2. **Durable run** → orchestrator spawns run → worker executes tools → capabilities gated by approval/vault → finish publishes deliverables → orchestrator posts reply + attachments → watch records footprint.
3. **Scheduled routine** → scheduler leases due routine → orchestrator runs SOP/worker → durable Handoff envelope → main Agent re-checks freshness/novelty → Attention Gate enforces quiet hours / focus / daily budget / dedupe → capsule delivers to chat, otherwise digest/archive.
4. **Run outcome presentation** → worker/SOP reports (success or failure) are private internal input; Ailora's presenter `composeAiloraRunReply` writes the only user-facing sentence (success `composeAiloraSuccessReply` / failure `composeAiloraFailureReply`), guards internal vocabulary/IDs/paths, and falls back deterministically. Failure path: watchdog increments incident → reopen (max 3) or fail-closed; raw worker errors never reach chat; no silent retry loops (ADR-0037/0039). Model gateway fails over across configured profile routes on auth/billing/quota errors (including Chinese balance messages) and streams fail over before first text/tool step (ADR-0039).
5. **Goal lifecycle** → `setGoalLifecycleStatus`/`deleteGoalTree` pause and detach linked routines across the goal subtree (done/archive/delete all detach; canonical `routines.goal_id` wins over stale legacy pointers); goal detail derives `current_state` + attention markers and aggregates runs, deliverables, and boards; archived goals remain reachable and restorable (ADR-0038).

---

## 5. Known Gaps (tracked in `docs/09`)

- `sqlite-vec` / Drizzle are not installed; recall uses FTS5 BM25 + salience.
- Native `apps/mobile` and `apps/desktop` do not exist yet (v1.1). Mobile browser support today is the narrow-screen PWA `浏览` tab + screenshot/state dialog, not native remote streaming/WebRTC or an on-device WebView; `mobile-viewer` reuses the managed engine.
- The Chrome/Edge MV3 extension is an unpacked artifact (`extensions/ailora-browser/`) with unit/bridge tests only: not store-packaged, and `debugger` permission is optional/unused.
- MCP `approval_gated` elicitation has the policy + SDK handler but no UI/approval decision callback wired in `main.ts`, so it fails closed with decline; stateful `stdio_sandbox` servers are unsupported.
- Encrypted backup ships an `ailora-enc-v1` scrypt+AES-256-GCM envelope, but there is no 24-word recovery kit or client-side `.tar.zst.enc` archive; Litestream replication remains a deployment template.
- Dreaming-to-skill proposal loop and sandbox trial runs of custom skills are not wired.
- Optional LSP diagnostics remain unwired (see `docs/17` §2.2).
