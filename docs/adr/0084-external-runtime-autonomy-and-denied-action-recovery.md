# ADR-0084: External Runtime Autonomy & Deterministic Denied-Action Recovery

- **Status**: Accepted and implemented — Phase 3 (2026-12-24)
- **Date**: 2026-12-24
- **Domains**: Protocol / Approval / Worker / Capabilities / Orchestrator / Runner Service / Interaction / Web UI / Copy / Docs / Testing
- **Amends**: ADR-0071 (ACP/A2A external worker runtimes), ADR-0072 (Goal project authorization), ADR-0083 (unified autonomy grants and PermissionEngine)
- **Related**: ADR-0037, ADR-0046, ADR-0053, ADR-0069, ADR-0081

## Context

ADR-0083 unified durable handovers in `autonomy_grants` and made `PermissionEngine` the single decision ladder. Three gaps remained in the external-runtime path:

1. **Deterministic scope denials lacked a worker-safe recovery contract.** Most builtin worker tools surfaced generic `ERR_VALIDATION`/`ERR_APPROVAL_MISMATCH` failures, and project out-of-scope requests with an active project grant still asked again instead of returning a structured denial the worker could use to replan or stop. Denials were not consistently audited.
2. **ACP runner permission requests had only free-form metadata.** `services/ailora-runner/src/permissions.ts` classified payment, hard delete and external send with `PAYMENT_RE`/`HARD_DELETE_RE`/`EXTERNAL_SEND_RE` over titles/commands/raw input, and every request became a `runner_permission:*` checkpoint. There was no structured permission context for server-side `PermissionEngine` evaluation, and no reachable handover path for a runner workspace `project` grant.
3. **A2A delegation lacked an explicit non-escalation proof.** Existing endpoint allowlist/HTTPS/untrusted wrapping/`external_unmetered` billing were sound, but Phase 3 required regression coverage that preconfigured endpoints remain the only delegation scope and that remote replies cannot widen local permissions or create grants/approvals.

This ADR adds Phase 3 without introducing any external/extra LLM reviewer, classifier, or `DecisionPort` wiring. `DecisionPort` remains ADR-0070 default-off/unwired/fail-open.

## Decision

### 1. Deterministic denied-action contract and recovery

- **Structured failure shape**: capability-boundary and handed-over-scope denials return
  `{ ok: false, code: 'ERR_POLICY_DENIED', error_code: 'ERR_POLICY_DENIED', reason_code, error, agent_feedback, user_summary }`.
  `reason_code` and `agent_feedback` are generated server-side; `user_summary` is a short
  plain-language line for `main` (never shown as a raw reason code to the user).
- **When to deny vs ask**:
  - An existing applicable handover scope that the requested target exceeds is a deterministic
    **deny** (for example: an active goal project grant with `allowed_subpaths` and a commit to
    another path; a run bound to Goal A with a Goal A grant committing to Goal B; an active
    runner-workspace project grant for device/workspace A and an out-of-scope target on that
    same device+workspace; an account-scoped email grant and a recipient/limit outside it).
  - Missing scope or grey-area requests remain **`ask_user`** (approval card or human
    checkpoint), preserving the ADR-0083 ladder and credential/payment/delete red lines.
    A target on another runner workspace or device than an existing project grant is missing
    scope, not an out-of-scope expansion, so it asks with an offer for that target and is
    never denied by another workspace's/device's grant.
  - A declared manifest/package identity that cannot be resolved deterministically (undeclared,
    malformed, unknown manager) is a capability-boundary **deny** with
    `reason_code: 'package_identity_unresolved'`; identity drift against an existing grant
    remains `ask_user` as before.
  - Paths outside the worker task workspace or an ACP runner workspace are deterministic
    capability-boundary denials (`workspace_path_outside` / `project_path_out_of_scope`).
