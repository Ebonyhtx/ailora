# ADR-0046: Tiered Browser Approval, Session Grants & Package-Install Approval

- **Status**: Accepted and implemented (2026-12-17)
- **Amended by**: ADR-0083 (browser session grants migrated to `site`, package install `package_set`/`project` scopes, npm fallback removed for install identity, browser keyword classifier demoted to fail-closed auxiliary pending Phase 2 structured effects); **ADR-0086 §2 (2026-12-25)** — amends §4: moves task-workspace `worker_package_install` with validated deterministic manifest identity back to own-workspace reversible auto-allow behind controlled package registry + sandbox isolation, retiring per-package approval cards and `package_set` grants; **ADR-0088 (2026-12-25)** — supersedes §4: retires `package_install` and `worker_package_install` in favor of the generic isolated build sandbox (`network_profile: 'build'` behind the SSRF-guarded egress proxy)
- **Date**: 2026-12-17
- **Domains**: Approval / Orchestrator / Capabilities / Worker / Interaction / Protocol / DB / Web UI / Testing
- **Amends**: ADR-0023 §7, ADR-0037 (capability allowlist + own-workspace auto-allow), AGENTS.md §3.2 / §2.3
- **Related**: ADR-0045

## Context

The 2026-12-17 audit found the browser and sandbox approval boundaries did not match the
approved product model:

1. `BrowserSessionManager.verifyActionApproval` applied `ActionAuthorizer` only when the browser
   connector policy was `ask`. When the policy was `allow`, every agent `click`/`type` was
   auto-allowed, including checkout/pay buttons, sending messages, and deleting data; the
   safety red lines (`approval_policy_v1.external_message = always_ask`,
   `payment_and_delete = always_once`) existed in settings/policy loading but were not consulted
   by the browser action path.
2. Benign browser interaction under `ask` required a per-action approval card every click and
   every field type, creating approval fatigue. The user approved a tiered model: under `allow`,
   benign `click`/`type` are default-allowed; only detected payment, external-send and delete
   intents force explicit approval and are never covered by a standing authorization; users can
   grant a session-scoped authorization for the same site + same task + same action class.
3. `worker_package_install` remained in `OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES`, so
   package installation without any approval card conflicted with the tool description
   ("Requires worker_package_install approval") and with the product rule that dependency
   installation needs consent. The user approved removing it from default-allow while allowing
   a package-scoped remembered grant.

Biometric server-side enforcement is a separate follow-up round and is explicitly out of scope
for this ADR.

## Decision

### 1. Browser action intent classification

`BrowserSessionManager` classifies agent `click`/`type` requests before connector-policy or grant
resolution using selector, typed text, current URL, and snapshot flags:

- **payment**: snapshot `looks_like_payment`, payment-like URL path, or explicit pay/checkout/
  purchase words;
- **delete**: explicit delete/remove/trash/erase/deactivate/close-account words;
- **send**: explicit send/submit/publish/share/post/reply/comment/upload/invite/transfer words;
- **none**: everything else.

Classification fails closed toward a red-line intent when words are ambiguous. The detector is
deterministic (no model call) and sits beside the existing payment URL/snapshot checks.

### 2. Tiered approval matrix

| Connector policy | Benign `click`/`type` | Detected `send`/`delete` | Detected payment |
| :--- | :--- | :--- | :--- |
| `allow` | Default allow (no approval card) | Forced fresh per-action approval (`browser_send` / `browser_delete`, `high`, `once` only; no preapproval, capability grant, routine preapproval or session grant) | Forced fresh per-action payment confirmation (`browser_purchase`, `high`, `once` only; existing ADR-0023 range-bound merchant/amount preapproval envelope + 15-minute fresh once confirmation; no standing/session/capability/routine grant) |
| `ask` | Approval required unless a valid session grant exists for `(run_id, site, action_class)`; approval card offers once / session grant / deny | Same forced red-line path as `allow` | Same forced payment path as `allow` |
| `deny` | Blocked | Blocked | Blocked |

- `send`/`delete` use distinct use cases `browser_send`/`browser_delete` so an earlier benign
  `browser_click` run grant cannot authorize them.
- `ActionAuthorizer` never consumes routine preapprovals for `high` risk. Capability grants are
  already skipped for high risk; browser red-line use cases are additionally not in any
  grant/allowlist.
- `approval_policy_v1.external_message` and `payment_and_delete` are now read on the browser
  execution path as fixed red-line sources. They remain non-togglable.
- Human-direct actions through the authenticated `POST /api/browser/sessions/:id/actions`
  endpoint (`actor=user`) are the user's own decision and skip agent approval gating for
  benign/send/delete actions; the payment red line and preapproval/once confirmation still
  apply to every actor.

### 3. Browser session grants

Migration `0022_browser_session_grants.sql` adds `browser_session_grants`:

- keyed by exact `(run_id, site, action_class)` where `action_class` is `click` or `type`;
- carries `source_approval_id`, `granted_by_device_id`, `created_at` and `revoked_at`;
- only created when an authenticated out-of-band `POST /api/approvals/:id/decide` request for an
  approved browser `browser_click`/`browser_type` approval includes
  `remember_browser_session: true`; high-risk/red-line or non-browser approvals reject it;
- never stored for `send`/`delete`/`payment`; revoked/inactive rows never match; no wildcard
  site matching (exact hostname);
- the approval card payload carries `allow_browser_session: true`; the web slip shows a
  session-scoped secondary action (`本次任务内同类操作都准许`) and sends
  `remember_browser_session: true`. The original approval is still a fresh `once` grant for
  the triggering action; later matching actions are audited as `browser.session_grant.used` (create/revoke emit `browser.session_grant.created` / `browser.session_grant.revoked`).
- Active rows are listable via `GET /api/browser-session-grants`, revocable per row via
  `POST /api/browser-session-grants/:id/revoke`, and revoked by `POST /api/permissions/reset`.
- `remember_browser_session` rejects routine-bound approvals.

### 4. Package install approval and package-scoped grants

- `worker_package_install` is removed from `OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES`.
- `package_install` computes a deterministic package identity from the target workspace's
  package manager, project name and dependency manifest/lockfile digest
  (`package:<manager>:<name>@<digest16>`), authorizes through `ActionAuthorizer` against that
  destination, and therefore suspends with an approval card instead of running unapproved.
- `ActionAuthorizer`/`SandboxBrokerClient` carry an optional `approval_destination` used only
  for `worker_package_install` while the broker request/token still binds the real
  `tasks/<run-id>` workspace.
- A separate capability-grant allowlist adds `worker_package_install` so an approval card can
  offer `以后同包名都准许` (`remember_scope: true`); the resulting revocable
  `capability_grants` row is keyed by `sandbox` + package identity + `worker_package_install`.
  Generic/routine pre-approvals remain limited to the five read-only scopes. A changed
  manifest/lockfile digest requires fresh approval.

## Consequences

- No new top-level dependency; migration `0022` is forward-only and additive.
- Existing browser tests that expected `allow` to auto-approve payment-like clicks still pass
  because payment was already forced; new tests cover red-line detection under `allow`, benign
  click/type allow, `ask` session grants, revocation, and inability of grants to bypass
  red lines.
- Package install tests now expect an approval request first, then succeed via per-action
  approval or a package-scoped grant, while other own-workspace reversible commands remain
  default-allowed.
- Server-side biometric enforcement for high-risk approvals remains tracked as a separate
  follow-up round.
