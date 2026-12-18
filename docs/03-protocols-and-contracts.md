# 03 · Contracts, State Machines & Wire Protocols

> **Document Status**: Authoritative v4.2 (2026-12-16)  
> **Implementation Home**: All schemas live in `packages/protocol` using **`zod`** and are shared across `apps/server`, `apps/web`, and future v1.1 clients.

---

## 1. Internal Command & Capability Contracts

### 1.1 Spawn Run Command (`Interaction → Orchestrator`)
```typescript
export interface SpawnRunCommand {
  schema_version: '1.0';
  idempotency_key: string;        // Deterministic per user turn / schedule tick
  trace_id: string;               // Root correlation ID
  thread_id: string;              // Target conversation (main or contextual branch)
  session_key: string;            // "<agent>:<channel>:<user_identity>"
  title: string;                  // Short title for Track & Attention Hub
  intent: string;                 // Distilled goal
  acceptance_criteria: string[];
  mode: 'sop' | 'react';
  sop_id?: string;
  credential_scope: string[];     // Minimal allowed surrogate handles (cred://...)
  constraints: {
    max_rounds: number;           // Default: 12
    max_cost_usd: number;
    timeout_ms: number;           // Default: 3_600_000 (60m)
    durability: 'async' | 'exit' | 'sync';
  };
  input_refs: string[];
  worker_id?: string;             // Defaults to the new run id
  worker_label?: string;          // Human-readable attribution shown in Footprint
  worker_role?: 'lead' | 'subagent' | 'scheduled' | 'sop';
  agent_role?: 'worker' | 'verifier'; // ADR-0040/0047; defaults to 'worker' (migration 0016); legacy DB rows may hold 'coordinator' read-only
  parent_run_id?: string;        // Subagent parent run; dispatch edge + depth validated at creation
}
```

Built-in fixed routine flows (ADR-0056): `mode='sop'` runs with one of the four stable flow ids (`sop.digest.daily`/`sop.review.weekly`/`sop.library.triage`/`sop.reminder.deliver`) as a root worker run and still requires `sop_id`; agent routines spawn `mode='react'` and keep `routines.sop_id = NULL` (migration `0031`). There is no generic SOP DAG/spec protocol export.

Worker plan tool (`update_plan`): `{ steps?: Array<{ id?, title, summary?, acceptance_criterion?, status?, depends_on?, parallel_group?, artifact_refs?, owner_run_id? }>, add_steps?: Array<{ title, summary?, acceptance_criterion?, after?, depends_on?, parallel_group?, artifact_refs?, owner_run_id? }>, update_steps?: Array<{ step, title?, summary?, acceptance_criterion?, status?, depends_on?, parallel_group?, artifact_refs?, owner_run_id? }>, remove_steps?: string[], advance_to?: string, complete_current?: boolean }` (ADR-0028/ADR-0034). A plan is a living checklist: initial guidance is 3–7 user-facing outcome steps for simple work and up to 100 steps for complex/long projects; full-list `steps` revisions preserve existing ids/evidence/statuses by id or unique title while allowing reorder, rename, insert, and removal; `add_steps`/`update_steps`/`remove_steps` revise incrementally. Optional `depends_on`/`owner_run_id`/`artifact_refs`/`parallel_group` persist in `run_plan_steps` (`depends_on_json`, `owner_run_id`, `artifact_refs_json`, `parallel_group`, migration `0012`) for child-task and dependency tracking. Statuses are `pending / running / done / failed / blocked / skipped` with at most one running step (focusing a step closes the previous running step as done); `advance_to` accepts id, 1-based index, or unique title and may jump to or reopen any step. `run_steps` evidence/audit history is retained when a plan step is removed. Acceptance reopen keeps the current checklist and reopens its last done step; terminal failure finalizes running/blocked steps as `failed` and pending steps as `skipped`. Only Orchestrator/plan-store transitions set terminal statuses.

Assistant message content blocks include **`delivery_group`**:
```typescript
{
  type: 'delivery_group';
  group_id: string;
  run_id: string;
  items: Array<{
    library_item_id: string;
    board_id?: string;
    title: string;
    kind: string;                 // artifact_kind: markdown | table | file | ...
    mime_type?: string;
    bytes?: number;
    worker_label?: string;
  }>;
}
```

Assistant message content blocks also include **`board_preview`** (with optional `library_item_id` used by the live preview) and any `ContentBlock` emitted by the Turn's generic **`present_media`** tool:
```typescript
{
  type: 'board_preview';
  board_id: string;
  slug?: string;
  title: string;
  library_item_id?: string;   // source HTML library item for the live sandboxed preview
  summary?: string;           // clean UX sentence, never the delegated task prompt
}
```

Turn conversation tools (registered only for the `main` role profile; ADR-0021/ADR-0033; ADR-0040/0047 define the closed profiles `main`/`worker`/`verifier`):
- `present_media({ blocks?, library_item_ids?, asset_ids?, asset_paths? })` — the single generic rich-media presentation tool (images, galleries, video, audio, files, tables, charts, board previews, citations, avatar media). `library_item_ids` are auto-typed from MIME (`html_preview` → `board_preview` with `library_item_id`); `asset_ids` accept `avatar:all`, `avatar:<idle|listening|thinking|working|wait|done|quiet>`, and preset `avatar:working-enter|loop|exit`; `asset_paths` accept safe manifest paths. Unknown IDs fail with `{ ok:false, available_asset_ids, available_asset_paths, recent_library_items }` so the model can self-correct. There is no separate avatar-only presentation tool.
- Inline memory tools: `update_preference` (`PROACTIVE_PREFERENCES.md`), `update_companion_name({ display_name })` (updates character config + identity notes), `tidy_memory({ dry_run? })` (managed gentle housekeeping), and `propose_personality_edit` (auto-approve or diffed proposal per `auto_approve_personality_edits`).
- `delegate_worker(...)` spawns one durable Run for a single deliverable, or fans out one independent durable app Run per entry via optional `project_apps[]` (max 8, each with its own workspace, `deliverable_key`, state, verification and delivery); callers may also call it once per separate app in the same turn, and must never pack multiple apps into one Task/HTML file. `present_question`, `manage_watch`, `manage_commitment`, `steer_worker`, `inspect_worker`, `read_webpage`, `recall_messages`, `manage_collection_trash` complete the profile. Turn ownership rules (ADR-0034): `steer_worker`/`inspect_worker` only address `run_id`s belonging to the current `thread_id`, and `steer_worker cancel` requires an active run (`queued|running|awaiting_approval|paused`); `manage_collection_trash restore` requires an explicit `item_id` or `board_id` (empty/query-only returns candidates instead of guessing); `manage_watch` and `manage_commitment` only operate on goals/routines owned by the current thread (`goals.thread_id` / `routines.thread_id`). Watch/routine integration (migration `0013`): `manage_watch` accepts optional `routine_id` to attach an existing routine; `manage_commitment` stores the current user turn verbatim as `routines.source_text` with nullable `source_message_id` (migration `0033`; `config_json.intent` stays the model supplemental notes), rejects over-limit input at the single request-level 32,000-character cap rather than silently truncating, and accepts `track_in_watch` (default `false` for every kind; only explicit `true` with recurring `kind="agent"` creates or reuses one same-thread active Watch goal), `goal_title`, and `goal_subtitle`; pending `routine_setup` slips create neither routine nor goal until the authenticated decision endpoint confirms; `POST /api/routines` accepts optional same-thread `goal_id` and `source_text`/`source_message_id`; worker briefs render `User Request` (verbatim original) separately from `Model Notes`; `GET /api/goals/:id/detail` returns linked routines, goal-linked run activity (`runs.goal_id` with routine metadata), derived status, next run, unified activity (`kind: run|deliverable|board`), and a separate `events` timeline (including detached-routine history via `goal_id`/`previous_goal_id`; initial creation/link bookkeeping at goal creation is hidden so fresh goals keep their first-run empty state). Task control clarity (ADR-0035): `steer_worker.action` supports `steer|cancel|pause|resume`; when `run_id` is omitted and multiple top-level runs are active, the tool returns `{ ok:false, ambiguous:true, active_runs:[...] }` instead of guessing; natural-language pause (`暂停`/`先停一下`) pauses a single active root run while ambiguous stop/pause across multiple root runs asks the user which task they mean. Goal lifecycle (ADR-0038 §1 amended by ADR-0048): `POST/PATCH/DELETE /api/goals` and `manage_watch` share `setGoalLifecycleStatus`/`deleteGoalTree`; `routines.goal_id` is the single canonical link; `PATCH {status}` returns `closed_routine_ids`/`reopened_routine_ids` (done/archive hide + disable linked routines with `paused_by='goal_lifecycle'` and `resume_enabled` while keeping the binding; reopen restores previously enabled routines); `GET /api/routines` hides lifecycle-closed rows while goal detail includes them with `closed_by_goal`; `GET /api/goals/:id/delete-impact` previews subtree goals/routine names; `DELETE` permanently deletes linked routines and their pre-approvals, preserves history runs with `routine_id`/`goal_id` NULL, and returns `{ ok:true, deleted_goal_ids, deleted_routine_ids, deleted_routine_titles }`; `PATCH /api/routines/:id` rejects closed-goal bindings (`400`) and lifecycle-closed enable/move/trigger (`409`), manual pause while lifecycle-closed clears `resume_enabled`, and detaching restores `enabled=resume_enabled`; sub-goals are one level only; `goals.kind` supports `goal|tracker`; `GET /api/goals`/`detail` include derived `current_state` (`code`, localized labels, reason, `attention`, provenance), `attention_marker`, `next_run_at`, routine counts, and unified `activity` (`kind: run|deliverable|board`).
- Every Turn's immutable prefix embeds the versioned `AILORA_SELF_HANDBOOK` (`AILORA_HANDBOOK_VERSION`) and the volatile suffix appends a generated `<self_manifest>` listing live avatar states/assets and presentation targets (see `docs/18-ailora-self-handbook.md`).

Prose and deliverables are written as **separate assistant messages**: a completed run posts the prose closing note in one bubble and the `delivery_group` / `board_preview` blocks in a separate delivery bubble (the delivery bubble stands alone when there is no prose). Reopened attempts keep only the newest item per `(worker_label, title)`. Migration `0012` makes delivery 1:N per run: `boards.source_run_id + boards.deliverable_key` (unique per non-deleted board) lets one run own multiple keyed boards while retries/reopens update the matching key in place; `finish.publish_boards[]` (max 8, each with `deliverable_key`, `html_path`, `title`, `summary`, `app_mode`) verifies every app before publishing, publishes partial successes with per-app status, and reports explicit partial failure instead of merging apps. Failed interactive-app runs post only their natural failure note with no `delivery_group` / `board_preview` blocks (ADR-0027/ADR-0033/ADR-0034). `GET /api/runs/:id` dedupes `run_steps` by `(step_index, capability)` keeping the latest attempt; interactive apps run through the generic Worker tool loop and fail closed with `ERR_INTERACTIVE_APP_INVALID` unless an explicit accepted `finish.publish_boards[]` publishes at least one browser-verified app.

