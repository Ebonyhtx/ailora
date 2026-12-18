# ADR-0064 · Personal Vault Autofill

- **Status**: Accepted (2026-12-18); **implemented 2026-12-18** (managed CDP only; migration `0035_vault_origin_and_browser_hardening.sql`; extension autofill/login-state export remain out of scope per ADR-0065)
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

## 5. Implementation notes (2026-12-18)

- Migration `0035` adds indexed `personal_vault_items.origin` (best-effort backfill for absolute legacy `site_url` values: lowercases, strips paths/queries/fragments and default ports; userinfo/wildcard/empty-host/whitespace forms are left NULL; bare-host legacy rows keep stored `origin` NULL but read projections normalize `site_url` to `https://<host>` (becoming canonical on edit), invalid legacy `site_url` values return an empty `site_url` instead of echoing raw userinfo/wildcard text, and read projections re-normalize any stored origin and reject `*`/userinfo rather than trusting legacy text) and `browser_session_grants.expires_at` (legacy rows backfilled to `created_at + 24h`). `POST/PATCH /api/personal-vault` validate/normalize the site before rotating a vault secret, accept only http/https, and keep secrets out of API/audit output.
- `BrowserSessionManager.fillCredential` requires exact origin equality across request, vault item and current top-level page; `ActionAuthorizer` requires a fresh high-risk `once` `browser_fill_credential` approval bound to the exact origin; engine/preflight (origin, CAPTCHA markers, password field) and host-side `cred://` resolution/redactor registration happen BEFORE consuming the approval so failures do not burn the single-use confirmation; `PlaywrightCdpBrowserEngine.fillCredential` fills only main-frame username/password fields, performs the password assignment atomically inside a main-frame `page.evaluate` task that verifies exact `location.origin` (with synchronous pre/post origin checks), and redacts the secret from every snapshot field (`text`, `title`, `url`, `payment_merchant`) using an encoder closure over raw/component/`URLSearchParams`/URI encodings up to depth two with per-`%xx` case-insensitive matching, tolerant multi-layer percent decoding with UTF-8 byte recovery that survives stray/malformed `%`, invalid UTF-8 bytes and arbitrary percent forms, plus URL origin collapse whenever any direct or decoded reflection remains (and whole-value `[redacted]` if the parsed origin itself contains the secret); the canonical origin normalizer rejects whitespace/control/percent/malformed hostnames, wildcards and userinfo. The Settings Safe Storage form previews the exact normalized origin, rejects invalid hosts inline, and its mobile ScrollArea content is width-constrained to avoid horizontal overflow. `BrowserSessionManager` keeps filled secrets in memory per session only and redacts every subsequent snapshot, handback result, stored session row, browser event, event_log payload and tool result until the session closes; the manager also requires engine preflight support before any approval is consumed. Redirects or origin changes (including an engine origin refusal) mark the session `paused/navigation_blocked` without a success audit. Paused login pages may be filled (the page remains paused for user takeover/2FA); captcha/takeover/rate-limited states fail closed. Successful fills write `personal_vault.used` audit and a non-secret `fill_credential` event; worker tool `list_credentials` exposes only id/name/origin metadata. `PATCH /api/personal-vault/:id` validates `site_url` before writing a rotated vault secret.
- Blank `allowed_domains` is default-deny; browser session sites/grants use normalized origins; session grants expire after 24h (recreating a grant renews an expired or exact-boundary grant while preserving a longer active expiry), hide terminal runs (`completed`/`failed`/`escalated`/`cancelled`) and rows with NULL expiry, and are revocable through `/api/authorizations`; the extension tracks granted origins per tab in local storage, removes tracked Chrome host permissions on tab revoke/close, and clears local pairing token/tracked permissions on self-revoke, offline revoke, or server-sent `token_revoked`; server-side token revocation also sends `token_revoked` before closing the bridge socket (`revoke_token`/`token_revoked` frames on every revoke path), and a revoked bridge socket's later frames are ignored; `GET /api/browser/bridge/status` lists active tokens/grants without token hashes. Login-state persistence/export remains deferred to ADR-0065 second wave.
