# ADR-0053 · Authorization Model Convergence

- **Status**: Accepted and implemented (2026-12-17)
- **Amended by**: ADR-0083 (single `autonomy_grants` ledger and `PermissionEngine` replace capability grants/non-payment pre-approvals/browser session grants; Settings projects `Ailora 自己会做的事`)
- **Scope**: Approval / Capability Catalog / Interaction / Protocol / Web UI / Testing
- **Amends**: ADR-0023 (connector policy), ADR-0031 (scoped pre-approvals), ADR-0046 (browser session / package-install authorization and red lines)
- **Related**: ADR-0037 (capability switches), ADR-0047 (role boundaries)

## 1. Problem

Four authorization stores coexisted (`capability_grants`, `approval_preapprovals`,
`browser_session_grants`, `connector_policies`) and Settings unioned two of them in the
browser, hiding or merging rows client-side. `connector_policies` also implied `allow`/`ask`
for HTTP/MCP even though runtime only checked `deny`, so the stored/displayed policy suggested
a switch that did nothing. There was no single read/revoke contract for authorization entries.

## 2. Decision

### 2.1 Connector policy semantics are honest per connector (5.1-1)

- `browser` keeps the tri-state `allow | ask | deny` policy because it drives runtime behavior
  for benign `click`/`type` (ADR-0046): `allow` default-allows benign interaction, `ask`
  requires an approval (or reuses a same-run/same-site session grant), `deny` blocks. Detected
  send/delete/payment intents always require a fresh high-risk `once` approval regardless of
  policy.
- Every other connector (`http`, `mcp:*`, `sandbox`, `email`, `github`, ...) has only a
  `deny` switch. `PUT /api/connector-policies/:connector` rejects `allow`/`ask` for them with
  `ERR_VALIDATION` (`supported_modes: ['deny']`); legacy stored `allow`/`ask` rows read back as
  the default action-gated mode `ask`, so API/catalog output never reports a fictional `allow`.
  `deny` is enforced at runtime for HTTP/GitHub (host HTTP connector), MCP tool calls
  (`McpRuntimeManager.callTool`, before approval/read-only handling) and sandbox exec/job
  calls (`SandboxBrokerClient`), in addition to browser's tri-state gate.
- The capability catalog documents this distinction for HTTP, BrowserSessionManager and MCP. Public
  HTTP reads, mutating/credentialed calls, approvals and red lines keep their existing gates.

### 2.2 Unified authorization read/revoke view (5.1-2)

- `packages/protocol/src/authorizations.ts` defines `AuthorizationEntry` (`id`, `kind`,
  `connector`, `destination`, bilingual destination labels, `use_case`, `expires_at`,
  `max_actions`, `used_count`, `remaining_actions`, `routine_id`, `run_id`, `site`,
  `action_class`, `created_at`) plus list/revoke result schemas.
- `approval/authorizations.ts` provides:
  - `listActiveAuthorizations(db, { nowMs? })` — read-only projection over active
    `capability_grants` (`revoked_at IS NULL`), active non-payment `approval_preapprovals`
    (not revoked, not expired, not exhausted, no merchant/max_amount/payment use case) and
    active `browser_session_grants`. Legacy internal own-workspace sandbox grants
    (`sandbox` + `tasks/*`) remain hidden because own-workspace reversible work is
    default-allowed. `remaining_actions` is `max_actions - used_count` (or `null` when
    unlimited); preapproval expiry/remaining facts are exposed for UX.
  - `revokeAuthorization({ db, id, actor, nowMs? })` — resolves the id across the three
    underlying tables and delegates to the existing audited store revoke method
    (`revokeCapabilityGrant` / `revoke` / browser-session `revoke`), returning
    `{ ok: true, id, kind, revoked_at }`.
- HTTP: `GET /api/authorizations` returns `{ items }`; `POST /api/authorizations/:id/revoke`
  revokes one entry (authenticated, same session auth as other routes). Existing
  `/api/capability-grants`, `/api/preapprovals`, `/api/browser-session-grants` and
  `/api/permissions/reset` endpoints remain compatible; reset still revokes all three kinds and
  clears connector policies/approval policy.