Worker tool contracts (unified registry in `packages/protocol/src/tool-registry.ts`, ADR-0034; two-layer role-profile split `main` 15 / `worker` 31 / `verifier` 4 with `MAX_SUBAGENT_DEPTH = 1` per ADR-0040/0047 (main gains `manage_plugin` per ADR-0062)):
- **Registry contract**: `TOOL_REGISTRY` in `packages/protocol/src/tool-registry.ts` is the single source of truth for every tool — name, role profile, execution kind, description, Zod input schema, read-only/mutating flags, side-effect scope, approval requirement/use case/risk tier, idempotency policy and result budget. Turn metadata (`CHAT_TOOL_METADATA`, `main`), `CORE_WORKER_TOOL_CONTRACTS` (`worker`), capability catalog entries and the role prompt tool lists are generated from it; runtime consistency tests verify registered names against `builtin-tools.ts` and `interaction/tools.ts`, and `assertToolAllowedForRole` rejects out-of-profile calls with `ERR_AUTH_FORBIDDEN`. Role profiles (ADR-0040/0047; the coordinator profile was deleted): **main** (15) = presentation/dispatch/inline-memory/plugin-management conversation tools (`delegate_worker` is worker-only; `manage_plugin` actions `list|inspect|request_install|set_enabled|remove|request_component_approval|revoke_component_approval|audit` return `ok|pending_confirmation|pending_approval|denied|validation_error` and never mutate plugin state directly — writes stage out-of-band `plugin_setup`/`plugin_component_approval` cards and ActionReceipts use `effect_kind: 'other'`; URL installs require HTTPS + pinned 64-hex sha256, conversation drafts default to minimal read-only scopes and reject `*`, built-in system plugins are protected, secrets never enter chat); **worker** (31) = workspace file/code/sandbox/browser/MCP tools (`read`, `read_library`, `read_skill`, `save_skill`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `git`, `github`, `workspace_checkpoint`, `workspace_restore`, `workspace_diff`, `shell`, `shell_job_*`, `package_install`, `run_tests`, `run_build`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `mcp_list_tools`, `update_plan`, `request_human_checkpoint`, `finish`) with no spawn/child-lifecycle/presentation/memory tools; **verifier** (4) = `read`, `read_library`, `glob`, `grep` only. `ask_user` is deleted (worker direct-card channel removed); `git_status`/`git_diff` are retired. `steer_worker` includes `resume`/`redo` for interrupted runs and its runtime input schema is parity-tested against `TOOL_REGISTRY`; ADR-0052 adds optional `acceptance_criteria`/`verification_brief` (`SteerBriefFieldsSchema`) for `action:'steer'` and returns `brief_version`/`acknowledged:false`/`pending:true`. `POST /api/runs/:id/steer` accepts the same fields and response fields; `GET /api/runs` includes `brief_version`/`brief_pending_ack`; `GET /api/runs/:id` includes `brief` (version/acked_version/pending_ack/latest_acked_at/revision_count/revisions) and `brief_revisions`; `SubagentHandoff.brief.brief_version` records the effective version. Migration `0028_run_brief_revisions.sql` adds `runs.brief_version` and `run_brief_revisions` (brief/criteria/route/ack snapshot); event types include `brief.acked`.
- **Workspace files**: `read(path, start_line?, end_line?)` (also returns deterministic whole-file `stats`: `chars`, `non_whitespace_chars`, `cjk_chars`, `words`, `lines`, `paragraphs`, so length/paragraph checks need no shell), `read_library(item_id, max_chars?)` (only path to Collection content: bounded text/metadata + source URI), `read_skill({ slug, activate? })`, `save_skill({ slug, name, description, instructions_md, allowed_tools?, egress_domains? })`, `write(path, content, artifact_title?, publish_to_collection?, expected_hash?, overwrite?, idempotency_key?)`, `edit(path, hunks[], expected_hash?, fuzzy?=false, idempotency_key?)`, `apply_patch(patch, dry_run?=false, expected_hashes?, idempotency_key?)`, `glob(pattern, scope)`, `grep(query, is_regex, scope, include?, exclude?, context_lines?, multiline?, case_sensitive?, max_hits?)`. Every path is strictly confined to the current task workspace (`tasks/<run-id>/`): cross-task `tasks/<other>`, `memory/`, `notes/`, `library/`, traversal/absolute paths and symlink/junction escapes are rejected for read and write. Shared `worker/file-ops.ts` supplies the read-hash guard, idempotency cache and atomic write/rollback for `write`/`edit`/`apply_patch`.
- **Git & snapshots**: unified `git({ action: 'status'|'diff'|'init'|'add'|'commit'|'branch'|'checkout'|'merge'|'log'|'show'|'worktree', path?, paths?, message?, staged?, branch?, ref?, limit?, worktree_path?, no_ff? })` replaces `git_status`/`git_diff`; read actions are bounded, mutations stay workspace-confined with safe argument validation and are recorded in the durable step audit. `github({ action: 'create_branch'|'create_pull_request'|'push_files', owner, repo, credential_handle, approval_id?, ... })` calls the typed GitHub host connector; every write requires an explicit high-risk `github` approval grant bound to `api.github.com`, which is authorized once through `ActionAuthorizer` and re-validated on each internal REST call by `HostHttpConnector.executeWithGrant` (Vault surrogate injection, SSRF guard, redaction and untrusted wrapping). `workspace_checkpoint({label})`, `workspace_restore({snapshot_id})`, `workspace_diff({snapshot_id})` use the lightweight snapshot store under `tasks/<run-id>/.snapshots/` and `workspace_snapshots` table (a pre-mutation snapshot is initialized before the first mutation). `apply_patch` accepts unified diffs (`---`/`+++`/`@@`) with workspace-relative paths only, read-hash guards, atomic multi-file write + rollback.
- **Execution/web**: every sandbox call authorizes via `ActionAuthorizer` (connector `sandbox`, use case `worker_shell_exec`, `worker_acceptance_check`, `worker_shell_job`, `worker_package_install`, `worker_external_agent`, `worker_mcp_stdio`) and sends a broker-signed HMAC-SHA256 `approval_token`; a model-supplied `approval_id` is only a receipt reference and never skips authorization. `shell(command, timeout_sec, approval_id?, idempotency_key?)` runs **only** through `sandbox-broker` (`AILORA_SANDBOX_BROKER_URL` + `AILORA_BROKER_SECRET`; shared `DEFAULT_SANDBOX_IMAGE` unless `AILORA_SANDBOX_IMAGE` overrides server config, broker allowlist is authoritative; no host shell fallback or per-command whitelist; no broker returns `{ ok:false, unavailable:true }` immediately without a failed `run_steps` row, side effect or approval card — fail-closed, ADR-0029). Persistent background jobs use `shell_job_start(command?, ttl_sec?)`, `shell_job_poll(job_id, tail_chars?)`, `shell_job_write(job_id, input_text)`, `shell_job_kill(job_id)`, `shell_job_list(active_only?)` with durable `sandbox_jobs` metadata; `package_install(manager?, workspace_path?, timeout_sec?, approval_id?)` uses the detected manager and controlled cache; `run_tests(filter?, workspace_path?, timeout_sec?, approval_id?)` and `run_build(workspace_path?, timeout_sec?, approval_id?)` return structured exit/output/timeout results. `web_fetch`, `web_search`, `browser` (actions `inspect_url|smoke_test_html|navigate|snapshot|click|type|scroll|screenshot|takeover|handback|close`; `smoke_test_html` uses `BrowserSessionManager.verifyHtml`), `mcp_call(server_name, tool_name, args, approval_id?, idempotency_key?)`, `mcp_list_tools(server_name)`. `web_fetch`/`web_search`/Turn `read_webpage` honor `approval_policy_v1.web_fetch`; when it is `ask` they return `{ ok:false, requires_confirmation:true }` before any HTTP call or `run_steps` row (ADR-0029). `worker_package_install` is excluded from own-workspace auto-allow and requires explicit approval or a deterministic package-identity capability grant (`package:<manager>:<name>@<digest16>`, ADR-0046); broker tokens remain bound to the workspace subdir.
- **Skills & external adapters**: `read_skill` re-vets custom bundles, loads the manifest and activates its scope; `save_skill` runs static vetting and persists manifest/registry atomically. While a custom skill is active, every tool call and outbound HTTP/search/browser egress must pass `assertSkillAuthorized(manifest, toolScope, egressDomain)` (`allowed_tools`/`egress_domains`, zero wildcards). External CLI adapters (`codex`/`claude_code`/`acp`) never spawn on the host: they execute `[binary, ...args]` via `sandbox-broker` with `worker_external_agent` authorization, scrubbed env, no network, workspace-only mount, artifact scan and acceptance derived from actual checks; missing binaries/broker/approval fail closed.
- **Coordination & child lifecycle (ADR-0047)**: `spawn_subagent` and the five child-lifecycle tools (`list_children`, `wait_subagent`, `collect_subagent`, `steer_subagent`, `cancel_subagent`) are deleted; there is no coordinator profile or new child-run tree. `main` dispatches workers directly with `delegate_worker` (`agent_role` accepts only `worker`; retired `coordinator` returns `ERR_VALIDATION`; standalone verifier dispatch is rejected). `update_plan(steps?, add_steps?, update_steps?, remove_steps?, advance_to?, complete_current?)` (steps may carry `depends_on`, `owner_run_id`, `artifact_refs`, `parallel_group`) and `finish(summary, deliverable_paths? (max 24), publish_boards? (max 8))` remain in the worker profile; `finish.wait_for_children` and singular `publish_board` are removed. The shared Turn/Task prompt also includes the seven-principle `AILORA_WORKING_CHARTER` from `@ailora/protocol` (ADR-0028: real goal, output-only delivery, living plan, verify with the right instrument, smallest sufficient change, externalized state for long/scheduled work, truthful reporting); `finish.summary` is a short natural note, never a report, and `delegate_worker` acceptance criteria are checks only — never instructions to append meta notes to deliverables.
- `edit` defaults to exact/line-level matching (Tier 2 tolerates trailing whitespace only); Tier 3 indentation-normalized and Tier 4 anchored matching require `fuzzy: true`, and the result includes `fuzzy_used` + unified `diff` preview.
- Side-effecting tools accept optional `idempotency_key`; otherwise a deterministic key is derived from run + tool + canonical arguments (plus `worker_workspace_version` for `shell`). Successful results cache under `run_context.tool_idem:<key>` and replay with `idempotent_replay: true`.
- Durable worker context keys (`run_context`): `worker_read_hashes` (path → SHA-256), `worker_loop_state` (`{round, step_index, updated_at}`), `worker_workspace_version` (`{version}`), `acceptance_result` (`{mode, passed, checks_run, checks[], note, recorded_at}`), `acceptance_feedback` (`{note, failed_checks?, attempt, recorded_at}`), `worker_rolling_summary` (rolling summary + deduped evidence index), `tool_idem:<key>`.
- Cross-round transcript & context compaction: `worker/run-state.ts` projects `run_steps` into a bounded `<tool_transcript>` message (`tool`, sanitized `input`, bounded `output`, optional `output_ref`); large outputs are spilled to `tasks/<run-id>/tool-outputs/`. `worker/context-compaction.ts` compacts completed steps into `worker_rolling_summary` and retrieves relevant file/step excerpts on later rounds/resume; `search-engine.ts` uses ripgrep when available with deterministic TypeScript fallback.
- **Browser verification**: `BrowserSessionManager.verifyHtml` (also exposed as `browser(action="smoke_test_html")` and used by `finish.publish_boards[]`) returns `{ ok, verifiable, errors, warnings, smoke_tested_in_browser }`. When the managed browser/sidecar/CDP is unavailable, a CSP-safe parseable self-contained app passes the deterministic static floor (`verifyInteractiveAppHtml`) and is deliverable with `smokeTestedInBrowser: false` plus an explicit warning; a browser that actually runs and reports errors still fails delivery (ADR-0037).
- Acceptance gate (ADR-0041/0042, Phase 2 implemented 2026-12-16): `RunWorker` runs the acceptance path as structured handoff → closed deterministic check catalog (fact-only, no LLM, read-only, runs before verifier; check failure maps `deliverable_defect`/`missing_artifact` into the decision table) → dispatcher repair (≤2 retries, `$0.50` cumulative cap ≤ run `max_cost_usd`, repair idempotency keys and task-level counters) → rerun check → graded read-only verifier only when `needsVerifier = hasExternalCommitment || hasComplexDeliverable` (`unavailable` never auto-passes and never overrides a failed check) → persisted `AcceptanceDecision` → `main` single acceptance/presentation turn. Recovered approval-gated tool failures do not fail the task; internal field names never enter stored/user-facing summaries. The legacy one-reopen flow, `deliverableExcerpts` hand-off, and the LLM semantic evaluation inside `WatchObserver.inspectAcceptance` are deleted. Review hardening (2026-12-16): expected manifest completeness (declared count + kind multiset) is validated before deterministic inspection for worker and coordinator runs (`artifact_missing:expected_N_got_M` / `missing_kind:...`); repair idempotency spans browser/persistent shell-job/plan/finish boundaries plus approval-resume via `run_context.active_attempt_idempotency_key`, and non-builtin external adapters skip auto-repair; the repair cost guard excludes already-existing concurrent sibling runs while counting the repaired target and new descendants; all verifier-visible artifact paths/titles/contents and mid-run repo-map/tool-transcript/library-cache/workspace-excerpt prefaces are wrapped in `<untrusted_artifact trust="untrusted-data">`, `read_library` enforces `verification_packet.artifacts[].library_item_id` scope, and opening/closing delimiter tags are escaped; route metrics are restricted to the trailing 7 days; final Phase 2 review hardening (2026-12-16) requires latest-per-subject verifier decisions (only `pass` satisfies; unsuperseded `needs_fix`/`reject` repairs/re-verifies or fails closed; completed/passed handoffs never carry failed verifier evidence), gives tool-dispatched verifier children structured runtime packets, parent-coordinator workspace access, untrusted-wrapped goal/criteria and fail-closed `read_library` scoping, forces interactive route flags for app-like tasks, requires the four-check web floor before the browser-smoke warning, gates Watch link checks behind `web_fetch`, parses verifier verdicts as strict JSON only, aligns handoff status/acceptance with main downgrades, and excludes pre-existing concurrent siblings from the repair cost guard; second Phase 2 review hardening (2026-12-16) invalidates verifier decisions created at/before any coordinator repair (only a fresh pass after the repair can satisfy; stale child passes are invalidated), preserves runtime `failure_class`/`internal_code` when main keeps a runtime degrade/ask_user, recomputes fail-closed fallback text after defense downgrades, trims `artifact_kind` before forcing interactive semantics, falls back from empty `artifact_kinds` to `artifact_kind`, and covers strict JSON-only verdict parsing plus real tool-dispatched needs_fix repair; the bounded built-in verifier gets one single-step JSON finalize turn to return the required compact JSON verdict when natural prose or the 12-call tool budget is reached (same frozen tool schema prefix retained with `toolChoice: 'none'` so provider prompt caching still hits, no further tool execution), and never stores generic fallback prose as a verdict; finalize/repair turns preserve the frozen prefix after the A16 cache diagnosis (verifier finalize had dropped `tools` and invalidated cached prefix, now fixed); `edit`/`apply_patch` on already-published files update the same Collection item in place via `publishLibraryItem` source-path upsert and return `published_library_item_id`, removing the prompt-driven whole-file rewrite that inflated A03's round count and uncached tail; OpenAI-compatible provider replay drops historical assistant reasoning parts so long CoT does not depend on partial provider generation caching (other protocols keep their own reasoning/signature semantics; persisted conversations stay intact), oversized historical tool-call payloads (>16k chars, e.g. full HTML writes) are deterministically compacted to a short no-reread placeholder in later provider steps while normal 8–12KB source/document writes keep byte-identical raw arguments, keeping the uncached suffix small even when a provider misses cached generated output/tool-call payloads; verifier tool previews are capped at 2400 chars and the verifier prompt directs 3–6 focused calls with literal greps (`max_hits` ≤20), small non-overlapping read ranges (≤80 lines), and immediate verdict once evidence is sufficient; repair attempts reload the persisted prior attempt conversation from `run_context.worker_conversation_v1` and append acceptance feedback to reuse cached prefixes and existing file context; `delegate_worker` schema description clarifies `code_patch` is only for unified diff/patch files while source-code files use `plain_text_document`.

