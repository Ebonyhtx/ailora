# ADR-0086: Controlled Sandbox Package Installation, Single App Delivery Contract & Run Lifecycle Hardening

- **Status**: Accepted and implemented (2026-12-25)
- **Date**: 2026-12-25
- **Domains**: Protocol / Sandbox Broker / Approval / Capabilities / Orchestrator / Worker / Interaction / Deploy / Web UI / Docs / Testing
- **Amends**: ADR-0046 §4 (moves `worker_package_install` back to own-workspace reversible auto-allow under controlled registry + manifest identity; retires per-package approval and package-scoped grants), ADR-0066 §2.2 (adds unified preflight error precedence, frozen `package_profile` run context, and removes per-package approval), ADR-0083 (retires `package_set` grant creation, runtime matching, offers, and Settings display while preserving read/backup compatibility for historical rows)
- **Related**: ADR-0034, ADR-0040, ADR-0041, ADR-0069, ADR-0082, ADR-0084, ADR-0085

## Context

A real interactive 3D web-app task (building a self-contained single-file HTML Three.js game) exposed five coupled architectural defects rather than isolated bugs:

1. **Broken package-network preflight order**: `services/sandbox-broker/src/runtime.ts` called `issueEgressForJob()` (which checked `egress.enabled`, started the egress proxy, and called `validatePackageRegistryUrl()`) *before* `buildHardenedDockerArgs()` checked `allowPackageNetwork`. On a default deployment with `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false` and an empty registry, the broker returned `ERR_SANDBOX_PACKAGE_REGISTRY_MISSING` or `ERR_SANDBOX_BROKER_UNAVAILABLE` instead of `ERR_SANDBOX_PACKAGE_NETWORK_DISABLED`, misleading the model into treating a disabled capability as a transient mirror glitch and retrying repeatedly.
2. **Misplaced permission boundary for dependency installation**: ADR-0046 §4 removed `worker_package_install` from own-workspace default-allow, ADR-0066 §2.2 kept package network off by default while retaining approval, and ADR-0083 added `package_set` grants/offers. Together, these forced users to approve per-project package installation cards *before* checking whether the deployment even had a controlled package registry configured—creating approval friction that still failed immediately upon execution. Across mainstream agent sandboxes (cloud coding agents with controlled package-manager allowlists and explicit offline modes), security comes from sandbox isolation and controlled network allowlists, not per-package manual prompts.
3. **Split and contradictory app-delivery rules**: Runtime apps rightly execute in a null-origin or isolated-origin sandboxed iframe with strict CSP and zero external CDN requests. However, the main Agent prompt and `delegate_worker` description did not carry this contract, causing the main Agent to invent CDN fallbacks in worker briefs, while the worker prompt instructed "write pure JavaScript" without articulating build-time dependency installation and bundling/inlining. Workers also lacked upfront environment facts (sandbox has no general internet; `web_fetch` is a 50K text preview, not a file downloader).
4. **Loop guard blind spot on non-mutating probes**: `BuiltinGeneralWorkerAdapter` treated every exit-0 `worker.shell` call as `madeProgress`, so network/DNS/runtime probe shell commands reset stagnation indefinitely without mutating workspace files, advancing the plan, or producing deliverables.
5. **Lifecycle timeout race, terminal-run plan reopen, silent failure, and headless WebGL**: `watchdog.ts` checked `created_at + timeout_ms` even while a finished worker run was legitimately executing the clean-room verifier phase; `acceptance/repair.ts` reopened plan steps without verifying the run was still `running`; `run-worker.ts` returned silently when watchdog had transitioned the run to `failed`, leaving stale optimistic `summary_md`, `running` plan steps, and no user-visible failure reply in the main thread; and `deploy/browser-sidecar/server.mjs` launched Chromium with `--disable-gpu`, causing legitimate WebGL/Three.js apps to fail WebGL context creation during verification.

## Decision

