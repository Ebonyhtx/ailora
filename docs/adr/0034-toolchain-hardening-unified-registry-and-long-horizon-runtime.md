# ADR-0034: Toolchain Hardening, Unified Tool Registry, 1:N App Delivery & Long-Horizon Runtime

- **Status**: Accepted (2026-12-15)
- **Date**: 2026-12-15
- **Domain**: Protocol / Approval / Capabilities / Sandbox / Worker / Orchestrator / Interaction / Watch / DB / Testing
- **Amends**: ADR-0005 (broker RPC), ADR-0024 (worker coding loop), ADR-0028/0029 (shell/approval policy), ADR-0031 (approval resumption), ADR-0033 (app delivery, one-board-per-run). Adds migration `0012`, new broker job/token schemas and new tool contracts.

## Context

A full toolchain audit found that Ailora's layer boundaries and canonical primitive set are sound, but several execution contracts had drifted or left bypasses:

1. **Sandbox approval bypass**: `shell` only passed an approval context when the model volunteered `approval_id`; `sandbox-broker` trusted any authenticated caller and never validated an approval-bound token. Acceptance checks and MCP/browser/external execution also had paths where omitting optional approval arguments skipped authorization.
2. **Worker workspace escape**: `resolveWorkerFile` resolved `tasks/`, `library/`, `memory/` and `notes/` directly against the data root for every read/write/edit call, allowing cross-run reads/writes and implicit library/memory access; symlink containment was not tested.
3. **External CLI adapters ran on the host**: `codex` / `claude_code` / `acp` adapters invoked host binaries with inherited environment, no sandbox isolation, no approval and hard-coded `acceptancePassed: true` with no artifact collection.
4. **Skill contract drift**: the catalog prompt and contracts referenced non-existent `read_skill`/`save_skill` tools, while runtime used a `skill:` path prefix; manifest `allowed_tools`/`egress_domains` were never enforced at execution time.
5. **Interactive-app pipeline bypassed generic tools and acceptance**: it generated one HTML blob directly, accepted fallback templates on model failure, launched core-host Chromium for verification and did not run declared workspace checks or `acceptanceCriteria`. `finish`/desk publishing enforced one board per run, so multi-app requests were merged or dropped.
6. **Turn ownership/default gaps**: trash restore could default to the first trashed item; `manage_watch`/`manage_commitment` did not validate `goal_id`/`routine_id` ownership; cancel did not validate run state.
7. **Execution contracts lived in four hand-maintained copies** (`tool-metadata.ts`, `tool-contracts.ts`, `capability-catalog.ts`, prompt strings), visibly drifting.
8. **Long-horizon gaps**: no persistent sandbox jobs, no package installation/test runner, no workspace snapshots, incomplete Git workflow, no child-agent lifecycle collection, no rolling context compression/evidence index, no controlled ripgrep search options and no MCP tool discovery.

## Decision

### 1. Mandatory sandbox authorization and broker-signed execution tokens

- Every `sandbox-broker` exec request carries `use_case`, `approval_id` (receipt reference) and an HMAC-SHA256 `approval_token` bound to the immutable request fields, use case, approval id, issue/expiry time and the broker secret.
- Core `SandboxBrokerClient` always authorizes through `ActionAuthorizer` with `connector='sandbox'`, `destination=<workspace_subdir>`, `use_case`, run/routine context, risk tier and script/impact preview before signing any token; model-supplied `approval_id` is only a receipt reference and can never decide whether authorization runs.
- `sandbox-broker` verifies token signature/expiry/binding for every job route; missing, tampered, expired or mismatched tokens are rejected. Broker does not trust a caller-supplied "approved" flag.
- `shell` always authorizes `worker_shell_exec`; on `ERR_APPROVAL_REQUIRED` the worker returns an interrupted result and the orchestrator suspends (`awaiting_approval`). On resume, `ActionAuthorizer` consumes the active run grant or approved receipt.
- Automatic acceptance checks authorize `worker_acceptance_check` once per batch and run each check with a signed token; missing approval suspends the run through the same approval card path. External CLI jobs use `worker_external_agent`; persistent shell jobs use `worker_shell_job`; package installs use `worker_package_install`; stdio MCP uses `worker_mcp_stdio`.
- MCP, BrowserSessionManager and HTTP connector continue to call `ActionAuthorizer` whenever their policy/risk tier requires approval; optional `approval_id` arguments are never treated as permission to skip the check.

### 2. Strict worker file boundary and explicit read-only resources

