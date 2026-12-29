# ADR-0112: Dedicated Chrome Tab-Group Companion v2.1 & Browser Security Closures

- **Status**: Accepted (2026-12-29)
- **Deciders**: Ailora Core Engineering
- **Area**: Protocol / Approval / Orchestrator / Worker / Interaction / Chrome Extension / Testing

## Context

An independent security and UX audit of `main` (`6768f5f`, post ADR-0109) uncovered a critical regression in the Chrome extension v2 companion boundary (S3) alongside five unresolved browser/WebSocket security defects (B2, B3, B5, B6, B8):

1. **S3 — Unbounded Companion Scope & Missing Red-Line Enforcement**:
   - ADR-0109 defaulted `companionEnabled = true` and silently granted every active browser tab the user switched to (including banking, email, cloud consoles), logging visited origins/titles to the VPS.
   - `assertUrlAllowed()` added blanket `companionPublicNav` auto-expansion for `extension-tab`, letting any prompt-injected page instruct the worker to navigate across origins with the user's real cookies.
   - `PermissionEngine` Step 4 (`extension_tab_companion`) auto-allowed `browser_click` and `browser_type` without inspecting structured effects, while `browser_delete`, `browser_send`, and password/credential-field interception did not exist in `browser-session-manager.ts` despite Side Panel UI promising confirmation before payments, deletes, and external sends.
2. **B2 (`external-tools.ts`)**: `browser(list_credentials)` returned `personal_vault_items` metadata without checking `inbound_email` taint, `connectorPolicy.assertNotDenied('browser')`, or active skill `allowed_tools`.
3. **B3 (`browser-session-manager.ts`)**: `performAction`, `closeSession`, and `fillCredential` checked cross-run session ownership only for `inbound_email` runs, permitting any agent run to hijack or close another run's active browser session.
4. **B5 (`browser-session-manager.ts`)**: Cloud browser SSO login redirects during `user_takeover` did not synchronize the new verified public origin into `allowed_domains_json`, causing `handback` to fail with `ERR_SSRF_BLOCKED`.
5. **B6 (`browser-extension-bridge.ts`)**: Extension grants and `dispatchAction` looked up tabs only by numeric `tab_id` (ignoring `token_id`), allowing collisions across multiple paired Chrome browsers.
6. **B8 (`auth.ts`)**: Cookie-authenticated WebSocket upgrades skipped `assertOriginAllowed` when `Origin` was absent (CSWSH risk) and accepted arbitrary `Host` header fallbacks even when `allowedOrigins` was explicitly configured.

## Decision

1. **Dedicated `Ailora` Tab-Group Companion Isolation (Extension v2.1)**:
   - Replace silent all-tab auto-granting with explicit **`Ailora` Chrome Tab Group** scoping. Switching to unrelated tabs outside the `Ailora` group never grants them and never reports their origins/titles to the server.
   - Users add/remove tabs via the Side Panel toggle ("加入 Ailora 标签组" / "移出标签组") or by dragging tabs into/out of the `Ailora` tab group; tabs newly opened by Ailora inside a companion session inherit the `Ailora` group. Removing a tab from the group immediately revokes its bridge grant and detaches `chrome.debugger`.
   - Add a persistent **Never-Share Sites** (`neverShareHosts`) blocklist in extension storage & Side Panel: matching hosts are never granted and are immediately revoked if navigated to.
   - Inside an `Ailora`-group tab on its granted/allowed origin, ordinary browsing (`click`, `type`, `scroll`, `hover`, `press_key`, `select_option`, `snapshot`, `screenshot`, `wait`, same-origin `navigate`/`back`) remains popup-free.
   - Remove blanket `companionPublicNav` auto-expansion in `browser-session-manager.ts`. Cross-origin navigation to an unauthorized new origin (not already granted in the `Ailora` group or `allowed_domains`) fails closed unless explicitly confirmed or already opened by the user in the `Ailora` group.
   - Add structural DOM/CDP red-line inspection in `background.js` (zero finite keyword lists — pure HTML/ARIA structural facts):
     - Password / credit-card / OTP inputs (`input[type="password"]`, `autocomplete` `current-password`/`new-password`/`cc-*`/`one-time-code`) pause immediately for user takeover (`password_field`).
     - Top-level payment signals or embedded cross-origin payment checkout iframes (`allow="payment"`, payment checkout frames) trigger `verifyPaymentApproval`.
     - Structural form submissions (`form_submit`, `unsafe_http_method`, `delete`, `external_send` derived from HTML form method/action/submit/compose semantics) are returned as structured `effects` and enforced in `PermissionEngine` Step 4 so `extension_tab_companion` only auto-allows non-red-line interactions while payments, deletes, external sends, form submits, and password fields pause for explicit confirmation.
2. **Close B2, B3, B5, B6, B8**:
   - **B2**: Gate `browser(list_credentials)` with `inbound_email` denial, `connectorPolicy.assertNotDenied('browser')`, and active skill `allowed_tools` enforcement.
   - **B3**: Enforce `row.run_id && callerRunId && row.run_id !== callerRunId` on `performAction`, `closeSession`, and `fillCredential` for all `actor === 'agent'` calls (preserving `actor === 'user'` UI control).
   - **B5**: Synchronize non-SSRF public origins visited during `user_takeover` (live navigations and `handback`) into `allowed_domains_json` before `assertUrlAllowed(..., 'agent')`.
   - **B6**: Bind extension-tab sessions to their owning `(token_id, tab_id)` pair (`BrowserExtensionBridge.dispatchAction` accepts optional `tokenId` and matches `(token_id, tab_id)` cleanly; `BrowserSessionManager` records and passes the session's `token_id`).
   - **B8**: Require a valid `Origin` header on all Cookie-authenticated WebSocket upgrades in `authenticateWsUpgrade` and disallow arbitrary `Host` header fallback when `allowedOrigins` is explicitly configured (except loopback/same-scheme configured hosts).

## Consequences

- Unrelated browser tabs (banking, email, cloud consoles) are never silently exposed or logged to the VPS.
- Companion workflows inside the `Ailora` tab group remain fluid without per-click approval spam, while cross-origin jumps, password fields, payments, deletes, and external sends are genuinely intercepted.
- Multi-browser tab IDs, cross-run browser sessions, SSO handbacks, credential listings, and Cookie WebSockets are hardened fail-closed.