**Core principle**: Dependency installation inside an isolated task sandbox is a routine, reversible build capability. The security boundary sits at **controlled package registry + hardened egress proxy + sandbox isolation**, not per-package manual approval. Application runtime isolation (strict CSP, zero CDN, zero runtime outbound network) remains unchanged; third-party libraries are installed at **build time** via standard package managers and bundled or inlined into the deliverable.

### 1. Broker network-profile preflight & frozen capability truth (W1)

- `SandboxBrokerRuntime` runs a single ordered network-profile preflight in both `execJob` and `startJob` **before** issuing an egress token or building Docker args:
  1. When `network_profile === 'package'`, verify `allowPackageNetwork === true` first; otherwise fail closed with `ERR_SANDBOX_PACKAGE_NETWORK_DISABLED`.
  2. Validate `packageRegistryUrl` (`http://` or `https://` with an egress-eligible host); otherwise fail closed with `ERR_SANDBOX_PACKAGE_REGISTRY_MISSING` or `ERR_SANDBOX_PACKAGE_REGISTRY_INVALID`.
  3. When `package_cache === true`, verify `packageCacheHostDir` is configured; otherwise fail closed with `ERR_SANDBOX_PACKAGE_CACHE_MISSING`.
  4. Only after preflight passes, call `issueEgressForJob()` and `buildHardenedDockerArgs()` / `buildHardenedPersistentDockerArgs()`. Egress proxy unavailability (`ERR_SANDBOX_BROKER_UNAVAILABLE`) never masks a disabled package network or invalid registry.
- All existing egress proxy properties (256-bit per-job one-time Basic credentials, allowlist host+port enforcement, multi-answer DNS SSRF validation and connection pinning, no redirects, hop-by-hop/proxy header stripping, audit ring, revocation-on-end) remain unchanged.
- `SandboxStatusProbe` exposes live `package_profile` (`enabled`, `registry_configured`, `cache_dir`) alongside `sandbox_ready`. `RunWorker` freezes a run's `package_profile` availability once at run start (`worker.package_profile.v1` in `run_context`, preserving upgrade compatibility for older runs) so the worker's exposed tool schema and system prompt prefix remain immutable across retries/resumes (ADR-0036).
- The main Agent receives live non-secret runtime capability facts (sandbox readiness and package-install availability, without exposing registry URLs or secrets) in the dynamic turn context (`buildLiveWorkspaceSnapshot`), so it never promises dependency installation on deployments where package network is disabled.

### 2. Reclassify task-workspace `worker_package_install` as reversible build capability & retire `package_set` (W2)

- When `connector === 'sandbox'`, `use_case === 'worker_package_install'`, `risk_tier !== 'high'`, destination is the run's own `tasks/<run-id>` workspace, and `detail.package_resolved === true` with a structurally validated deterministic manifest/lockfile identity (`package:<manager>:<name>@<digest>`), `PermissionEngine` auto-allows the action through the own-workspace reversible path with `reason_code: 'task_workspace_package_registry'`. No approval row, approval card, or `package_set` offer/grant is created.
- Deterministic manifest/lockfile identity validation stays fail-closed: missing, undeclared, unknown, or malformed manifests still return structured `ERR_POLICY_DENIED` (`package_identity_unresolved`) with `agent_feedback` and never default to `npm`; paths outside `tasks/<run-id>` fail closed.
- When frozen or live `package_profile` is disabled or unconfigured (or when the broker rejects with `ERR_SANDBOX_PACKAGE_*`), `package_install` never creates an approval card and returns a structured, non-retryable capability-unavailable result (`ok: false, unavailable: true, retryable: false, capability_blocked: true, error_code`). When frozen `package_profile` is unavailable, `package_install` is hidden from the worker's exposed tool schema (matching the ADR-0066 no-sandbox pattern), while direct handler calls remain fail-closed.
- `SandboxBrokerClient` continues to authorize through `ActionAuthorizer`, binds `workspace_subdir` as the destination alongside validated `package_identity`, and signs HMAC-SHA256 `approval_token` envelopes (`auto:own_workspace:worker_package_install:<run-id>`); broker signature, expiry, and field-binding verification are unchanged.
- Auto-allowed package installs record `permission.auto_allowed` audit entries carrying `reason_code: 'task_workspace_package_registry'`, `package_identity`, and `package_manager` (never secrets or raw internal paths in user-facing UI summaries).
- `package_set` grant creation, offer generation, runtime matching, and Settings projection (`listActiveAuthorizations`) are retired:
  - `AutonomyGrantStore.createGrant` rejects new `package_set` grants; `autonomy-offers.ts` generates zero offers or legacy remember grants for `worker_package_install`.
  - `grantMatches` and `listActiveAuthorizations` ignore any pre-existing historical `package_set` rows in `autonomy_grants` (and `project` grants no longer match `package_set`).
  - Historical `package_set` rows in existing databases and backups remain parse-compatible (no destructive table rewrite required, backup restore skips/preserves safely without forging approvals or re-activating them).