### 1.2 Agent Boundary & Delivery Contracts (ADR-0040/0041/0042/0043 — frozen 2026-12-16; Phases 1–5 implemented 2026-12-17)

**Roles, profiles, and depth (Phase 1 implemented; amended by ADR-0047 to two layers).** `AgentRoleSchema = z.enum(['main', 'worker', 'verifier'])`; `AgentToolProfileSchema` uses the same three values; `SubagentRoleSchema` covers `worker|verifier` for Runs (`runs.agent_role`, migration `0016`, default `worker`; legacy `coordinator` DB rows remain readable only). `MAX_SUBAGENT_DEPTH = 1` (main=0; main children=1; nested dispatch rejected). Allowed dispatch edges are `main→worker|verifier`, `worker/verifier→none` (`SUBAGENT_DISPATCH_MATRIX`, `SubagentDispatchSchema`, `assertSubagentDispatchAllowed`). Depth is enforced at protocol validation (`SubagentDispatchSchema`/`assertSubagentDispatchAllowed`), tool authorization (role profile via `assertToolAllowedForRole`; `delegate_worker` re-checks `assertSubagentDispatchAllowed`), and run creation (`RunStore.spawnRun` via `resolveRunDispatch`, persisting `parent_run_id` + `agent_role` atomically). Built-in fixed flows (`mode='sop'`) are root worker runs only: `SpawnRunCommandSchema`/`RunStore.spawnRun` reject `verifier` or child runs + SOP, and `RunWorker` fails closed defensively before executing a fixed flow; legacy coordinator runs are marked `interrupted` with `legacy_role_retired` and never executed. Verifier runs never post user bubbles/cards on completion or failure paths. Legacy child and non-worker runs fail closed on approval interruptions without creating approval cards and never project user-visible live browser cards (only root worker runs keep the transitional approval/browser cards). Presentation tools exist only in `main`; dispatch exists only in `main` via `delegate_worker`; `worker` has no spawn/child lifecycle, no memory/preference writes, and no presentation/user-card tools (`ask_user` and the worker `emitInteractionCard` bridge are deleted); `verifier` has the closed read-only allowlist `read`/`read_library`/`glob`/`grep` with no write/exec/external/payment/spawn/finish tools and no user talk. `main` is the sole presentation exit; zero non-main bubbles/cards is asserted in E2E. Main `delegate_worker` accepts only `worker` and rejects retired `coordinator`/standalone root verifier dispatch with `ERR_VALIDATION` (verifiers are created by the acceptance pipeline as root runs against a subject manifest); verifier rows remain hidden from live snapshots, `inspect_worker`, `steer_worker`, goal/routine activity, and `GET /api/runs/:id` (404). `subagent_handoffs.role` accepts legacy `coordinator` on read and normalizes it to `worker` without rewriting stored JSON. **Phase 2 implemented (2026-12-16):** structured `SubagentHandoff` persistence (migration `0017`; canonicalized to `subagent_handoffs` in migration `0019`, legacy `run_handoffs` archived in `0021`, `blocked_needs_user`/`failure_class`), server-derived `RouteDecision` + `needsVerifier` routing, deterministic check catalog → repair caps → bounded read-only verifier (`verification_decisions`) → `AcceptanceDecision` (`acceptance_decisions`, `task_acceptance_state`) pipeline, acceptance ownership (coordinator later retired by ADR-0047), and SOP reminder migration through `main`'s presentation exit. Migration `0017_handoff_verification_acceptance.sql` adds `runs.verification_route`/route fields, structured handoff storage, and the verification/acceptance/task-state tables. Child/non-worker approval interruptions remain internal fail-closed without user cards. Deterministic checks and steward/Attention/WATCH are not subagents (steward/Attention/WATCH write state/queues/candidates/audits only, no user messages, no subagent instructions).

**Phase 5 implemented (2026-12-17; ADR-0043):** startup `runStartupRecovery` scans unfinished runs in one `BEGIN IMMEDIATE` transaction immediately after the compat cutover, marking `queued`/`running`/`awaiting_approval`/`paused` rows `interrupted` with `recovery_state_json` (`previous_status`, `reason` = `startup_restart|legacy_upgrade|redo_requested`, `legacy_protocol`, `interrupted_at`, optional resume/redo fields); it interrupts running steps (`ERR_RUN_INTERRUPTED`), fails active streams (`ERR_SERVER_RESTART`), closes open browser sessions (`end_reason='restart'`), preserves checkpoints/artifacts/handoffs/workspaces, appends `run.updated` events and `run.interrupted` audits, is idempotent, never calls an LLM and never auto-resumes. `resumeInterruptedRun` moves `interrupted → running` with `resume_pending`, records `resumed_at`, optionally queues a steer instruction, and cascade-resumes interrupted descendants; `redoInterruptedRun` spawns a fresh `queued` run under the new protocol copying intent/criteria/scope/lineage, sets the new run `redo_of_run_id`, and cancels the interrupted source (`redone_as_run_id`, interrupted descendants `parent_redo_requested`). Both are exposed through `POST /api/runs/:id/resume` (`{mode?: "resume"|"redo", instruction?}`) and `steer_worker action="resume"|"redo"`; approving/denying an approval linked to an interrupted run marks it `resumed_at` or cancelled. Progress states `working|checking|awaiting_user|needs_attention|idle` are implemented (`ProgressStateSchema`, strict `progress.state` WS frame, `ThreadProgressCoordinator` priority/dwell/settled behavior) and pushed to the web client, which renders localized system chrome with `data-progress`; no subagent prose participates.

**Numeric contract constants (frozen; configuration schema + tests):**

| Constant | Value |
| :--- | :--- |
| `MAX_SUBAGENT_DEPTH` | `1` |
| `MAX_AUTO_ACCEPTANCE_RETRIES` | `2` (retry `attempt` starts at 0; `max_attempts=2`; task-level cumulative, persisted) |
| `MAX_RETRY_COST_USD` | `0.50` (also `<= run.max_cost_usd`; task-level cumulative, persisted) |
| `WORKER_FAILURE_RETRY_MAX` | `1` (silent retry once for `worker_failed` only, not `missing_artifact`; separate from acceptance repair counter; persisted) |
| `VERIFIER_TIMEOUT_MS` | `90_000` |
| `VERIFIER_MAX_TOOL_CALLS` | `12` |
| `VERIFIER_MAX_OUTPUT_TOKENS` | `1200` |
| `MAIN_SIMPLE_PRESENTATION_TIMEOUT_MS` | `30_000` |
| `MAIN_SIMPLE_PRESENTATION_MAX_OUTPUT_TOKENS` | `300` |
| `MAIN_ACCEPTANCE_TIMEOUT_MS` | `60_000` |
| `MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS` | `600` |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `30_000` |
| `WORKER_STALL_TIMEOUT_MS` | `120_000` |
| Restart scan | immediate on startup; unfinished Runs marked `interrupted` with artifacts/handoff preserved |
| Legacy compatibility | release N read-only data adapter; release N+1 deletes all adapters/old field reads/old compat tests |
| `CHECK_CATALOG_VERSION` | `2026-12-17.v1` |
| `ROUTE_MAPPING_VERSION` | `2026-12-17.v1` (legacy `2026-12-16.v1` rows readable) |

