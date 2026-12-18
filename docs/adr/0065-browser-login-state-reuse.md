# ADR-0065 · Browser Login-State Reuse (Second Wave)

- **Status**: Accepted (2026-12-18) as second-wave boundary; prerequisite hardening **implemented 2026-12-18** with ADR-0064; persistent login-state storage/export **not implemented**
- **Scope**: Capabilities / Orchestrator (browser) / Vault / Approval / Interaction / Web UI / Docs / Testing
- **Related**: ADR-0023, ADR-0046, ADR-0053, ADR-0064, ADR-0066

## 1. Context

Managed browser contexts are ephemeral with no storage state; `profile_key` is a placeholder. Browser sessions store hostname-only sites; blank `allowed_domains` allows all public domains; extension revoke does not remove Chrome host permissions; bridge pairing tokens live in plaintext `chrome.storage.local`; session grants lack TTL; the browser sidecar is not started by default. Persistent login-state storage introduces cookie/session confidentiality risk and must not ship alongside basic vault autofill without a separate security review.

## 2. Decision

### 2.1 Timing and boundary

- Login-state reuse is a **second-wave** capability after vault autofill (ADR-0064) and browser sidecar stability. This round records the boundary and performs only prerequisite security hardening, not persistent login-state storage.
- Managed CDP may eventually store site-scoped encrypted storage state only with explicit per-site user authorization. **Extension tabs never export cookies/storageState**, and no extension persistence/export is designed. Extension tabs continue using the user's live browser session interactively without vault/state access.
- ADR-0064's managed-only vault autofill must ship first; this ADR does not block it.

### 2.2 Prerequisites fixed earlier

- **Implemented 2026-12-18 (migration `0035`):** browser session sites/grants normalize to scheme+host+port origin; blank `allowed_domains` defaults deny; extension tracks granted origins per tab in local storage and revoke/close calls `chrome.permissions.remove` for those tracked origins (self-revoke, offline revoke and server-sent `token_revoked` clear local token plus every tracked origin permission); bridge token management exposes extension Side Panel self-revoke (`revoke_token`/`token_revoked` frames) plus authenticated `GET /api/browser/bridge/status` (active tokens/grants without hashes) and `POST /api/browser/bridge/tokens/:id/revoke`, sending `token_revoked` before closing on all server/extension revoke paths, and revoked sockets are closed/ignored; browser session grants carry a 24-hour `expires_at` (legacy rows backfilled from `created_at`, NULL rows treated inactive, expired/exact-boundary rows renewed on recreate without shortening a longer active expiry), exclude terminal runs (`completed`/`failed`/`escalated`/`cancelled`) from active lists, and are listed/revoked through `/api/authorizations`. Extension pairing tokens remain in `chrome.storage.local` plaintext; managed CDP contexts remain ephemeral and no cookie/storageState persistence or export was added.

### 2.3 Second-wave design constraints

- Explicit per-site user authorization; encrypted site-scoped storageState stored in vault or a dedicated encrypted store (not in logs/models/backups unless a future explicit decision); TTL, usage limits, revoke/clear, binding to user/device/site origin; visible Settings authorization/revoke entry.
- Managed Playwright context opens with the stored storageState; every use produces approval/visible state (one-session or site-scoped per this ADR’s future implementation); expiry/revoke invalidates immediately.
- Sidecar startup/health dependency coordinated with ADR-0066; absent sidecar fails closed with a readable prompt.
- Tests (when implemented): origin/subdomain/redirect/cross-site/iframe attack matrix, no cookie leakage into prompt/log/backup, encryption/delete, revocation, TTL, extension permission removal, concurrent/restart recovery, local fixture before any real site.

## 3. Consequences

- No cookie/session persistence risk enters this phase; extension remains non-exporting.
- Second wave requires its own approval/implementation report and security review; this ADR is a boundary record, not authorization to build ahead.

## 4. Tests

- Prerequisite security fixes covered with ADR-0064/0062 browser tests; second-wave persistence tests deferred until that implementation is approved.