### 3. Controlled package registry deployment & cache hygiene (W3)

- `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK` remains `false` by default and code never embeds a default public registry URL.
- `deploy/compose.yaml`, `.env.example`, `deploy/bootstrap.sh`, `deploy/bootstrap.ps1`, `docs/08-networking-and-deployment.md`, and `docs/14-operations-and-runbooks.md` document how operators enable a controlled registry mirror/proxy (`AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true`, `AILORA_SANDBOX_PACKAGE_REGISTRY`, writable `AILORA_SANDBOX_PACKAGE_CACHE_DIR`), how `/healthz` and `GET /api/settings` (`runtime.package_profile`) surface readiness, and how housekeeping preserves `cache/packages`.
- **Single-registry limitation (documented)**: `AILORA_SANDBOX_PACKAGE_REGISTRY` currently supplies one controlled registry origin exported as `AILORA_PACKAGE_REGISTRY`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`, `UV_INDEX_URL`, and `GOPROXY`. Operators deploying an npm-only mirror should expect non-npm ecosystems (pip/uv/go) to report registry format errors from that mirror unless backed by a multi-format proxy (e.g. Verdaccio/Nexus/Artifactory) or a future per-ecosystem registry ADR.

### 4. Single shared app-delivery contract & build-time bundling (W4)

- `packages/protocol/src/board-html.ts` exports a single canonical `APP_DELIVERY_CONTRACT` and prompt-projection helpers consumed by:
  - Main Agent system contract (`interaction/agent-core.ts`) & `delegate_worker` tool description (`packages/protocol/src/tool-registry.ts`);
  - Self-handbook (`interaction/self-handbook.ts`, bumped to `AILORA_HANDBOOK_VERSION = '1.16.0'`) & `docs/18-ailora-self-handbook.md`;
  - Worker system prefix (`worker/builtin-agent.ts`) & `docs/skills/interactive-app/SKILL.md`;
  - `package_install` tool description (`packages/protocol/src/tool-registry.ts`, `worker/builtin-tools.ts`) and clean-room verifier guidance (`worker/evaluator/agent.ts`).
- The shared contract states unambiguously:
  1. Runtime apps execute inside a sandboxed iframe with strict CSP (`MICRO_CARD_CSP` for inline HTML micro-cards, `buildPrimaryBundleCsp`/`buildOpaqueBundleCsp` for `app_bundle`). External scripts, CDN `<script src>`, remote fonts/stylesheets, and runtime outbound network requests are forbidden.
  2. Two delivery forms are supported: self-contained single-file HTML (`html_path`, `<= 1 MiB`) or local relative-asset multi-file bundle (`bundle_dir`, `index.html` entry).
  3. Third-party libraries (such as Three.js, Vite, or bundled ESM packages) must be installed at **build time** into the task workspace via declared manifests and `package_install`, then bundled or inlined into the final artifact (`html_path` or `bundle_dir`).
  4. When package installation is unavailable in the current deployment, the main Agent and worker must report the blocker honestly and offer concrete alternatives (configure a controlled registry, or build without that library) — never fall back to CDN URLs, never fabricate a fake "Three.js-style" re-implementation, and never claim to use an uninstalled library.
- Worker prompts include upfront environment facts: the task sandbox has no general internet (`--network=none`), `package_install` reaches only the configured controlled registry when enabled, `web_fetch` is a 50,000-character read preview (not a workspace file downloader), and shell tools must not be used to probe DNS/network connectivity.

### 5. State-based loop guard, separated verifier lifecycle & headless WebGL (W5)

- **State-based loop guard (`worker/builtin-agent.ts`)**: Round progress (`madeProgress`) is determined from real observable state transitions—`finishAccepted`, new deliverables, workspace file fingerprint changes (paths/sizes/mtimes inside `tasks/<run-id>/`, excluding internal `tool-outputs/` and `.snapshots/`), plan step progress, or completed build/test/install/commit/send/first-smoke steps. Generic `worker.shell` and `worker.shell_job_*` calls count as progress **only** when they mutate the workspace or deliverables; non-mutating network/DNS/environment probe commands do not reset stagnation, with zero command keyword blacklists. Repeating a structurally unavailable capability (`capability_blocked: true`) terminates cleanly with `ERR_WORKER_CAPABILITY_BLOCKED` instead of looping.
- **Separated worker vs. verifier lifecycle budgets**:
  - `RunWorker` / acceptance records an active acceptance/verifier phase record (`acceptance.phase_state.v1` in `run_context`, cleared when returning to repair or exiting acceptance) carrying the verifier's start timestamp and bounded budget (`EVAL_BUDGETS[tier].soft_seconds` plus finalize grace).
  - `inspectActiveRunsReadOnly` (`orchestrator/watchdog.ts`) respects that active acceptance/verifier phase window (and any active verifier sibling run) instead of firing `timeout_exceeded` against the worker's `created_at + timeout_ms`. Hard cost caps (`cost_budget_exceeded`) and worker lease expiry (`lease_expired`) continue to enforce runaway protection, and verifier sibling runs remain bounded by their own `timeout_ms`.
- **Terminal-run immutability & honest failure reporting**:
  - `runReservedDefectRepair` (`orchestrator/acceptance/repair.ts`) and `reopenLastPlanStepForAcceptance` (`db/plan-store.ts`) refuse to reopen plan steps or dispatch repairs unless `runs.status === 'running'` (and not aborted).
  - `enforceWatchdogFindings` (`orchestrator/watchdog.ts`) settles any `running` plan steps (via `RunStore.transitionRun` -> `finalizeRunPlanInTx`), overwrites stale optimistic `runs.summary_md` with an honest failure summary, and supports an optional failure-notification hook (`onRunTransitioned`) so timed-out/failed root worker runs deliver a clear, user-visible failure explanation in the main thread (never leaking raw internal codes, and never leaving only an unread attention capsule). `RunWorker` likewise reconciles terminal watchdog transitions instead of returning silently.
- **Headless WebGL in clean-room browser verification**:
  - `deploy/browser-sidecar/server.mjs` replaces `--disable-gpu` with ANGLE SwiftShader software WebGL flags (`--use-gl=angle`, `--use-angle=swiftshader-webgl`, `--enable-unsafe-swiftshader`, `--ignore-gpu-blocklist`) inside the already-hardened container (`1001:1001`, `read_only`, `cap_drop: ALL`, `no-new-privileges`, no host port, token-authenticated CDP), allowing legitimate WebGL/3D apps (such as Three.js scenes) to render in `verify_browser` / `verifyHtml` / `verifyBundle`.
  - `capabilities/browser-engine.ts` and `worker/evaluator/session.ts` probe and surface `webgl_available` truthfully in diagnostics so an environment lacking WebGL reports an environment limitation honestly rather than misattributing it to an app defect.

## Security Argument & Residual Risks

- **No weakened red lines**: Payments, purchases, hard deletes, credential fills/exports, external messaging/email, remote repository writes, untrusted external content delimiters, vault `cred://` isolation, immutable core protection, and runtime iframe CSP/zero-CDN rules are completely unchanged.
- **Controlled registry as the security boundary**: Task-workspace dependency installation executes inside a non-root (`10001`), `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges` container with no host credentials, mounted only to `tasks/<run-id>/` and `/cache`. Network traffic reaches **only** the operator-configured registry host and port through the hardened singleton egress proxy (per-job 256-bit one-time token, multi-answer DNS SSRF check + IP pinning, no redirects, header stripping, revocation on job end). Unknown registries and default public registries are never auto-allowed.
- **Residual risks (accepted, aligned with mainstream sandboxed coding agents)**:
  1. An operator-enabled controlled package registry is still an outbound network channel; a malicious package on that registry or crafted request paths to that registry host could attempt supply-chain code execution inside the isolated sandbox or bounded exfiltration to the registry host. Mitigations: operator explicit opt-in (`false` by default), private/curated mirror recommendation, zero host secrets in sandbox, read-only rootfs, manifest/lockfile identity fail-closed check, and structured `permission.auto_allowed` auditing of package identity and manager.
  2. Enabling ANGLE SwiftShader in `ailora-browser` expands Chromium's software WebGL shader surface inside the browser container. Mitigation: single-purpose unprivileged container (`read_only`, `cap_drop: ALL`, `no-new-privileges`, isolated synthetic origin, no user cookies/vault/host filesystem mounts).