**Structured handoff (`SubagentHandoff`, ADR-0041):**

```ts
type VerificationRoute = 'none' | 'check_only' | 'check_plus_verifier' | 'external_commitment' | 'human_checkpoint';

interface SubagentHandoff {
  handoff_id: string;
  run_id: string;
  parent_run_id?: string;
  role: 'worker'; // legacy rows storing 'coordinator' normalize to 'worker' on read
  status: 'completed' | 'failed' | 'blocked_needs_user' | 'partial';
  brief: {
    goal: string;
    constraints: string[];
    expected_deliverables: string[];
    acceptance_criteria: string[];
    workspace_ref: string;
    verification_route: VerificationRoute; // server-derived/validated, never worker-set
    trigger_reasons: string[]; // closed RouteReasonCode values
  };
  artifacts: Array<{
    artifact_id: string;
    title: string;
    kind: string;
    library_item_id?: string;
    board_id?: string;
    path_ref?: string;
    mime_type?: string;
    sha256?: string;
    bytes?: number;
  }>;
  acceptance_evidence: Array<{
    check_id: string;
    kind: 'deterministic' | 'sandbox' | 'browser' | 'static' | 'verifier';
    status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
    summary_ref: string;
    evidence_ref?: string;
    warning_code?: string;
  }>;
  failure?: {
    failure_class:
      | 'deliverable_defect'
      | 'missing_artifact'
      | 'worker_failed'
      | 'needs_user_decision'
      | 'approval_required'
      | 'verifier_unavailable'
      | 'billing_quota'
      | 'transient_provider';
    internal_code?: string;
    user_safe_summary_key: string;
    retryable: boolean;
    next_action_hint?: 'repair' | 'retry' | 'degrade' | 'ask_user' | 'pause_for_billing';
  };
  unresolved: string[];
  retry: { attempt: number; max_attempts: number; cost_usd: number; idempotency_keys: string[] };
  resume_state: {
    completed_steps: Array<{ step_id: string; summary: string; evidence_ref?: string }>;
    current_step?: string;
    resume_token?: string;
    artifacts_so_far: string[];
  };
  verification_refs?: string[];
  internal_report_ref?: string;
  presentation_context: {
    title: string;
    deliverable_titles: string[];
    has_deliverables: boolean;
    is_interactive_app: boolean;
    user_safe_notes: string[];
  };
}
```

Closed `RouteReasonCode` values: `no_deliverable_no_external_commitment`, `external_commitment`, `single_allowlisted_artifact_all_criteria_mapped`, `semantic_criteria`, `interactive_semantics`, `user_intent_alignment`, `multi_artifact`, `cross_artifact_consistency`, `external_fact_check`, `dynamic_content`, `artifact_kind_not_allowlisted`, `missing_field`, `unknown_artifact_kind`, `incomplete_manifest`, `unmapped_criterion`. `internal_code`, raw errors, tool names, paths, and stack traces never enter `presentation_context`; deterministic-check failures classify as `deliverable_defect` (missing artifact as `missing_artifact`), never a `check_failed` class.

**Verification and route contracts (ADR-0041):**

```ts
interface VerificationDecision {
  verification_id: string;
  run_id: string;
  handoff_id: string;
  verdict: 'pass' | 'needs_fix' | 'reject' | 'unavailable';
  reasons: string[];
  evidence_refs: string[];
  required_changes: string[];
  checked_at: string;
  verifier_profile: string;
}

interface RouteDecision {
  route: VerificationRoute;
  matched_rule_id:
    | 'R-NONE-01'
    | 'R-EXT-01'
    | 'R-SIMPLE-01'
    | 'R-COMPLEX-01'
    | 'R-COMPLEX-02'
    | 'R-COMPLEX-FC-01'
    | 'R-HUMAN-01';
  artifact_kind?: string;
  criterion_check_ids: string[];
  reason_codes: string[];
  mapping_version: string; // '2026-12-17.v1' (legacy '2026-12-16.v1' rows readable)
  human_checkpoint_required: boolean; // default false for legacy rows
  human_checkpoint_reasons: string[]; // closed: declared_human_criteria | human_only_artifact_kind | declared_checkpoint
}

interface CheckCriterion {
  check_id: string; // must exist in the ADR-0042 closed catalog
  params?: Record<string, unknown>;
}
```

- **Frozen trigger predicate:** `needsVerifier = hasExternalCommitment || hasComplexDeliverable` (OR). `check_only` = exactly 1 artifact in `CHECK_ONLY_ARTIFACT_KINDS` + every acceptance criterion a closed `check_id` structured predicate + no external commitment → deterministic checks pass → single `main` presentation turn (30s / 300 output tokens), **zero verifier calls**. No deliverable / chat / Q&A / reminders → no verifier. Unknown/unprovable simplicity fails closed to `check_plus_verifier`; `external_commitment` is never `check_only`.
- **Closed route mapping table:** `R-NONE-01` (no deliverable + no external commitment, even with acceptance text) → `none`; `R-EXT-01` (`external_commitment=true`) → `external_commitment` (declared human criteria/checkpoints add `human_checkpoint_required=true`); `R-SIMPLE-01` (single whitelisted kind + all criteria mapped to closed check_ids + no external commitment + no human signal) → `check_only`; `R-COMPLEX-01` (single deliverable with semantic/free-text/accuracy/interactive/user-intent criterion; natural-language semantic criteria map here; a declared human signal with semantic criteria stays here with `human_checkpoint_required=true`) → `check_plus_verifier`; `R-COMPLEX-02` (multi-artifact, cross-artifact consistency, external fact check, dynamic content, known/declared artifact kind not in the check_only whitelist; human signals add `human_checkpoint_required=true`) → `check_plus_verifier`; `R-COMPLEX-FC-01` (structured brief defect: missing required field, unknown/undeclared artifact kind, incomplete manifest, or a declared structured criterion with missing/invalid/unknown check_id) → `check_plus_verifier` fail-closed; `R-HUMAN-01` (ADR-0051: structured human criteria/required `human_checkpoints`/human-only artifact kind with no machine semantic/flags complexity, or all artifacts human-only with no complex flags) → `human_checkpoint` (deterministic floor → human delivery checkpoint, zero verifier). Rule matching order is fixed and first-match-wins: `R-EXT-01` → `R-NONE-01` → `R-SIMPLE-01` → `R-COMPLEX-FC-01` → `R-HUMAN-01` → `R-COMPLEX-02` → `R-COMPLEX-01`, giving a unique `matched_rule_id`. Human routing reads only structured brief fields (`human_judgment_criteria`, `human_checkpoints`) and artifact kinds, never keywords. The server re-derives and validates `RouteDecision` from the structured brief; mismatches take the stricter side; it is persisted by `matched_rule_id`/`reason_codes`/`mapping_version`/human flags.
- **7-day observation & evolution:** first-release continuous 7-day metrics by rule/reason/version, `R-COMPLEX-FC-01` share, simple/complex latency & cost, main/verifier tokens; weekly read-only sample review of ≥20 complex routes (all if fewer); confirmed complex-misclassification rate **>20%** in the 7-day window requires an ADR to evaluate expanding the mapping table/whitelist; expansion adds examples, `check_id` mappings, regression tests, and bumps `mapping_version`; no runtime auto-tuning, model overrides, or silent complex→simple downgrade.
- **Failure decision table:** `deliverable_defect`/`missing_artifact` → worker repair (≤2 retries, `$0.50` cap ≤ run `max_cost_usd`, idempotency keys, rerun checks, re-verify); `worker_failed` → silent retry once (`WORKER_FAILURE_RETRY_MAX=1`) or degrade; `needs_user_decision`/`approval_required` → stop, `main` presents card/slip; `verifier_unavailable` → verdict `unavailable`, explicit user notice, **never auto-pass**; `billing_quota` → pause subagent, persist state, tell user, resume after recharge; `transient_provider` → gateway failover with malformed output blocked at projection boundary.
- **Main acceptance/presentation:** `check_only` single presentation turn; complex/external `check_plus_verifier`/`external_commitment` runs verifier then one combined controlled `main` acceptance/presentation turn (60s / 600 output tokens) with `AcceptanceDecision` action union `deliver | repair | retry | degrade | ask_user | pause_billing | report_verifier_unavailable`. Inputs are structured decision + `presentation_context` + verified artifact/ledger facts; raw worker/SOP report is never user copy; cards/attachments come from the ledger/manifest. `composeAiloraRunReply`/`composeAiloraSuccessReply`/`composeAiloraFailureReply` free-text rewriters were deleted in Phase 2 (2026-12-16); `sop.reminder.deliver` no longer direct-posts (internal candidate/handoff via `main` exit, still exempt from silence/budget, no verifier, audited/deduped). Structured verification reasons/required_changes in the main payload are scrubbed of check/warning/error identifiers (`web.*`/`doc.*`/`data.*`/`image.*`/`pdf.*`/`media.*`/`human.*`, `WARN_*`, `ERR_*`, internal run/lib/task paths) before model presentation; `[NO_REPLY]` silence is only honored for routine no-deliverable/no-artifact `route='none'` runs and never suppresses ordinary run outcomes.

**Action receipts & dual-mode streaming (ADR-0041, Phase 3):**

```ts
interface ActionReceipt {
  receipt_id: string; // runtime-generated, unforgeable
  turn_id: string;
  thread_id: string;
  tool_name: string;
  tool_call_id: string;
  status: 'ok' | 'failed' | 'awaiting_approval';
  effect_kind:
    | 'preference_updated'
    | 'companion_renamed'
    | 'memory_tidied'
    | 'personality_proposed'
    | 'commitment_set'
    | 'watch_updated'
    | 'task_delegated'
    | 'run_reply_ready'
    | 'other';
  target_ref?: string;
  safe_summary_key: string;
  run_id?: string;
  created_at: string;
}

interface MainTurnResponse {
  // Claims-first property order is part of the streaming contract.
  action_claims: Array<{ receipt_id: string; claim_kind: ActionReceipt['effect_kind'] }>;
  reply_text: string;
}
```

- Implemented (Phase 3, 2026-12-17): `packages/protocol/src/action-receipts.ts` exports strict `ActionReceiptSchema`, `MainTurnActionClaimSchema`, and `MainTurnResponseSchema` (both `action_claims` and `reply_text` required, no defaults, claims-first property order so OpenAI strict structured-output schemas are valid; generation validated via gateway `Output.object`); migration `0018_action_receipts.sql` adds STRICT `action_receipts` with closed status/effect-kind checks and turn/thread indexes. `interaction/action-receipts.ts` wraps main-profile non-read-only tools so only actual same-turn executions create runtime receipts (status `ok|failed|awaiting_approval`, effect kind, `target_ref`, internal `safe_summary_key`, optional `run_id`) and expose the unforgeable metadata in tool results. `interaction/receipt-invariants.ts` validates receipt existence/ownership/status/kind, builds one structured correction retry, renders confirmation/failure/pending copy from `safe_summary_key` only, and provides a safe runtime fallback. Same-turn receipt existence/ownership/status must match; `failed`/`awaiting_approval` never support success claims; no receipt ⇒ no structured action claim (the prompt+structured-output contract instructs against free-text execution assertions, while runtime validation for wording is deliberately structural — claims/schema/ownership/status, no Chinese sentence regex — and such prose cannot create confirmations/cards). Pure chat/no side-effect tool turns stream only after the claims-first empty-claim prefix (`{"action_claims":[],"reply_text":...}`) is structurally closed, then extract partial `reply_text` and emit zero-buffer (reply-first, non-empty-claim, or non-compliant envelopes fail closed to full buffering; no waiting for the full envelope or all validation, though JSON-envelope framing is necessarily parsed before the first reply token); when the final validated reply differs from what was streamed, the runtime appends only the suffix after the longest suffix/prefix overlap (or a new-paragraph correction/fallback) and persists exactly the emitted text; action turns (detected by actual runtime side-effect tool event at tool-start/execution, never user-sentence regex) buffer `reply_text`/`action_claims`/confirmation until tool result + receipt validation. `chat.delta.replace` is absent from `WsServerFrameSchema`, web core `StreamChunk`, and the web multiplexer; never sent. `turn-validator.ts` (`CLAIM_PATTERNS`/`findUnbackedCompletionClaims`/`repairUnbackedClaims`) was deleted; only receipt-reference invariants remain — no renamed sentence guesser.

