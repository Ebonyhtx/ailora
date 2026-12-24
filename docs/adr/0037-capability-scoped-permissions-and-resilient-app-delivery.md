# ADR-0037: Capability-Scoped Permissions, Own-Workspace Auto-Allow & Resilient App Delivery

- **Status**: Accepted (2026-12-16)
- **Amended by**: ADR-0083 (capability switches replaced by unified `autonomy_grants` + `PermissionEngine`; removed dead read_docs/read_feed and fake local-auto preference; own-workspace default-allow retained)
- **Date**: 2026-12-16
- **Domain**: Approval / Interaction / Agent Core / Worker / Web UI / Protocol / DB / Testing
- **Amends**: ADR-0029 (permission boundaries), ADR-0031 (scoped preauthorization), ADR-0033/0034 (app verification & delivery), ADR-0036 (real-model acceptance flow)

## Context

A real user session in the WSL preview surfaced a cluster of product-level failures that all
shared one cause: backend safety mechanics leaked into the user's conversation instead of being
absorbed by the product/agent:

1. Asking "你能干什么" briefly showed a reply that was replaced by another message. The post-turn
   completion validator treated ordinary capability statements/offers as claimed completed actions
   and triggered a `replace: true` repair stream frame.
2. Asking Ailora to create three simple HTML apps produced approval cards and repeated
   browser-verification prompts. Own-workspace reversible work (writing files, running build or
   self-check commands inside the run's own `tasks/<run-id>/` workspace) was being treated like an
   external side effect.
3. When the WSL preview had no managed-browser CDP sidecar, app delivery failed closed and the
   raw worker failure string ("浏览器校验暂时不可用…") appeared verbatim in chat as if it were
   Ailora speaking. A failed background task must report back to Ailora, who owns the reply.
4. Settings exposed raw approval history in a "长期放行 / 已记住的放行" list (four indistinguishable
   "运行命令" rows with "收回" buttons), duplicating backend approval/consumption records and
   conflicting with the per-capability model users expect.
5. Approval card copy was engineering-oriented and did not clearly distinguish one-time decisions
   from scope-level permission, nor explain that own-workspace work is never asked about.

## Decision

### 1. Capability-scope permissions instead of per-record history

- Migration `0014_capability_grants.sql` adds `capability_grants` keyed by the exact
  `(connector, destination, use_case)` tuple with a partial unique index for active rows
  (`revoked_at IS NULL`), `source_approval_id`, `granted_by_device_id`, `use_count`,
  `last_used_at`, and audit columns (`created_at`, `updated_at`, `revoked_at`).
- `PreapprovalStore.createCapabilityGrant` deduplicates/merges by that tuple inside a single
  transaction (`capability_grant.merged` vs `.created` audit rows), rejects wildcard destinations
  and non-delegable safety red lines (payments, permanent deletes, external sends), and never
  stores credentials. Grant eligibility is an **explicit read-only allowlist**
  (`GRANTABLE_CAPABILITY_USE_CASES`: `worker_web_fetch`, `worker_web_search`,
  `interaction_web_read`, `read_docs`, `read_feed`); every other use case — including
  `browser_click`/`browser_type`/`browser_navigate`, `external_http_agent`, arbitrary MCP tool
  names (`transfer_funds`, `charge_card`, …) and unknown future scopes — fails closed and
  requires a fresh per-action approval. `consumeCapabilityGrant` validates/consumes atomically
  (`capability_grant.used`), while `revokeCapabilityGrant` records `capability_grant.revoked`.
  Routine-bound pre-approvals (`create`/`consumeForRoutineAction`), `remember_scope` and
  `remember_for_routine` apply the same allowlist.
- `ActionAuthorizer` resolves in this order: **own-workspace reversible auto-allow** → explicit
  approval → approved run grant → active capability grant → routine-bound pre-approval
  (only in `permission_mode="auto"`). Any unresolved non-exempt action still throws
  `ERR_APPROVAL_REQUIRED`.
- Approval slips offer `以后同范围都准许` only for non-high-risk, allowlisted capability scopes,
  with mutually exclusive semantics: non-routine slips set `allow_scope_grant` and accept with
  `remember_scope: true` to create/merge one global capability grant; routine-bound slips set
  `allow_remember` and accept with `remember_for_routine: true` to create an action-capped,
  routine-bound pre-approval (ADR-0031); a card never advertises both flags. High-risk approval
  decisions and non-allowlisted scopes reject `remember_scope`/`remember_for_routine`.
- Settings (`权限与凭据`) exposes **capability switches only** (`已允许的能力`): one human-readable
  row per merged capability scope with a single revoke action, an always-visible compact
  count/empty line, and **no** approval/consumption history list, no raw `运行命令` rows, and no
  `长期放行`/`已记住的放行` labels. Legacy own-workspace sandbox pre-approvals are hidden from the
  user list too. The page lean toward a capability checklist (ADR-0037 follow-up): redundant
  eyebrow labels and multi-layer descriptions are removed, the card title is `默认策略` for web
  reading + fixed hard stops, merged rows are object-centric (`读取网页 · example.com`) with a
  `定时任务授权 · 已用 n/m 次` sub-line only when a `routine_id`-bound pre-approval exists
  (payment/merchant pre-approvals are excluded from this capability list), and a bottom red
  `恢复默认权限` escape hatch (two-step confirm) revokes all active capability grants and
  pre-approvals through `POST /api/permissions/reset`. Safe-storage account names are masked in
  the list. APIs: `GET /api/capability-grants`, `POST /api/capability-grants/:id/revoke`,
  `POST /api/permissions/reset`.

### 2. Own-workspace reversible work is default-allow

- `approval/preapproval.ts` defines `OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES` and
  `isOwnWorkspaceReversibleSandboxAction`: sandbox connector actions that only write/build/check
  inside the current run's own `tasks/<run-id>/` workspace, with non-high risk and non-delegable
  use cases excluded, authorize as `mode: 'own_workspace'` without creating approval rows,
  cards, or capability grants.
- File writes/edits/patches were already workspace-confined (`worker/file-ops.ts`,
  `resolveWorkerFile`); sandbox execution still requires the shared broker token and broker-side
  HMAC approval envelope (`auto:` / `cap:`-aware receipts). External sends, payments, permanent
  deletes, network/browser actions, and other connectors remain approval-gated.
- Consequently simple app creation/delivery never shows approval cards and never adds capability
  switch rows in Settings.

### 3. App verification has a deterministic offline floor, but real browser errors still fail

- `verifyInteractiveAppHtml` keeps static validation (size cap, CSP/eval ban, JS parse,
  interactive controls hint) as the deterministic floor. When no BrowserSessionManager/CDP sidecar is
  available (no bridge, unavailable engine, or transport exception), it falls back to static
  verification with `verifiable: true`, `smokeTestedInBrowser: false`, and an explicit warning
  recording why browser smoke was skipped. Apps become deliverable in minimal/WSL deployments
  instead of dead-ending.
- If the managed browser does run and reports real errors, delivery still fails and the worker
  receives the errors to fix; `smoke_test_html` remains required before publish. This changes the
  former "browser unavailable ⇒ fail closed" behavior (ADR-0034) into "real browser errors fail;
  absent browser uses the static floor".

### 4. Failed workers report to Ailora, never to the user

- `interaction/run-feedback.ts` adds `composeAiloraFailureReply` and
  `containsInternalFailureLeak`: a failed delegated task's internal summary is fed privately
  (`<internal_failure_note trust="private">`) to the main model (fast tier when available) to
  write a short, warm, honest Ailora-voiced reply. Raw errors, tool names, loop guards, sandbox/
  browser/verification jargon, codes, and stack traces are forbidden; any leak falls back to a
  deterministic Ailora-voiced template. `built-in-sops.ts` uses this reply as the failure override
  before posting/delivering, so the worker failure is handled by Ailora rather than dumped to
  chat.
- The post-turn completion validator (`interaction/turn-validator.ts`) now requires explicit
  completed-action morphology and exempts ability/offer contexts (`你能干什么` etc.), preventing
  false-positive repair replacements and the visible message flash.
- Provider control markup (`<｜｜DSML｜｜...` malformed tool-call fragments and stray trailing
  `<summary>` wrappers from OpenAI-compatible relays) is stripped deterministically at every
  text boundary: `stripModelControlMarkup` in `ModelGateway.generateText`/stream finalize, the
  streaming `ModelMarkupStreamFilter` in `ReplyStreamSanitizer`, worker finish summaries and
  `sanitizeWorkerSummary`, handoff summaries, run-reply posting, and read-time sanitization of
  legacy message/run rows. Legitimate HTML (`<details><summary>…`) is preserved.

### 5. Verification

- Regression coverage: `agent-core.test.ts` (validator ability/offer guard: real completion
  claims like `我帮你写好了。`/`我把文章写完了。`/`报告做完了。`/`我帮你写好文章了。`/`给你做好应用。`
  are flagged, completion claims followed by a separate question clause
  (`我帮你写好了，你看看行不行？` etc.) remain flagged, direct questions like `文章做好了吗？`
  stay exempt, and capability statements with a tail predicate (`帮你写好文章、做好应用，这些都可以。`)
  stay exempt),
  `audit-hardening.test.ts` (own-workspace auto-allow vs external approval),
  `browser-verify.test.ts` (static fallback when sidecar unavailable; real browser errors fail),
  `db.test.ts` (migration 0014), `interaction.test.ts` (capability grant merge/revoke,
  explicit-allowlist rejection of `browser_click`/`external_http_agent`/`transfer_funds`/unknown
  MCP tool names, permission reset, Day-0 preview/reset clearing grants + pre-approvals +
  connector policies + `approval_policy_v1`, failure voice leak guard incl. Chinese incident
  phrase and lowercase English, legacy `summary_md` read-time sanitization on `/api/runs` and
  routine detail history), `message-time.test.ts` (DSML/trailing-summary stripping and split-chunk
  streaming suppression while preserving paired `summary` HTML and tags containing literal `dsml`),
  `preapprovals.test.ts` (routine approval cards set only `allow_remember`, never
  `allow_scope_grant`), `worker.test.ts` (appMode persists implicit `interactive-app` skill slug
  and records terminal outcomes only; cancelled unwinds record nothing; worker summary DSML
  cleanup), `web.test.tsx` (Settings capability switches only, compact
  empty state, routine sub-line only for routine-bound grants, payment pre-approvals hidden,
  reset confirm, non-routine approval slip `以后同范围都准许` calls `rememberScope: true`,
  routine approval slip calls `rememberForRoutine: true`, Footprint `验收未通过` label, Request
  detail hides raw `mcp:` ids and internal `tasks/...` paths, watch archived views).
- E2E: `scripts/e2e-live.mjs` adds S10 capability-tab assertions and S13 Watch lifecycle/capability
  switches; `scripts/e2e-agent.mjs` asserts app runs create zero approvals, no raw worker error
  leaks into chat, persisted messages/runs/handoffs contain no leaked provider control markup,
  capability Q&A stability, approval slips offer scope grant and deny creates no grant, Settings
  shows capability switches only (A01–A17).

## Consequences

- Simple local work is fast and quiet; the only approval prompts left are for genuinely external
  or irreversible actions, and read-only web scopes can become one revocable, merged capability
  switch; every other scope stays per-action.
- Existing deployments migrating to schema `0014` gain `capability_grants`; legacy pre-approval
  ledger semantics remain for routine-bound grants and payments. Day-0 reset returns permission
  state (grants, pre-approvals, connector policies, `approval_policy_v1`) to defaults too.
- Real browser verification still gates app quality whenever a sidecar is available, while
  minimal deployments degrade transparently with an explicit `smokeTestedInBrowser:false` warning.
- A failed run can no longer dump internal error strings into the user stream; failure wording is
  owned by the main agent and guarded deterministically.