- `resolveWorkerFile` accepts only paths inside the current `spec.workspaceSubdir`; `write`, `edit`, `apply_patch` and finish paths enforce lexical containment, reject `..`/absolute paths and reject symlinks/junctions whose real target escapes the workspace.
- Workers may not read `tasks/<other-run>`, `memory/`, `notes/` or `library/` via path prefixes. Collection reads are exposed only through the explicit read-only `read_library` tool, which resolves a `library_items.id` and returns bounded text/metadata with its source URI. Tool registry marks it read-only/no-approval and policies are declared in the unified registry.
- Tests cover `tasks/other-run`, `memory/`, `notes/`, `library/` write attempts, `..` traversal and symlink/junction escape for both read and write.

### 3. External adapters run only inside the sandbox broker

- `ExternalCliWorkerAdapter` never spawns a binary in the core process. It executes `[binary, ...args]` via `SandboxBrokerClient` in the pinned `DEFAULT_SANDBOX_IMAGE` with scrubbed `env_safe`, no network, workspace-only mount and `worker_external_agent` authorization.
- After completion the adapter scans the workspace for new/changed artifacts, runs declared workspace checks through the sandbox, fills `artifacts`, and derives `acceptancePassed` from actual checks/criteria. Missing binaries/broker/approval fail closed (approval returns an interrupted result).
- `HttpAgentWorkerAdapter` remains behind `HostHttpConnector` and surfaces approval-required interruptions identically.

### 4. Real skill tools and runtime authorization

- Register canonical Worker tools `read_skill({ slug, activate? })` and `save_skill({ slug, name, description, instructions_md, allowed_tools?, egress_domains? })`; remove the `skill:` magic path branch from `read`/`write`.
- `read_skill` verifies the bundle (re-vetting custom bundles), loads its manifest and activates it as the current skill scope. While a custom skill is active, every subsequent worker tool call and outbound HTTP/search/browser egress must pass `assertSkillAuthorized(manifest, toolScope, egressDomain)`; system playbooks without manifests expose their declared scopes through the registry. `save_skill` runs static vetting and persists manifest/registry entries atomically.
- Discovery, tool list, Worker prompt, capability catalog and docs all refer only to the real skill tools.

### 5. One unified tool registry

- Add `packages/protocol/src/tool-registry.ts` as the single source of truth for every Turn/Worker tool: name, profile, execution kind, description, Zod input schema, read-only/mutating flags, side-effect scope, approval requirement/use case, risk tier, idempotency policy and result budget.
- Turn metadata (`CHAT_TOOL_METADATA`), Worker contracts (`CORE_WORKER_TOOL_CONTRACTS`), capability catalog entries and Worker prompt tool list are generated from this registry; runtime consistency tests verify the implemented tool names and contracts match the registry.
- Shared edit/write infrastructure (read-hash guard, idempotency cache, atomic write/rollback) is extracted into `worker/file-ops.ts` and reused by `write`, `edit` and `apply_patch`.

### 6. Multi-app 1:N delivery and generic-tool app skill

- Migration `0012` adds `boards.source_run_id` and `boards.deliverable_key` with a unique `(source_run_id, deliverable_key)` index (backfilled from `config_json.source_run_id`), allowing one run to own multiple keyed boards while preserving in-place retry updates per key.
- `publishBoard` accepts `deliverableKey`; desk bridge, board config and delivery projection use it. `finish` accepts `publish_boards[]` (max 8), verifies every app before publishing, publishes partial successes with per-app status, and reports explicit partial failure instead of merging apps into one HTML.
- `delegate_worker` accepts an optional `project_apps[]` batch; it fans out one durable interactive-app Run per app (independent workspace, `deliverable_key`, state, verification) through Orchestrator helpers. A single app remains one Run; Turn never generates HTML.
- The interactive-app builder becomes a Worker skill over the generic workspace/browser tools: it writes `apps/<key>/index.html` through `write`/`edit`/`apply_patch`, discovers files with `glob`/`grep`, verifies via BrowserSessionManager, runs workspace checks/acceptance criteria, and never publishes a fallback template on model failure (fail closed with no delivery bubble).

### 7. Unified browser verification and failure semantics

- Add a `verify_html` action to `BrowserSessionPort` implemented by `BrowserSessionManager` (using the managed browser sidecar/CDP, never `chromium.launch` in core), returning `{ ok, verifiable, errors, warnings, smoke_tested_in_browser }`. Workers and `finish` call this bridge.
- If no browser provider is available, verification returns `verifiable: false`; callers fail closed for interactive app publishing and record a clear unavailable status rather than silently passing `ok: true`. (Amended by ADR-0037: a CSP-safe parseable self-contained app now passes a deterministic static floor with `smokeTestedInBrowser: false` + warning when the sidecar is unavailable; real browser-reported errors still fail.)
- Remove `buildFallbackBoardTemplate` from the publish path.