## Failure Semantics, Migration & Rollback

- **Failure semantics**:
  - Package network disabled -> `ERR_SANDBOX_PACKAGE_NETWORK_DISABLED` (403, non-retryable, zero approval cards).
  - Enabled without registry -> `ERR_SANDBOX_PACKAGE_REGISTRY_MISSING` (503, non-retryable, zero approval cards).
  - Enabled with malformed/ineligible registry -> `ERR_SANDBOX_PACKAGE_REGISTRY_INVALID` (503, non-retryable, zero approval cards).
  - Missing cache mount -> `ERR_SANDBOX_PACKAGE_CACHE_MISSING` (503, non-retryable, zero approval cards).
  - Missing/undeclared/malformed manifest -> `ERR_POLICY_DENIED` (`package_identity_unresolved`, fail-closed).
- **Migration & compatibility**: No destructive SQLite schema migration is required. Existing `autonomy_grants` rows with `kind = 'package_set'` remain readable for backup/archive compatibility, are excluded from runtime matching and Settings projection, and cannot be newly created. No new top-level npm dependencies are added.
- **Rollback**: Setting `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false` immediately disables package network fail-closed across all new runs without code rollback or data loss.

## Consequences

- Operators who configure a controlled registry get zero-friction, auditable build-time dependency installation (enabling bundled/inlined Three.js and modern JS/Python/Rust/Go toolchains) without sacrificing runtime CSP or sandbox isolation.
- Deployments without a configured registry fail closed honestly upfront—main Agent knows package install is unavailable, worker hides `package_install`, broker returns the exact `ERR_SANDBOX_PACKAGE_NETWORK_DISABLED` code, and zero dead-end approval cards or hour-long probe loops occur.
- Main Agent, worker, interactive-app playbook, tool registry, self-handbook (`1.16.0`), and clean-room verifier project from one shared `APP_DELIVERY_CONTRACT`.
- Verifier phases complete under their own budget without watchdog preemption, failed runs never reopen plan steps, and timed-out/failed tasks leave consistent state with a user-visible failure explanation.