- Web: Settings `权限与凭据` consumes `authorizations` directly (`SecuritySection`), removing
  the frontend grant/preapproval union and merge logic. Each row renders the readable scope
  label plus kind (`能力授权` / `范围预授权` / `定时任务授权` / `浏览器会话授权`), remaining uses
  and expiry where applicable, and one `收回` action calling the unified endpoint. The section
  keeps `已允许的能力` count, calm empty state, and `恢复默认权限`; payment-range preapprovals,
  internal legacy own-workspace grants, and raw approval history never appear.

### 2.3 E2-1 decision on rememberable reversible writes

Reversible sandbox writes/builds/checks inside the run's own `tasks/<run-id>/` workspace remain
default-allowed through `ActionAuthorizer` (`own_workspace`) and never create approval rows or
capability switches. Per ADR-0067 E2-1 option A, the reversible-write grant **framework** was
implemented ahead of goal-level workspaces. **Amended by ADR-0072 (2026-12-20)**: production now
wires the exact active Goal-workspace resolver and `commitGoalReversibleWrite` single-file CAS
boundary; the historical deny-all stage below is retained for decision provenance:

- The candidate sandbox use cases (`worker_shell_exec`, `worker_shell_job`, `worker_test_run`,
  `worker_build_run`, `worker_acceptance_check`) are recognized as a separate candidate set, not
  added to the live `CAPABILITY_GRANT_USE_CASES` allowlist and never routine-grantable.
- Reversible-write grants require an exact `goal:<goal-id>:<relative-path>` destination binding;
  wildcards, prefixes, absolute paths, traversal and alternate separators are rejected. A target
  resolver must confirm the exact target on both creation and consumption; at this ADR's
  writing the production resolver was deny-all because goal workspace roots/isolation were not
  designed yet (ADR-0072 replaced it with exact active Goal workspace resolution).
- Approval cards carry an optional `allow_reversible_write_grant` flag emitted only when the
  tuple resolves to a configured target; `ActionAuthorizer` attaches the bound target to the
  authorized source, `capability_grant.created/merged/used` audits include the target binding,
  and the unified `/api/authorizations` projection/Settings row/revoke path render
  `可逆写授权` rows once real targets exist.
- No broker path or mount rule is loosened, and no migration is required: the existing
  `capability_grants` tuple/unique index remains the source of truth. Payments, permanent
  deletes and external sends remain non-delegable and always require explicit per-action
  approval; the read-only + `worker_package_install` allowlist stays unchanged.

The goal-workspace integration batch must define its target root/isolation and inject a real
resolver before any production target becomes grantable.

## 3. Red lines preserved

- No approval, payment, delete or external-send red line is weakened; payment preapprovals remain
  range-bound and require a fresh `once` confirmation, and are excluded from user-facing
  capability rows.
- All revocation paths keep their existing `withImmediateTx` + audit/event behavior; the unified
  endpoint adds no bypass and is authenticated by the existing interaction session middleware.
- No schema migration is required: the unified view is a read/revoke projection over existing
  tables (forward-only migrations remain untouched).

## 4. Tests

- `apps/server/src/__tests__/authorizations.test.ts`: connector policy tri-state for browser,
  deny-only rejection for HTTP/MCP, legacy allow read-back as ask, unified list filtering
  (own-workspace/payment/expired/exhausted excluded; routine/global preapproval remaining and
  expiry; package label; browser session grant), per-kind unified revoke and not-found error.
- `apps/server/src/__tests__/human-checkpoints.test.ts`: HTTP `GET /api/authorizations` and
  `POST /api/authorizations/:id/revoke` (authenticated 401/404 checks), plus route-level
  `200`/`400 ERR_VALIDATION` connector-policy semantics for browser/HTTP/MCP.
- `apps/server/src/__tests__/capabilities.test.ts` and `browser-hardening.test.ts`:
  MCP `callTool` and sandbox exec/job calls reject with `ERR_APPROVAL_DENIED` under `deny`.
- `apps/web/src/__tests__/web.test.tsx`: unified Settings list rendering (typed rows, remaining
  uses, expiry, browser session, revoke callback, reset) plus App settings fixture.
