# ADR-0064 · Personal Vault Autofill

- **Status**: Accepted (2026-12-18); implementation tracked in Phase 3
- **Scope**: Vault / Capabilities / Orchestrator (browser) / Approval / Interaction / Protocol / Web UI / Docs / Testing
- **Related**: ADR-0023 (browser session manager), ADR-0046 (approval red lines), ADR-0053 (authorization), ADR-0065 (login-state second wave)

## 1. Context

`personal_vault_items` stores free-text `site_url` and has no origin normalization, matching or autofill behavior. Managed browser contexts are ephemeral and have no storage state; the extension can act on the user's logged-in tabs but has no vault access. Protocol and API shapes differ (`site_url`/`username`/`masked_username`). `browser_sessions.site` is hostname-only, blank `allowed_domains` currently allows all public domains, and no UI shows an injection flow.

## 2. Decision

### 2.1 Scope: managed CDP only

- This phase implements credential autofill only through the **managed CDP browser**. Extension tabs do not read or receive vault secrets and cannot trigger autofill; extension login-state export is explicitly deferred to the second wave (ADR-0065).
- Add normalized `origin` (scheme + host + port) to personal vault items while retaining `site_url` for display/compatibility; validate on create/update, index it, and align protocol schema with API output (optional/required fields and masked username consistency). Delete/reset/backup still exclude secret values.

### 2.2 Controlled injection path

- Browser session manager gains a controlled action (`fill_credential` or equivalent internal API) where worker/main can request only a normalized target origin + credential item id. The host core resolves the secret via vault inside the trusted boundary and fills the managed; CDP page directly. Plaintext/ciphertext must never enter model context, logs, chat, tool results or event payloads. Redactor registration guards accidental echo.
- Exact origin match is required (explicit subdomain rules require separate approval and design); after navigation/redirects the final page URL is re-validated; cross-origin, iframe and redirect mismatches fail closed. No auto-fill without an exact match.

### 2.3 Approval and audit

- Add use case `browser_fill_credential` (name final in protocol) gated by `ActionAuthorizer` and an out-of-band approval card; high-sensitivity action cannot be auto-remembered; only an explicit site-scoped one-time authorization is allowed (no standing grant unless a future ADR changes it). Approval card shows credential display name/site only, never the secret.
- Destination is bound to the exact current origin rather than hostname suffix; fix blank `allowed_domains` default-allow before shipping autofill. Write `personal_vault.used` audit without secret content. Reject/expire fail closed.
- Boundary prerequisite: managed browser requires the `ailora-browser` sidecar (health/startup coordinated with ADR-0066); when unavailable, fail closed with a readable result and never fall back to extension injection.

### 2.4 UI

- Personal credentials form in Settings accepts/normalizes site origin and displays the matched site; injection uses the existing approval slip/ledger; browser session may show a non-secret "filling credential" state.

## 3. Consequences

- Secrets remain host-side and site-bound; no model ever sees a credential value.
- Extension login state remains out of scope; users on extension tabs continue manually.
- Depends on browser sidecar availability and `allowed_domains` default-deny fix.

## 4. Tests

- Origin normalization/invalid URL rejection/protocol parity; exact match, cross-origin/subdomain/redirect/iframe rejection; blank allowlist deny default.
- Secret never appears in prompt/log/tool result/event; approval required, deny/expiry fail closed; redactor; 2FA/takeover; delete/reset/backup exclusion.
- Managed CDP fill integration and Settings/web/i18n/accessibility tests; readable failure when browser sidecar is absent.