**Deterministic check catalog (ADR-0042, Phase 2):** `WatchObserver.inspectAcceptance` is read-only/fact-only/no-LLM, report-only (no repair/retry/suppression/artifact mutation), runs before verifier; verifier cannot override a failed check. Statuses `passed | failed | unavailable | not_applicable` (no `skipped`). Closed `check_id` catalog: web_app (`web.file_exists_readable`, `web.size_within_limit`, `web.syntax_parse`, `web.static_self_contained_csp`, `web.browser_render_smoke`), document (`doc.file_exists`, `doc.non_empty`, `doc.encoding_format_parseable`, `doc.links_reachable`), data_result (`data.parse_ok`, `data.schema_valid`, `data.required_fields_types`, `data.value_ranges_constraints`), image (`image.file_exists_readable`, `image.size_within_limit`, `image.signature_valid`, `image.dimensions_parseable`), pdf (`pdf.file_exists_readable`, `pdf.size_within_limit`, `pdf.header_valid`, `pdf.basic_structure`), media (`media.file_exists_readable`, `media.size_within_limit`, `media.magic_matches`, `media.container_duration_parseable`). `CHECK_ONLY_ARTIFACT_KINDS = ['static_html','markdown_document','plain_text_document','json_data','csv_data']` (media/PDF/image kinds are known but not check_only; they route through deterministic floor checks then a human delivery checkpoint per ADR-0051). New binary checks read raw buffers (never UTF-8), enforce closed parameter contracts, report `unavailable` rather than guessing for encrypted/object-stream PDFs or unreliable durations, and reject explicit family criteria for kinds with no allowed checks. `web.browser_render_smoke` unavailable without sidecar records `WARN_BROWSER_SMOKE_UNAVAILABLE` + `smokeTestedInBrowser:false`, and only passes eligibility via the explicit ADR-0037 static floor (never rewritten to `passed`); real browser errors/throws fail closed; other unavailable checks never silently pass. New checks require an ADR-0042 amendment with fact/why-machine-decidable/failure class/examples/regression tests and version bump. `CheckCriterionSchema` validates `params` via the closed contract (`data.schema_valid` requires a non-empty object `schema`; `data.required_fields_types` requires `required_fields`/`fields` with valid JSON-schema-style types; `data.value_ranges_constraints` requires valid numeric range bounds or constraints); missing/malformed params make criteria invalid so routing fails closed (`R-COMPLEX-FC-01`) and the catalog returns failed `invalid_check_criteria`.

**Text projection (Phase 4 implemented 2026-12-17; legacy read adapter deleted in release N+1) & progress states (Phase 5 implemented 2026-12-17):** `llm/projection.ts` is the single canonical model-text projection boundary across stream/generate/persist/read (chunk boundaries, UTF-16 surrogates, U+FFFD replacement noise, DSML/raw special tokens/summary wrappers/XML tool wrappers/leaked reasoning markup, whitespace); model-generated plan/step write paths (`update_plan`, worker `run_steps` and direct-turn footprint names/details) project before persistence, while `interaction/reply-projection.ts` layers display-only timestamp stripping. Release N+1 deleted `interaction/message-projection.ts` and the legacy `preserve_replacement_char` marker; U+FFFD is stripped as relay noise unless the request explicitly mentions it. `llm/text-hygiene.ts` and `interaction/reply-hygiene.ts` were deleted; business-layer `stripModelControlMarkup` calls were converged; `containsInternalFailureLeak` remains a last-resort fail-closed guard only, narrowed to identifiers/error codes/paths/tool names so ordinary product vocabulary is not rejected. **Five progress states (ADR-0041 §10–11):** runtime-event-driven `working` (dispatch/worker/repair/retry without failure flash), `checking` (deterministic check/verifier), `awaiting_user` (decision/approval slip), `needs_attention` (billing pause/verifier unavailable/run failure/user action needed; explicit `main` text), `idle` (delivered/cancelled/chat); published through strict `progress.state` WS frames and `ThreadProgressCoordinator` (priority, immediate upgrades, 220ms downgrade dwell, dedupe, root-only attention, settled attention), consumed by web `data-progress` chrome with localized captions and no subagent copy.

**Legacy compatibility window (ADR-0043, release N+1 implemented 2026-12-17):** no behavior fallback for new Runs and no legacy protocol switch. `compat-release.json` is at stage `N+1` with `legacy_adapters: []`; `pnpm verify` enforces 7 deletion targets and 12 retired patterns outside the one-time migration allowlist (`compat-cutover-migration.ts`, `compat-cutover.test.ts`, `scripts/compat-cutover.mjs`, `apps/server/src/db/migrations/`). Release N+1 renamed `run_handoffs` to the archive-only `legacy_run_handoffs_archive` (migration `0021`), uses canonical `subagent_handoffs` exclusively, and closed audit item B5: no live `run_handoffs` table, no dual write/read, no runtime legacy adapter, no old-field fallback. Upgraded unfinished legacy Runs are marked `interrupted` with artifacts/handoff retained read-only and handled by `main` via `resume`/`redo`.

### 1.3 Step Execution & Interrupt Contract (`Capabilities → Orchestrator`)
```typescript
export interface StepExecutionResult {
  step_id: string;
  attempt: number;
  status: 'succeeded' | 'failed' | 'interrupted';
  summary: string;                // Max 500 chars; full summary lives in the run record/handoff
  outputs: Record<string, unknown>;
  artifacts: Array<{
    relative_path: string;        // Within tasks/<run-id>/
    kind: 'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
    mime_type: string;
    bytes: number;
    title: string;
  }>;
  error?: {
    code: string;                 // Typed AiloraError code
    retryable: boolean;
    message: string;
  };
  interrupt?: InterruptSpec;
}

export interface InterruptSpec {
  awaiting: 'approval' | 'choice' | 'browser_takeover' | 'clarification';
  expires_at: string | null;
  approval_request?: {
    connector: string;
    destination: string;
    use_case: string;
    impact_summary: string;       // Plain human summary: What + Impact + Cost
    script_preview?: string;      // Collapsed behind "查看脚本"
    risk_tier: 'low' | 'medium' | 'high';
    allowed_scopes: Array<'once' | 'run' | 'always'>; // 'high' risk strictly enforces ['once'] only
  };
  choice_request?: {
    multi: boolean;
    prompt: string;
    options: Array<{ id: string; label: string; meta?: string }>;
  };
}
```

---

## 2. Durable Run State Machine

```text
                 ┌──────────────────────────┐
                 │          queued          │
                 └────────────┬─────────────┘
                              │ lease acquired
                              ▼
     ┌──────────►┌──────────────────────────┐◄───────────┐
     │           │         running          │            │
     │ resume    └─┬──────────┬───────────┬─┘            │ bounded retry
     │             │          │           │              │ (exp backoff)
     │    interrupt│          │done       │fail/timeout  │
     │             ▼          │           ▼              │
     │  ┌──────────────────┐  │  ┌───────────────────┐   │
     │  │awaiting_approval │  │  │  failed /         ├───┘
     │  │  (or choice)     │  │  │  escalated        │
     │  └─────────┬────────┘  │  └───────────────────┘
     │            │           │
     └────────────┘           ▼
     (approved / selected)  ┌───────────┐
           │                │ completed │
           │ denied/expired └───────────┘
           ▼
     ┌───────────┐
     │ cancelled │  (or paused for v1.1 checkpoint fork)
     └───────────┘
```

### Mandatory Transition & UI Compression Rules
0. **Interrupted Recovery (ADR-0041, Phase 5)**: `queued`/`running`/`awaiting_approval`/`paused` may transition to `interrupted` (startup recovery sweep or explicit interruption); `interrupted` may transition only to `running` (main `resume`) or `cancelled` (main `redo`/cancel). `recovery_state_json` records previous status, reason, legacy flag, and redo/resume lineage; artifacts, checkpoints and handoffs are never deleted by recovery.
1. **Atomic Persistence**: Every state transition executes inside `BEGIN IMMEDIATE` alongside `run_checkpoints` and `event_log` inserts.
2. **Circuit Breaker**: Reopening an incident `(run_id, category, fingerprint)` **3 times** transitions the Run to `escalated` and informs the user concisely.
3. **Card Resolution & Expiry (Ephemeral Chat Slips → Request Ledger)**:
   - Deciding an `ApprovalCard` or `ChoiceCard` (single-select, multi-select, or theme confirmation) emits `card.updated` (`state = 'resolved'`), **smoothly dismisses the slip from the main conversation stream**, and leaves only Ailora & User dialogue bubbles in `#chatScroll`. Resolved approvals persist in the **`请示`** ledger inside the Left Companion Panel (`requestLedger`).
   - If TTL expires, `approval.status = 'expired'` removes the stale slip from the active main conversation stream and files it under **`请示`** (`已过期`); clicking an expired item there triggers `POST /api/cards/:id/interact`, waking Ailora to explain and cleanly issue a fresh pending slip into chat—never executing stale grants.

---

## 3. Client ↔ Brain Wire Protocol & `event_log` Sync

Authentication is enforced according to client surface trust boundaries (never passing raw tokens in URL query strings):
- **Web / PWA**: Authenticated via **`HttpOnly; Secure; SameSite=Strict` session cookie** paired with strict `Origin` header validation on all mutating routes (`POST` / `PATCH` / `DELETE`) and cookie-authenticated WebSocket upgrades. Raw bearer tokens NEVER touch `localStorage`.
- **Native Mobile / Desktop / CLI**: Authenticated via `Authorization: Bearer <device_token>` stored in OS hardware-backed storage (`expo-secure-store` / OS Keychain).
- **WebSocket (`GET /ws?since_seq=N`)**: Accepts Web session cookie, native `Authorization: Bearer` header, or a single-use 30-second opaque ticket minted via `POST /api/ws-ticket` (never raw `?token=...` query parameters).

### 3.1 REST Endpoints (MVP)