### 8. Turn ownership and fail-closed defaults

- `steer_worker`/`inspect_worker` already filter explicit `run_id` by `thread_id`; `steer_worker cancel` additionally checks the run is active (`queued|running|awaiting_approval|paused`).
- `manage_collection_trash restore` requires explicit `item_id` or `board_id` (query-only or empty target returns an error with candidates; never restores the first item).
- `manage_watch` and `manage_commitment` bind operations to goals/routines owned by the current thread (migration adds `thread_id` columns to `goals`/`routines` where absent and tools reject mismatched ownership).

### 9. Subagent lifecycle and parent finish gate

- Orchestrator exposes child lifecycle on `WorkerExecutionContext` and Worker tools: `list_children`, `wait_subagent`, `collect_subagent`, `steer_subagent`, `cancel_subagent`. Results return bounded summaries plus artifact/library references; children remain persisted runs.
- `finish` refuses to complete while any spawned child is required and still queued/running/awaiting approval (configurable via `wait_for_children` / default wait gate), returning the child status summary and allowing the model to wait/cancel.

### 10. Long-horizon runtime primitives

- **Persistent sandbox shell jobs**: protocol + broker routes `/v1/jobs/start|poll|write|kill|list`, Docker runner starts a long-lived hardened container with `sleep infinity` and `docker exec` per command/input, captures logs/exit/ports; core persists job metadata in new table `sandbox_jobs` and exposes Worker tools `shell_job_start`, `shell_job_poll`, `shell_job_write`, `shell_job_kill`, `shell_job_list` with `worker_shell_job` authorization. Jobs survive core restart via broker query and can be cancelled/expired.
- **Packages and project tests** *(toolchain scope narrowed by ADR-0086 to the Node managers npm/pnpm/yarn/bun shipped in the default sandbox image; non-Node manifests fail closed)*: registry-driven package manager detection, a controlled package cache volume mounted read-write inside sandbox (`/cache`), `package_install` authorized via `worker_package_install` (network mirror comes from broker config/egress allowlist; default remains `--network=none` unless an approved package network profile is enabled by broker config). Add explicit `run_tests` / `run_build` tools with test filters, workspace/monorepo support, structured results and timeouts; root `package.json` checks remain a fallback.
- **Workspace snapshots and Git**: before the first mutation in a run, initialize a lightweight workspace snapshot store (`tasks/<run-id>/.snapshots/` copy-on-write tarballs/JSON manifest keyed by run context) and tools `workspace_checkpoint`, `workspace_restore`, `workspace_diff`; snapshots are recorded alongside run checkpoints. Add a unified `git` tool with actions `status|diff|init|add|commit|branch|checkout|merge|log|show|worktree` (replacing redundant `git_status`/`git_diff`; mutations require approval or are workspace-confined with audit) and GitHub connector configuration for branch/PR/push with approval.
- **Context/plan synergy**: add `worker/context-compaction.ts` producing rolling summaries (`worker_rolling_summary` in run_context), key evidence index over file changes/steps, and retrieval of file/step excerpts injected into subsequent rounds. Plan steps gain `depends_on_json`, `owner_run_id`, `acceptance_json`, `artifact_refs_json` (migration) and update_plan supports dependencies/parallel groups; resume reconstructs context from plan + summary + snapshot.
- **Search and MCP discovery**: replace hand-rolled grep walker with controlled ripgrep engine (`rg` when available in sandbox image, deterministic TS fallback with identical options) supporting include/exclude globs, context lines, multiline, max hits, and workspace index cache; add `mcp_list_tools` and per-server schema lookup exposed to Worker and capability catalog.

## Consequences

- Every untrusted execution path passes through one fail-closed approval + signed broker token chain; no caller can skip authorization by omitting optional arguments.
- Tool definitions/schemas/metadata/prompts can no longer drift: the registry is the source and tests assert every registered tool exists and every exposed tool is registered.
- One run can deliver multiple verified apps keyed independently, partial failures are reported explicitly, and app construction uses the same generic Worker tools/acceptance path as other work.
- Long-running coding tasks gain persistent processes, package installation, snapshots, full Git workflow, child coordination, compressed context and faster search/MCP discovery while all sandbox, approval, vault and UI invariants remain intact.