- **Connector policy denials**: connector allow/ask/deny policy rejections (`ERR_APPROVAL_DENIED`
  from sandbox, browser, HTTP or MCP policy checks) are converted by builtin worker tools into
  the same structured `ERR_POLICY_DENIED` result (`reason_code: 'policy_denied'`), audited once
  with `policy: 'connector_policy'`, and never returned as generic un-audited tool failures.
  Approval-gate validation rejections (`ERR_APPROVAL_DENIED` with
  `details.reason_code: 'approval_invalid'` and `approval_id` for denied, inactive/consumed, or
  already-consumed single-use approvals) are classified instead as structured
  `ERR_POLICY_DENIED` with `reason_code: 'approval_invalid'`, audited once with
  `policy: 'approval'`, and never mislabeled as connector policy.
- **Audit**: every deterministic denial writes one `audit_logs` entry:
  - `permission.denied` for general policy/scope denials; `email.denied` for email denials
    (preserving the Phase 2 audit action), with `reason_code`, `policy`, `connector`,
    `use_case`, `destination`, `run_id` and optional `grant_id`.
  - Local worker-tool denials write the same action with `tool`/`reason_code` metadata.
  - Denials never consume a grant or approval.
- **Recovery**: the worker reads `agent_feedback` and replans inside the same run or stops
  honestly. No new numeric threshold is introduced; repeated denials that make no progress
  flow through the existing worker fuses (`ERR_WORKER_STAGNANT` after existing non-improving
  rounds, `ERR_WORKER_NO_TOOL_PROGRESS`, timeout and budget). No extra model call,
  classifier, or model-based judge is invoked for denial handling.

### 2. ACP runner structured permission context

- `RunnerPermissionRequestSchema` gains an optional structured `context` object
  (`RunnerPermissionContextSchema`) containing:
  - `workspace_path` — the runner's canonical resolved workspace root (from its local
    `allowed_workspaces` allowlist);
  - `capability` — closed structured capability class
    `file_read | file_write | command | network | remote | credential | payment | hard_delete | external_send | unknown`;
  - `target_summary` — bounded human-readable summary of the structured target;
  - `paths` — canonical workspace-relative target paths validated by the shared canonical
    predicate (at most 400 characters, matching approval-detail contracts; rejects Windows
    aliases such as trailing dots/spaces, reserved device names, streams, wildcards and
    backslashes); `outside_workspace` when the agent explicitly requested a path outside the
    workspace; structured `file_read`/`file_write` requests without concrete paths are
    checkpoint-only;
  - typed optional `network`, `remote`, `credential`, `payment` and `external_send` metadata
    (`remote` includes provider/operation/branch/protected_branch).
- **No keyword/regex classification**: `services/ailora-runner` deletes `PAYMENT_RE`,
  `HARD_DELETE_RE`, `EXTERNAL_SEND_RE`. Classification uses only ACP `toolCall.kind`
  structural values, `toolCall.locations`, and explicit structured `rawInput` fields
  (`capability`, `payment`, `delete.hard`, `external_send`, `credential`, `remote`, `network`,
  `path`/`paths`, `target_summary`). Titles and command strings are display-only and never
  determine capability, risk or red-line status. Path lists and lengths are never silently
  truncated: more than 32 unique paths or a path over 400 characters fails closed as
  `unknown`/outside-workspace. Raw relative candidates are validated by the canonical
  workspace-relative predicate before any lexical resolution (`./`, `..`, repeated/trailing
  separators, whitespace padding and Windows aliases fail closed instead of being collapsed),
  and non-array locations, empty/non-string location entries or workspace-root-resolving
  targets are malformed rather than silently dropped. A delete with no explicit `delete.hard === false` declaration is
  never downgraded to `file_write`: it is `hard_delete` when hard is declared true and
  otherwise `unknown` with a red-line marker. Contradictory typed metadata (for example
  `capability: 'file_write'` alongside `payment`, `credential`, `remote`, `network` or
  `external_send`, or `risk_tier`/`red_line`/`red_line_reasons` that disagree) is rejected by
  the protocol schema and also forces protected checkpoint handling on the server and runner
  local boundary without consulting any grant; structured project capabilities cannot carry
  protected typed metadata at all. Goal `base_rel_path` and project `allowed_subpaths` use
  the same canonical workspace-relative predicate as runner paths. Workspace roots are capped consistently at 1000 characters
  across runner config, profile hints and permission payloads.