| Group | Endpoints | Notes |
| :--- | :--- | :--- |
| **Health & Focus** | `GET /healthz`<br>`GET /api/attention/capsule`<br>`PATCH /api/focus-mode` | Attention Capsule returns active approvals, unread Digests, unreviewed Sparks; Focus Mode toggles `deep_focus \| work \| life \| quiet` |
| **Pairing, Tickets & Devices** | `POST /api/pairing/invites` · `POST /api/pairing/redeem`<br>`POST /api/ws-ticket`<br>`GET /api/devices` · `DELETE /api/devices/:id` | Server persists only `SHA-256(device_token)`; `ws-ticket` issues single-use 30s WebSocket upgrade ticket. Invite links are `/?pair=<invite_id>&secret=<one_time_secret>`; the web client also accepts `pair_id` / `pair_secret` (and hash params), prefills the new-device HERO, and clears the URL after `redeem` succeeds. `GET /api/devices` returns active paired devices with platform and last-seen timestamps for the Settings device manager. |
| **Threads, Sparks & Chat** | `GET /api/threads` · `POST /api/threads` (`kind='branch'`) · `PATCH /api/threads/:id` · `DELETE /api/threads/:id`<br>`GET /api/threads/:id/messages` · `POST /api/threads/:id/messages`<br>`POST /api/threads/:id/stop`<br>`GET /api/sparks` · `POST /api/sparks` · `PATCH /api/sparks/:id` | Main thread cannot be deleted; branches anchor to optional `parent_message_id`; `client_mutation_id` enforces Outbox idempotency; `/stop` explicitly halts active Direct Turn streams |
| **Approvals & Cards** | `POST /api/approvals/:id/decide`<br>`POST /api/cards/:id/interact`<br>`GET /api/requests` · `GET /api/requests/:id` | Out-of-band approval gateway; expired card clicks re-trigger dialogue. `/api/requests` unifies approvals, structured/legacy cards, and pending personality proposals for the **`请示`** ledger (proposal cards are listed once as the proposal, not duplicated); `/api/requests/:id` returns the clean detail (questions/options/answers, decided time, expiry, approval scope/risk, linked task/run, proposal diff) and resolves proposal ids, card ids, or card message ids. `proposal` slips dismiss on decision and sync their card/message status; `POST /api/cards/:id/resolve` rejects `proposal` cards (400)—decisions still go only through the authenticated out-of-band `POST /api/identity/proposals/:id/decide`. Approval decisions accept at most one of `remember_scope`, `remember_for_routine`, or `remember_browser_session`; high-risk approvals reject all remember flags and non-delegable red lines reject grants. |
| **Runs, Home, Boards & Mind** | `GET /api/runs` · `GET /api/runs/:id` · `POST /api/runs/:id/stop` · `POST /api/runs/:id/steer` · `POST /api/runs/:id/pause` · `POST /api/runs/:id/resume`<br>`GET /api/goals` · `GET /api/goals/:id/detail` · `GET /api/goals/:id/delete-impact` · `POST /api/goals` · `PATCH /api/goals/:id` · `DELETE /api/goals/:id`<br>`GET /api/routines` · `POST /api/routines` · `PATCH /api/routines/:id` (`goal_id: string\|null` bind/detach/migrate; closed goals reject bindings and re-enable `409`)<br>`GET /api/boards` · `POST /api/boards` · `PATCH /api/boards/:id` · `DELETE /api/boards/:id` · `POST /api/boards/:id/restore`<br>`GET /api/library` · `GET /api/library/:id/raw` · `GET /api/library/:id/preview` · `GET /api/library/trash` · `POST /api/library/:id/restore` · `POST /api/library/trash/empty` · `POST /api/library/bulk` · `DELETE /api/library/:id` (soft; `?permanent=true` for hard delete)<br>`GET /api/fs/tree` · `GET /api/fs/read` · `GET /api/fs/raw` | `/boards` manages custom apps pinned to the ribbon (`pinned_to_rail`, `sort_order`) and archived into **`收藏`**; soft-deleted boards/library items enter the 30-day **`回收站`**, and `GET /api/library/trash` returns `library_items` (plus a legacy `items` alias) and `boards` with remaining days; `/api/library/bulk` applies `trash\|restore\|permanent_delete` to up to 100 `board_ids` + 100 `library_item_ids` with per-id outcomes and the same event semantics as single-item routes (ADR-0035); `/api/runs/:id/pause` pauses a queued/running run at its checkpoint (`queued -> paused` allowed) and `/api/runs/:id/resume` resumes a paused run with `lease_owner='resume_pending'` and triggers the drain (ADR-0035), or handles `interrupted` runs with `{mode:"resume"|"redo", instruction?}` returning `{ok, run, source_run_id, mode}` (ADR-0043 Phase 5); `/api/runs` list items include `has_plan`, `plan` summary, and worker attribution; `/api/runs/:id` returns `footprint` / `plan_projection` (plan steps + expandable evidence + child worker groups) plus read-only `watch_findings`/`watch_signals`, `recovery_state` and top-level `handoff`; `GET /api/goals/:id/detail` returns derived `current_state` (provenance source `run\|routine\|output\|goal\|attention\|handoff`), `events` (separate goal/routine event timeline including historical routine events), `activity` (runs/deliverables/boards), linked routines (including lifecycle-closed rows with `closed_by_goal:true`), and subgoals (one level only); goal done/archive hides linked routines keeping the binding and delete permanently deletes them (ADR-0048), closed goals reject new bindings (`400`/`409`), and PATCH `/api/routines/:id` `{goal_id: string|null}` binds/detaches/migrates one routine; `GET /api/goals/:id/delete-impact` previews deletion; `/runs/:id/stop` explicitly cancels a Run (never triggered by socket drop). `GET /api/messages/:id/receipt` returns cited claims and provenance from `messages.cited_claim_ids_json`. |
| **Browser, Capabilities, Policies & System** | `GET/POST /api/browser/sessions` · `GET /api/browser/sessions/:id` · `/events` · `POST /actions` · `/takeover` · `/handback` · `/stop` · `GET /screenshot`<br>`POST /api/browser/bridge/pair` · `GET /api/browser/bridge/status` · `POST /api/browser/bridge/tokens/:id/revoke` · WS `/browser-bridge`<br>`GET /api/browser-session-grants` · `POST /api/browser-session-grants/:id/revoke`<br>`GET /api/connector-policies` · `PUT /api/connector-policies/:connector`<br>`GET /api/authorizations` · `POST /api/authorizations/:id/revoke`<br>`GET/POST /api/preapprovals` · `POST /api/preapprovals/:id/revoke`<br>`GET /api/approval-policy` · `PATCH /api/approval-policy`<br>`GET/POST /api/system/drain` · `POST /api/system/resume` · `POST /internal/admin/drain` (loopback-only) | Browser sessions return persisted state/history/screenshots; user actions use `actor=user`; bridge pairing tokens are returned once and stored hashed. Connector policy modes are `allow\|ask\|deny` for browser only (default `ask`); other connectors support `deny` only, reject `allow`/`ask` on write, and read legacy rows back as `ask` (ADR-0053). Pre-approvals bind merchant/amount for payments (<=15m) plus a fresh `once` approval at checkout. `approval_policy_v1` has exactly `{ web_fetch: 'auto'\|'ask', external_message: 'always_ask', payment_and_delete: 'always_once' }`; legacy `workspace_write`/`sandbox_exec` fields are ignored on read and rejected by `PATCH` (400), and the shared loader in `approval/policy.ts` drives Turn and worker web tools (ADR-0029). The legacy `/api/capabilities[/:id]` catalog endpoints were retired in 2026-12-17 (no UI consumer; connector policies and self-handbook remain authoritative). Drain rejects non-GET/HEAD `/api/*` writes with `503 ERR_CONFLICT` (except resume/drain), checkpoints WAL, and calls `onDrain`; internal drain requires a loopback socket and no forwarded header. Browser approvals are tiered per ADR-0046 (allow-mode benign click/type default-allow; send/delete/payment intents force fresh high-risk `once`; ask-mode benign click/type may reuse a same-run/same-site/action-class `browser_session_grants` row). |
| **Memory, Identity Docs & Search** | `GET /api/identity/files` · `PUT /api/identity/files/:name` · `GET /api/identity/files/:name/history` · `POST /api/identity/files/:name/undo`<br>`GET /api/identity/proposals` · `GET /api/identity/proposals/:id` · `POST /api/identity/proposals/:id/decide`<br>`GET /api/memory/claims` · `PATCH /api/memory/claims/:id` · `DELETE /api/memory/claims/:id` · `GET /api/memory/claims/:id/explain`<br>`POST /api/memory/rollback` · `GET /api/memory/alignment`<br>`POST /api/attention/feedback` · `GET /api/steward/entropy` · `GET /api/steward/handoffs`<br>`GET /api/skills` · `POST /api/skills/audit`<br>`GET /api/search?q=...` | `/identity/files` serves the four-file identity `IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md` (`PUT` invokes `steward/` reconciler into `claims`; user edits are snapshot-backed and undoable via `.../history` and `.../undo`); USER.md is user-owned. Backend claims retain provenance, rollback, dedupe/consolidation and `/explain` lineage; `pending` claims stay out of recall, and the retired `/api/memory/inbox/*` endpoints return 404. Personality edit proposals are created by `propose_personality_edit` for IDENTITY/SOUL/USER and applied only by the authenticated out-of-band decision endpoint (stale base → `409`). When `ui_prefs_v1.auto_approve_personality_edits` is enabled (default `true` via `PATCH /api/settings`, migration `0010`), `USER.md`/`SOUL.md`/`IDENTITY.md` proposals auto-approve (`actor='system'`, audit `identity.proposal.auto_approved`, `last_edited_by='user'`) without creating a card; when the user switches it off, each proposal appears as a `proposal` card in the message stream awaiting confirmation. `/attention/feedback` adjusts Attention Gate scoring weights; `/steward/entropy` reports anti-entropy metrics; `/steward/handoffs` lists durable handoff envelopes; `/skills` lists skill registry status and `/skills/audit` runs vetting/quarantine; The unused `steward/evolution.ts` module and `/api/steward/evolution` route were removed on 2026-12-17; the `evolution_proposals` table remains inert historical storage with no unattended evolution loop. `GET /api/search?q=...` (ADR-0035) returns additive `{ claims, messages, library_items, boards, goals, workspace_files }`; claims match active non-pending memories only, messages carry `snippet` and `thread_title`, message search only matches `user`/`ailora` rows, SQL `LIKE` wildcards are escaped, results are capped per category, and workspace file search walks the user workspace by bounded filename match without reading contents. |
| **Settings & Backup** | `GET /api/settings` · `PATCH /api/settings`<br>`GET /api/usage/summary`<br>`POST /api/backup/export` · `POST /api/backup/restore` | Validates DTCG tokens + WCAG AA contrast before persistence; `PATCH /api/settings` accepts `ui_prefs.auto_approve_personality_edits` (boolean, default `true`) alongside appearance/rhythm preferences (`quiet_hours_enabled` defaults to `true` everywhere, including Attention Gate; `font_scale` is one of `small` / `compact` / `comfortable` / `large` / `xlarge`, mirrored in backup restore validation, ADR-0032); `GET /api/settings` returns `runtime: { sandbox_ready: boolean }` as a diagnostic field only (the Settings UI no longer renders a non-editable sandbox status row, ADR-0033). Model entries (`ModelEntryV2`) accept optional nonnegative `cacheReadCostPer1M` and `cacheWriteCostPer1M` USD per-1M-token overrides persisted in the existing JSON model config (no DB migration). |
| **Delta Sync** | `GET /api/sync/events?since_seq=N` | Replays `event_log` deltas (`410 SyncCursorExpired` if >30d) |

### 3.2 Multiplexed WebSocket (`GET /ws?since_seq=N`)
- **Ephemeral Presence & Streams**: `presence.state` (`idle | listening | working | wait | quiet | done`), `avatar.updated`, `chat.delta` (ADR-0041 Phase 3 implemented: pure chat/no side-effect tool turns stream `reply_text` zero-buffer; action turns buffer `reply_text`/`action_claims`/confirmation until tool result + `ActionReceipt` validation, then emit runtime-generated confirmation from `safe_summary_key`; the server **never** sends `chat.delta.replace`, and the wire schema rejects that field), `ping` / `pong` (`25s`). Visible progress states (`working | checking | awaiting_user | needs_attention | idle`) are implemented as runtime-event-driven system chrome mapped onto existing avatar/presence visuals, never subagent copy: the server emits strict `progress.state` frames `{ kind, state, updated_at, active_run_id? }` (initial snapshot on WS open and broadcast on changes, priority `needs_attention > awaiting_user > checking > working > idle`, upgrades immediate, downgrades delayed by minimum dwell, retries stay `working` with no failure flash) and the web client maps them to localized captions with `data-progress` (ADR-0041 §10, Phase 5).
- **Sequenced `event_log` Events**: `{ seq, event_type, entity_type, entity_id, payload, is_tombstone }` covering `message.created`, `card.updated`, `capsule.updated`, `spark.updated`, `run.updated`, `run.step.updated`, `goal.updated`, `library.updated`, `board.updated`, `identity.updated`, `claim.updated`, `focus.updated`, `settings.updated`, `device.revoked`, `handoff.created`, `skill.updated`, `evolution.updated`, `browser.session.updated`. Note: `run.step.updated` updates active step progress inside expanded `足迹` views without polluting main chat.

#### 3.2.1 Resumable Streams, AG-UI Event Alignment & Multi-Tab `SharedWorker` Sync (`ADR-0014`)
- **Disconnect != Cancel**: Server generation decouples from WebSocket transport lifetime by persisting active stream offsets in SQLite (`event_log` + `stream_id`). Tab reloads or mobile sleep resume cleanly via `since_seq` without losing in-progress tokens; only `POST /api/threads/:id/stop` or `POST /api/runs/:id/stop` cancels generation.
- **Typed Stream Taxonomy**: Wire events align cleanly with **AG-UI 1.0** event categories (Lifecycle, Text Deltas, Tool Progress, State Deltas, HITL Interrupts), while UI keeps internal tool/reasoning deltas suppressed unless toggled on.
- **Single-Socket Browser Tabs**: `apps/web` multiplexes one live WebSocket inside a `SharedWorker` (with `BroadcastChannel` leader-election fallback) so open tabs never race or duplicate upstream traffic.

### 3.3 Offline Outbox & Convergence
- Clients write outgoing messages, Sparks, and card interactions into local persistent Outbox (`IndexedDB` on Web PWA, `expo-sqlite` on Mobile) with UUID `client_mutation_id`, rendering immediately with a subtle `待同步` marker.
- On reconnect, Outbox flushes FIFO; server deduplicates via `client_mutation_id` unique constraint and WebSocket replays missed `event_log` rows from `since_seq`.
- Stateful entities (`runs`, `approvals`, `claims`) are **server-authoritative**; mutable user labels use commit-ordered per-field LWW.

### 3.4 Canonical Error Envelope, Cursor Pagination & Rate Limits
- **Error Envelope**: All non-2xx JSON responses return `{ error: { code, message, retryable, trace_id, details? } }` where `code` maps to `AiloraError` (`docs/10-engineering-standards.md`).
- **Cursor Pagination**: List endpoints (`messages`, `runs`, `claims`, `library`) accept `?cursor=<opaque>&limit=50` (hard max `limit=200`) and return `{ items, next_cursor }`.
- **Pairing Anti-Brute-Force**: `POST /api/pairing/redeem` enforces max **5 failed attempts per invite/IP per 15 minutes** and automatically revokes an invite (`status = 'revoked'`) after **3 invalid secret/SAS attempts**.


### 3.5 Wave 4 Steward, Handoff & Reset Contracts
- **Attention Gate (ADR-0060)**: standalone delivery filter enforcing expiry, dedupe/cooldown, `proactive_reminders_enabled`, explicit-approval exemption, goal-tracker route, and model-preferred `capsule`/`digest`; no quiet hours, daily budget, focus-mode threshold, score, or feedback-debt gate. User-requested and approval/checkpoint notices bypass proactive switches; invalid/expired approvals still fail closed.
- **Handoff Envelope**: `subagent_handoffs` (canonical since migration `0019`) persists one row per run (unique `run_id`, content hash, freshness `valid_until`, and `structured_json` holding the validated structured `SubagentHandoff`); the legacy `run_handoffs` table was renamed to archive-only `legacy_run_handoffs_archive` in release N+1 (migration `0021`) with zero runtime reads or writes. The main Agent decides delivery (freshness, 24h duplicate content, routine/planned gating through Attention Gate); interactive tasks deliver once. Handlers never message clients directly. `verification_decisions` and `acceptance_decisions` persist verifier verdicts and dispatcher/main acceptance decisions; `task_acceptance_state` persists per-root repair attempts/cost/idempotency keys/worker retry count/paused reason.
- **Memory v2**: four standing files `IDENTITY.md`, `SOUL.md`, `USER.md` (user-owned), `MEMORY.md`; daily timeline `memory/YYYY-MM-DD.md`, people/groups notes, inferred `memory/ALIGNMENT.md` (single source for content/version) + `memory/dreams/YYYY-MM-DD.md`, isolated `memory/reflections/*.md`, and pending-claim recall exclusion.
- **Skill & Evolution Stewards**: `skill_registry` tracks pinned manifests (sha256, explicit `allowed_tools`, egress domains, verification status, lifecycle); system skills are read-only. `evolution_proposals` remains inert historical storage; the unused `steward/evolution.ts` module and read-only `GET /api/steward/evolution` route were removed on 2026-12-17 and no unattended self-modification loop runs.
- **Hygiene & Retention**: `steward_jobs` leases each nightly job (idempotent, optional `dryRun` with zero deletions/DB writes); 30-day recycle-bin expiry creates proactive `reminder` cards in `请示` (`restore` / `mute` / `let_expire`).
- **Capability grants & attention (ADR-0037/0038)**: `GET /api/capability-grants` returns active merged grants `{ items: CapabilityGrant[] }` (`id`, `connector`, `destination`, `use_case`, `source_approval_id`, `granted_by_device_id`, `use_count`, `last_used_at`, timestamps); `POST /api/capability-grants/:id/revoke` marks `revoked_at` and audits `capability_grant.revoked`; `GET /api/authorizations` returns the unified active authorization projection (`AuthorizationEntry[]`: `kind` = `capability_grant|preapproval|browser_session_grant`, scope labels, `expires_at`, `max_actions`/`used_count`/`remaining_actions`, `routine_id`/`run_id`/`site`/`action_class`) and `POST /api/authorizations/:id/revoke` revokes one entry by id across the three tables (ADR-0053); it filters expired/exhausted/payment-range preapprovals and internal own-workspace legacy grants. `POST /api/permissions/reset` revokes every active capability grant, routine pre-approval, and browser session grant, deletes `approval_policy_v1` and all connector policies (each audited), and returns `{ ok: true, revoked_capability_grants, revoked_preapprovals, revoked_browser_session_grants, reset_connector_policies, approval_policy }`. `POST /api/approvals/:id/decide` accepts optional `remember_scope: true` on non-high-risk approved decisions to create/merge a capability grant only for the explicit allowlist (`worker_web_fetch`, `worker_web_search`, `interaction_web_read`, `read_docs`, `read_feed`, plus `worker_package_install` keyed by deterministic package identity; rejected for high-risk/all other scopes; deny never creates grants); supplying more than one of `remember_scope`, `remember_for_routine`, or `remember_browser_session` in one decision is rejected with `ERR_VALIDATION` (400), and `remember_browser_session` rejects routine-bound approvals. Approval slips carry `allow_scope_grant` only when eligible. `GET /api/attention/capsule` returns `{ user_state (effective interruption_budget_daily), capsule_items, digest_items, look_candidates, pending_approvals, unreviewed_sparks_count }`; `GET /api/attention/digest` returns `{ items, generated_at, delivery_note }`; `GET /api/attention/look-candidates` returns `{ latest }` (`slot`, `date_key`, `prepared_at`, `readonly_note`, `candidates[]`). `GET /api/runs/:id` includes `watch_findings` and `watch_signals` (read-only observations). Run reply copy (success and failure) runs the Phase 2 implementation (2026-12-16); the legacy Ailora presenter (`composeAiloraRunReply` → `composeAiloraSuccessReply`/`composeAiloraFailureReply`, ADR-0039) is deleted. The flow is (ADR-0040/0041/0042): worker structured `SubagentHandoff` → closed deterministic check catalog (fact-only, no LLM, runs before verifier) → graded read-only verifier only when `needsVerifier = hasExternalCommitment || hasComplexDeliverable` → single `main` acceptance/presentation turn (`AcceptanceDecision`: `deliver | repair | retry | degrade | ask_user | pause_billing | report_verifier_unavailable`; `check_only` 30s/300 tokens with zero verifier; complex/external 60s/600 tokens). Raw worker reports/error strings/tool jargon/internal IDs and paths are prohibited in user copy; only release-N read-only data-shape adapters are allowed (no legacy behavior fallback; N+1 deletes them). Failures follow the decision table (repair ≤2 retries / `$0.50` cap / idempotency keys; worker retry 1; `verifier_unavailable` never auto-passes and is explicitly told by `main`; `billing_quota` pauses with persisted state; `needs_user_decision`/`approval_required` cards presented by `main` only). Model calls fail over across configured candidate profile routes on auth/billing/quota errors, with stream failover only before visible output or tool-step activity; Chinese balance messages classify as billing. The semantic main-chat preference gate fails closed (silence/digest) on missing fast model, timeout, model error, or unparseable verdict; explicit user reminders and failed runs bypass. `worker_package_install` grants are keyed by deterministic package identity and are never grantable to routines. Browser session grants (`browser_session_grants`, migration `0022`) are created only via `remember_browser_session` for low/medium `browser_click`/`browser_type` approvals with a run id (routine-bound approvals rejected); `GET /api/browser-session-grants` lists active rows and `POST /api/browser-session-grants/:id/revoke` marks `revoked_at` and audits `browser.session_grant.revoked` (also revoked by `POST /api/permissions/reset`). Approval request list/detail projections render package-install destinations as readable dependency-set labels instead of raw `package:...` identities. Human-direct browser actions via the authenticated `POST /api/browser/sessions/:id/actions` route (`actor=user`) are the user's own decision and are exempt from agent approval gating for benign/send/delete actions; the payment red line remains enforced for every actor.
- **Day-0 Reset**: `GET /api/system/reset/preview` inventories everything to be erased; `POST /api/system/reset` defaults to `keep_models=false, keep_vault=false`, clears all user tables/files/caches/vault credentials, recreates the four identity docs, preserves devices/audit_logs/schema_migrations, and appends one content-free audit row.