- **Backward compatibility**: `context` is optional. Requests without it (older runners or
  ad-hoc ACP agents) keep the existing `runner_permission:<request_id>` human checkpoint flow;
  the server never auto-approves an unstructured request.
- **Runner local boundary**: `evaluateLocalPermission` still runs before any server request;
  only explicitly configured read-only kinds may be auto-approved locally, and red-line
  requests (payment, hard delete, external send, credentials, remote write/push) always
  round-trip to the server. `RunnerPermissionDecisionMessageSchema` gains an optional
  `decision_source: 'grant'` marker; the server omits the field for user decisions (absent
  means user) so older paired runners with strict schemas keep resolving human checkpoints,
  and only grant auto-approvals carry `'grant'`. The runner accepts a grant approval only when
  the structured context is an in-workspace `file_read`/`file_write`/`command` capability
  that is not red-line; pathless `file_read`/`file_write` contexts are neither locally
  auto-approved nor accepted as grant approvals (only `command` may be pathless). A
  `grant`-sourced approval for any red-line or non-project capability is rejected locally. A server conclusion therefore never bypasses the runner's local
  capability boundary. Explicit user decisions (no source or `user`) still authorize red-line
  checkpoints as before.
- **Server evaluation and workspace binding**:
  - `AcpWorkerBackend` validates `context.workspace_path` as a canonical absolute directory path
    (no `.`/`..`/wildcards/trailing separator, no mixed separators, and POSIX backslashes are
    rejected rather than reinterpreted) that equals one of the paired device's registered
    `allowed_workspaces` roots and the dispatch's selected workspace; mismatch is denied
    (`runner_workspace_forbidden`). Dispatch selection validates metadata workspace hints,
    profile defaults, auto-selected workspaces and pending-dispatch owner workspaces against
    canonical allowed roots and fails with `ERR_RUNNER_WORKSPACE_UNSAFE` for subdirectories,
    outside paths or invalid forms; a valid canonical metadata `workspace_hint` matching an
    allowed root is adopted as the selected dispatch workspace in owner, pre-selected and auto
    selection (disagreement with pinned metadata fails with `ERR_CONFLICT`). The runner configuration and `resolveWorkspaceRequest`
    likewise require an exact canonical `allowed_workspaces` root (no subdirectory/subpath
    profiles or dispatch workspaces).
  - In-workspace `file_read`/`file_write`/`command` requests map to typed `runner_file_read`,
    `runner_file_write`, `runner_command` use cases evaluated by `PermissionEngine` through the
    existing project capability (`connector: 'sandbox'`, `detail.runner_device_id` +
    `detail.workspace_path` + canonical workspace-relative `required_paths`). A matching
    `project` grant must bind the exact `runner_device_id` and canonical `workspace_path`
    (from runner-reported `allowed_workspaces`, never a client-invented path) and cover every
    requested path (and `allowed_subpaths` when present). Runner-workspace
    `allowed_subpaths` grants sort ahead of broader grants by the longest subpath that actually
    covers the requested path(s), with extra/unrelated subpaths tie-breaking lower. Runner
    targets and Goal targets are structurally separate: a Goal-bound run's runner request never
    matches its Goal `project` grant, and a Goal request never matches a runner-workspace grant
    (only exact target kind matches). Matching requests are auto-approved and audited
    (`permission.auto_allowed` + `runner.permission.auto_approved`).
  - Out-of-workspace paths and out-of-allowlist/dispatch workspace requests are deterministic
    denials (`workspace_path_outside`, `runner_workspace_forbidden`), as are same device +
    same workspace out-of-scope project paths; other workspace/device targets fall through to
    the ask/offer flow above.
  - Structured project requests with no matching grant and no `permission_mode='ask'` use the
    existing approval card flow: the server generates a runner-workspace `project` offer
    (`target_kind: 'runner_workspace'`, binding the exact device + workspace root) in
    `autonomy_offers`; the user can approve once or choose the handover offer. Selecting the
    offer creates the grant through the standard server-only offer path. In `ask` mode,
    legacy/unstructured requests and all protected capabilities keep human checkpoints.
  - Pending permission resumption is bound to the active dispatch owner (`deviceId`,
    `profileId` and canonical `workspace`) reported by `RunnerRegistry.pendingPermissionOwner`;
    `AcpWorkerBackend` never re-selects another online runner for a pending request and fails
    closed on conflicting pinned metadata, missing owner/profile, or workspace mismatch
    (`ERR_CONFLICT`, `ERR_RUNNER_PROFILE_UNAVAILABLE`, `ERR_RUNNER_WORKSPACE_UNSAFE`). The
    owner-bound selection is audited with reason `dispatch_owner`. Another eligible device that
    appears later, and any grant active on that other device/workspace, is never evaluated,
    consumed, or sent a permission decision for the owner's request.
  - Structured runner approval interruptions persist the dispatch owner/request fields
    (`runner_device_id`, `runner_profile_id`, `runner_dispatch_id`,
    `runner_permission_request_id`, `workspace_path`) in the approval's durable
    `action_context`. When the run resumes after a structured runner approval, `AcpWorkerBackend`
    checks whether that dispatch still has a live pending permission; if the live dispatch is
    gone (for example after a server restart or lost runner connection), it fails closed with
    `ERR_RUNNER_DISPATCH_MISSING` before selecting any device, evaluating any grant, or
    creating a fresh dispatch. Legacy runner-use-case `resumedApprovals` are guarded the same
    way when no repair idempotency key is present. If a pending permission resume is already
    aborted, the server cancels the dispatch and returns `cancelled` before grant evaluation,
    grant consumption, or auto-approval audit. Approval lookup and consumption for structured
    runner requests are bound to the exact `runner_permission_request_id` stored in
    `action_context`; an unconsumed approval for a different structured request cannot satisfy
    the resumed request. Reissuing an expired approval copies its `action_context` and
    `autonomy_offers`, preserving the structured binding and any server-generated offers.
  - One `permission.denied` row records each deterministic runner denial (the engine writes the
    row and receives backend/dispatch/request metadata through `audit_metadata`; no second
    runner-specific denial row is appended). If the runner ends `failed` or `cancelled` after
    such a denial, the ACP backend reports `ERR_POLICY_DENIED` with the denial feedback instead
    of a generic runner failure.
  - `network`, `remote`, `credential`, `payment`, `hard_delete`, `external_send` and `unknown`
    capabilities never match a project grant: `PermissionEngine` treats them as protected or
    unclassified boundaries and returns a checkpoint (or a deterministic denial for malformed
    workspace/scope context). Push to a protected branch is represented by structured
    `remote.protected_branch` / `remote.operation` metadata and never auto-allowed.
  - Revoking the runner-workspace grant makes subsequent structured requests fall back to the
    approval/checkpoint path; no cached grant state exists in the runner. Revoking the paired
    runner device itself (`revokeRunnerDevice` / `DELETE /api/runner/devices/:id`) also revokes
    every active `runner_workspace` project grant bound to that device and expires its pending
    `runner_file_read`/`runner_file_write`/`runner_command` approvals in the same transaction
    (with `autonomy_grant.revoked` / `approval.expired` audits and `settings.updated` /
    `card.updated` events), so Settings never lists an authorization for a removed device and a
    stale approval card cannot be approved into a new grant. `createGrantFromOffer` revalidates
    that the runner device is still active and the workspace remains within its configured
    `allowed_workspaces` root, failing closed with structured `ERR_APPROVAL_DENIED`
    (`reason_code: 'approval_invalid'`, `policy: 'runner_device_inactive'`).
  - Runner permission requests without `context` never reach server grant auto-approval.

### 3. A2A controlled delegation and non-escalation

- Keep the existing endpoint allowlist (`AILORA_A2A_ALLOWED_ENDPOINTS`), HTTPS-only endpoint
  normalization (no credentials/query/fragment), Agent Card same-endpoint checks, outbound
  SSRF guard (redirect/private-IP/response caps), untrusted external-content wrapping, and
  `external_unmetered` billing/audit. No auto-discovery or unconfigured endpoint is added.
- A2A task delegation is bound only to the preconfigured endpoint scope resolved by the
  backend; task metadata may select among configured endpoints/target agents but can never add
  an endpoint, credential handle, grant, or local approval. The backend records a
  `worker.runtime.a2a.delegated` audit entry binding run/task/provider/endpoint/billing mode.
- `input-required` remains a durable human checkpoint, and a resumed user comment is sent only
  to the same remote task; remote messages cannot create or widen local grants/approvals or
  invoke local tools. Existing local `autonomy_grants` (project/read/email/package/site) are
  never consulted as A2A delegation scope and never authorize unconfigured endpoints.
- Phase 3 uses offline protocol/fake-server integration tests only; real A2A network
  integration remains separately user-authorized work.

### 4. Plain-language runner project scope and role context

- `listActiveAuthorizations` renders a runner-workspace project grant with human wording
  `项目：<workspace name>（设备 <device name>）` / `Project: <workspace name> (device <device name>)`
  and a concise detail path, resolving the device from `runner_devices` (no internal ids in
  the user-facing label). No new Settings tabs or top-level entries are added.