### 3.6 Wave 5 Browser, MCP, Encryption, Receipt & Drain Contracts
- **Browser session states**: `starting → agent_control ↔ user_takeover / paused → closed`. CAPTCHA/login snapshots set `paused` (`captcha`/`login`) and require `takeover` + `handback` re-snapshot; `rate_limited` (HTTP 429) or `navigation_blocked` (SSRF) is a hard pause that only `close` can end. `user_takeover` rejects agent actions with `ERR_BROWSER_TAKEOVER_REQUIRED`; under connector policy `allow`, benign `click`/`type` are default-allowed while detected `send`/`delete`/`payment` intents force fresh high-risk `once` approval (never covered by standing/routine/capability/session grants); under `ask`, benign `click`/`type` require a matching `browser` approval unless a same-run/same-site/action-class `browser_session_grants` row exists (`remember_browser_session` on `/api/approvals/:id/decide`); checkout requires a pre-approval plus a fresh `<=15m` `once` approval.
- **Live card**: a `browser_session` card message stores `session_id`, `card_state` (`browsing|waiting_for_you|paused|ended`), `provider`, `site`, `url`, and `status` (`live|ended`). Dismissing hides the slip locally; only `POST /api/browser/sessions/:id/stop` closes the session, updates the card to `answered`/`ended`, and records a `run_steps` row (`capability=worker.browser`).
- **Extension bridge frames**: client `hello`/`grant_tab`/`revoke_tab`/`action_result`/`heartbeat`; server `hello_ack`/`action`/`error`/`pong`. Actions are matched by `request_id` with a 20s timeout; error text containing `429` maps to `ERR_CONNECTOR_RATE_LIMITED`.
- **MCP OAuth**: `POST /api/mcp-servers/:id/oauth/start` returns PKCE `S256` `authorization_url` (includes RFC 8707 `resource`), `state`, and expiry; `/oauth/callback` exchanges `code_verifier` + `resource` once and stores the token at `cred://mcp-oauth-<server_id>`.
- **Receipt**: `GET /api/messages/:id/receipt` returns `{ message_id, thread_id, role, created_at, text, cited_claim_ids, cited_claims[], provenance: { run_id, run_status, steps_total, sources[], attachments[], approval_ids[] }, note }`; `cited_claim_ids_json` is written at reply insertion from actually recalled claims.
- **Encrypted backup**: `POST /api/backup/export` accepts `{ scopes?, format: "zip"|"json"|"encrypted", encrypt?: true, passphrase? }` (or `AILORA_BACKUP_PASSPHRASE`). Encrypted output is an `ailora-enc-v1` envelope with `kdf: scrypt(N=16384, r=8, p=1, key_len=32)`, random 16-byte salt, 12-byte IV, AES-256-GCM ciphertext/tag, AAD `ailora-enc-v1`; restore accepts `{ format:"encrypted", envelope | encrypted_b64, passphrase?, scopes?, dry_run? }`. Passphrases are never stored/logged.
- **MCP stdio sandbox**: broker `POST /v1/jobs/exec` accepts optional `stdin_text` (<=512KB); broker passes `-i` and writes stdin, enabling one-shot JSON-RPC for stateless `stdio_sandbox` servers.
- **Agent Plugins (ADR-0062)**: canonical plugin APIs are `GET /api/plugins`, `GET /api/plugins/:name`, `POST /api/plugins/import` (staging preview), `POST /api/plugins/confirm` (`ticket_id`, `confirm|cancel`), `POST /api/plugins/:name/enable|disable`, `DELETE /api/plugins/:name`, `POST /api/plugins/:name/components/:type/:key/approve|revoke|enable|disable`, `PATCH /api/plugins/:name/components/:key` (non-secret `elicitation_policy`/`default_risk_tier`), `POST /api/plugins/audit`, and out-of-band `POST /api/plugins/setup/:cardId/decide` (`confirm|cancel`, also used for enable/disable/remove/component approval cards); generic `/api/cards/:id/resolve` rejects plugin cards. `interaction_cards` includes `plugin_setup` and `plugin_component_approval` kinds (migration `0034`). Backup scope `plugins` covers plugin manifests/packages and non-secret component config, excludes vault secrets/OAuth tokens/`${PLUGIN_DATA}`, restores MCP components as `needs_approval` (skills re-vet) and preserves disabled state; Day-0 reset removes user plugins and restores built-ins; legacy `/api/skills` and `/api/mcp-servers` delegate to the plugin service without side-effectful GET writes.
- **MCP elicitation (ADR-0063)**: `POST /api/approvals/:id/decide` accepts `elicitation_content` only when the approval is a pending `mcp_elicitation` request; content is validated against the stored bounded `requested_schema` (field count/size limits, enum/min/max/format/required, URL mode accepts no form fields), written only to vault handle `cred://mcp-elicitation-<approvalId>` and recorded in `approval_elicitation_context`; the durable decider consumes it once, deletes the secret, and returns `accept`/`decline`/`cancel`. Non-read-only tools fail closed before creating an approval (`ERR_APPROVAL_DENIED`, `elicitation_retry_unsupported`), `deny` policy blocks, missing handler fails with `elicitation_handler_unavailable`, and stdio transport reports `elicitation_unsupported_transport`; card/detail projections expose message/server/tool/mode/url/schema but never submitted content.
- **Errors**: `ERR_CONNECTOR_RATE_LIMITED` (429), `ERR_BROWSER_BRIDGE_UNAVAILABLE` (503), `ERR_BROWSER_TAKEOVER_REQUIRED` (409), plus existing approval/SSRF/validation codes.

---
## 4. Internal `sandbox-broker` & Lazy `ailora-browser` RPC Contracts

All internal broker calls originate solely from `apps/server/src/capabilities/` on the private Docker `internal` bridge and authenticate via `X-Ailora-Broker-Token` compared in constant time (`crypto.timingSafeEqual`) against `AILORA_BROKER_SECRET`. Every approval-gated job route additionally requires the `BrokerApprovalEnvelopeSchema` fields `{ use_case, approval_id, approval_expires_at_ms, approval_token }`: core `SandboxBrokerClient` authorizes through `ActionAuthorizer` before signing an HMAC-SHA256 `approval_token` over the canonical request payload (including immutable fields, use case, approval id and expiry) with `AILORA_BROKER_SECRET`; `sandbox-broker` verifies signature, expiry and payload binding on every route and rejects missing, malformed, tampered, expired (`ERR_APPROVAL_EXPIRED`) or over-long-lived tokens (`SANDBOX_APPROVAL_TOKEN_TTL_MS` 60s default, `SANDBOX_APPROVAL_TOKEN_MAX_TTL_MS` 10 minutes). A caller-supplied "approved" flag or optional `approval_id` argument is never trusted as authorization.

- **`POST /v1/jobs/exec`**:
  - Request: `{ job_id, run_id, image, command[], env_safe{}, timeout_ms, memory_mb, cpus, pids_limit, workspace_subdir, stdin_text?, network_profile?, package_cache?, use_case, approval_id, approval_expires_at_ms, approval_token }`.
  - `DEFAULT_SANDBOX_IMAGE` (`ghcr.io/ebonyhtx/ailora-sandbox:latest`) is defined once in `@ailora/protocol`; server `AILORA_SANDBOX_IMAGE` defaults to it and broker `SANDBOX_IMAGE` defaults to it. The broker allowlist is the only execution authority and rejects any non-allowlisted image (including `alpine:3.20`).
  - Broker enforces: `workspace_subdir` MUST match `^tasks/[a-zA-Z0-9_-]+$` (zero `..` traversal, clean host bind only); container MUST launch with `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--user=10001:10001`; captured `stdout`/`stderr` truncated cleanly at `512 KB`. Package profile: `network_profile: 'package'` requires `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true` on the broker (default false; otherwise `ERR_SANDBOX_PATH_VIOLATION`), and `package_cache: true` mounts `AILORA_SANDBOX_PACKAGE_CACHE_DIR` (default `/var/lib/ailora/cache/packages`) at `/cache:rw` with optional `AILORA_SANDBOX_PACKAGE_REGISTRY` exported as `AILORA_PACKAGE_REGISTRY`.
- **Persistent sandbox jobs (ADR-0034)**:
  - `POST /v1/jobs/start` accepts `{ job_id, run_id, image, command[]?, env_safe?, memory_mb?, cpus?, pids_limit?, workspace_subdir, ttl_ms?, use_case, approval_id, approval_expires_at_ms, approval_token }` and starts a long-lived hardened container (`-i`, `--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, workspace-only mount).
  - `POST /v1/jobs/:job_id/poll|write|terminate` and `POST /v1/jobs/list` accept `BrokerJobControlRequest` (`{ job_id, run_id, use_case, approval_id, approval_expires_at_ms, approval_token, input_text?, timeout_ms? }`); `poll` returns status/log tail, `write` feeds stdin, `terminate` kills the container (`kill` route remains for one-shot jobs). Core persists job metadata in `sandbox_jobs`.
- **`POST /v1/jobs/:job_id/kill`** & **`GET /v1/health`**: Terminates timed-out/cancelled one-shot jobs or reports Docker daemon connectivity & active sandbox count (`max 2` one-shot, `max 4` persistent).
- **`POST /v1/browser/acquire` & `POST /v1/browser/release`**: Reference-counted lazy start of `ailora-browser` CDP sidecar; stops container automatically after **5 minutes idle** (`0 MB` idle RAM).
- **HTML verification**: `BrowserSessionPort.verifyHtml` / `BrowserSessionManager.verifyHtml` verifies self-contained micro-app HTML in the managed browser sidecar over CDP (transient engine session, no network navigation, no persisted `browser_sessions` row) and returns `{ ok, verifiable, errors, warnings, smoke_tested_in_browser }`; when the sidecar/CDP URL or engine method is unavailable, `verifyInteractiveAppHtml` applies the deterministic static floor for a CSP-safe parseable app (`smokeTestedInBrowser: false` + warning), while real browser-reported errors still fail interactive-app publishing (ADR-0037).

---

## 5. Backup Archive Manifest (ZIP + `ailora-enc-v1` envelope; 24-word kit planned)

> **Security status (honest)**: the default exporter (`POST /api/backup/export`, `format:"zip"`/`json`) still produces a **selective, unencrypted `.zip`** (`schema_version:"2.0"`, `manifest.json`, `snapshot.json`, `files/...`, `snapshot/ailora-backup.sqlite`). Passing `format:"encrypted"` (or `encrypt:true`) wraps that ZIP in an authenticated `ailora-enc-v1` envelope (scrypt N=16384,r=8,p=1,key_len=32 + AES-256-GCM, AAD `ailora-enc-v1`) served as `{ format:"ailora-enc-v1", filename:"*.enc.json", envelope }` and restorable with the same passphrase. There is still **no 24-word recovery kit** and no `ailora-archive-v1.tar.zst.enc` archive. Passphrases come from the request or `AILORA_BACKUP_PASSPHRASE` and are never persisted or logged.

Portable ZIP archives embed a top-level `manifest.json` verified prior to restore:
```json
{
  "format_version": "1.0",
  "schema_version": "0001",
  "created_at": "2026-12-12T00:00:00Z",
  "embedding_model": "default-local",
  "embedding_dim": 768,
  "includes_vault": false,
  "files": [
    { "path": "data/ailora.db", "bytes": 0, "sha256": "<64-hex>" }
  ]
}
```
- `GET /api/steward/jobs?limit=` — 只读 steward 作业列表（保留清理 30 天，运行中租约保留；ADR-0054 §1.8）。

- **Heartbeat steward (ADR-0060, amends ADR-0055)**: `ui_prefs_v1` keeps `heartbeat_enabled` (default true); legacy `heartbeat_checks_per_day` is accepted/ignored as compatibility data. Fixed local windows `09:00`/`13:00`/`20:00` run a model judge returning `notify`/`digest`/`silent`; a 15-minute quiet reflection after user/root-run activity adds a bounded recent-conversation summary and preference list; reflection is postponed while root runs are active; approval/checkpoint candidates bypass disabled/proactive switches; event short wakes have a 30-minute cooldown and no daily cap; look candidates refresh only from goal-linked routine runs before wake; wake audits are `steward.heartbeat.wake` / `steward.heartbeat.silent`.