- §3.7 review: main/worker prompts and tool descriptions stay concise and consistent; the
  worker tool contract explicitly documents the `ERR_POLICY_DENIED` shape and safe
  replanning; the read-only verifier/evaluator prompt and packet receive no permission,
  grant, approval or checkpoint policy. `AILORA_HANDBOOK_VERSION` is bumped to `1.14.0` (later `1.15.0` by the ADR-0083 follow-up) and
  `docs/18-ailora-self-handbook.md`, `docs/core/03-security-privacy.md`, `docs/17` and the
  manual index are synchronized.

## Alternatives Considered

- **Regex/keyword command classifiers in the runner** — rejected: unbounded bypasses,
  command-variant arms race, and forbidden by ADR-0083's capability-boundary model.
- **Accepting a `grant` server approval in the runner without local checks** — rejected: a
  compromised/miswritten server verdict could auto-approve a red-line request. Local
  evaluation remains authoritative for its boundary and rejects grant-sourced approvals
  outside structured in-workspace project capabilities.
- **New denial retry threshold or model reviewer** — rejected: arbitrary numeric gates and
  extra models add cost/prompt debt; existing worker fuses already stop repeated non-progress.
- **Putting runner project grants into a new settings page/button** — rejected: existing
  server-generated approval offers and the Settings permissions list are sufficient surfaces,
  and ADR-0081 forbids new top-level entries/tabs.

## Consequences

- Workers can recover deterministically from out-of-scope denials without interrupting the
  user, while every denial is auditable and existing fuses still stop loops.
- ACP runner project autonomy becomes reachable through the standard approval-offer flow;
  runner permission requests are structured, fail-closed on missing context, and unable to
  bypass local workspace/red-line boundaries.
- Backup/restore keeps excluding `runner_devices` and pairing codes (ADR-0071); restore skips
  any incoming `runner_workspace` grants (`autonomy_grants_runner_workspace_skipped`) and
  clears pre-existing target-database runner-workspace grants alongside deleted devices
  (`runner_workspace_grants_cleared`) because restored devices must re-pair with new ids, so
  no orphaned active authorization remains.
- No database migration, new dependency, new tool count, or new UI entry is introduced.
- Old runner permission payloads remain valid and checkpointed; clients/tests must adopt the
  structured `context` contract for new autonomy behavior.
- **Residual risk (accepted)**: ACP agents that send only `toolCall.kind: 'execute'` plus a raw
  command string without structured `payment`/`delete`/`credential`/`remote`/`external_send`
  metadata are classified as `command` and may match an active runner-workspace project grant.
  Missing permission context still fails closed to a human checkpoint; malformed or
  contradictory wire payloads are rejected by the protocol schema, and invalid/noncanonical
  server-side context is deterministically denied.
  This is the deliberate consequence of deleting keyword/regex classifiers; such agents must
  emit structured metadata for red-line operations, and the runner's local boundary still
  vetoes any grant-sourced non-project approval. The offer copy describes red-line categories
  that are structurally classified; it is not a claim to detect unstructured commands.
