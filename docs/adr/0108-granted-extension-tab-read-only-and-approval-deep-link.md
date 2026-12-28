# ADR-0108: Granted Extension-Tab Read-Only Authorization, Approval Deep-Linking & SPA Feed Interaction

- **Status**: Accepted
- **Date**: 2026-12-28
- **Related**: ADR-0046, ADR-0065, ADR-0083, ADR-0085, ADR-0104, ADR-0105, ADR-0107

## Context

Live end-to-end use of the Chrome Side Panel companion (ADR-0107) on modern full-viewport SPA feeds (such as short-video sites) exposed five interacting defects across authorization, approval navigation, Browser Workspace affordances, and extension DOM control:

1. **Double-gating on explicitly granted Chrome tabs and unauthenticated read-only browsing**:
   - Granting a local Chrome tab from the Side Panel already requires an explicit user gesture, Chrome's native `chrome.permissions.request({ origins: [origin/*] })` dialog, and an authenticated `grant_tab` bridge frame recording an active `browser_tab_grants` row for `(token_id, tab_id, origin)`.
   - Despite that explicit out-of-band grant, `BrowserSessionManager.performAction` still forced a second `ERR_APPROVAL_REQUIRED` card (`查看 <host> 的页面`) for strictly read-only browsing actions (`navigate` same-origin, `snapshot`, `scroll`, `screenshot`, `wait`, `back`) on that exact granted tab.
   - Similarly, unauthenticated cloud Chrome sessions (`server-headless` with no saved `browser_site_states` for the target origin) ignored `approval_policy_v1.web_fetch === 'auto'` for strictly read-only browsing even though `web_fetch` already reads the same public URL under that policy.
2. **Broken Side Panel approval deep-link and invisible pending approvals inside `浏览`**:
   - Clicking `去 Ailora 确认 ↗` in the Side Panel only focused an existing Ailora browser tab without switching away from `浏览` to `对话` or scrolling to the pending approval card.
   - `BrowserWorkspace` displayed no indicator when a browser approval card was waiting in `对话`, leaving users stranded inside `浏览`.
3. **Misleading `接管此标签` dead-end for local Chrome tabs**:
   - Clicking `接管此标签` in `浏览 → 本机 Chrome` opened a standalone `extension-tab` session in `user_takeover` state (`● 你在控制`) with an empty grey canvas that neither displays a live stream nor permits agent control (`user_takeover` actively rejects agent actions with `ERR_BROWSER_TAKEOVER_REQUIRED`).
4. **No-op `scroll`, incomplete `press_key`, and misleading idle indicator in the Chrome extension**:
   - `background.js` `scroll` only called `window.scrollBy(0, ±500)`, which does nothing on full-viewport `overflow: hidden` SPA feeds that advance via nested scroll containers or `WheelEvent` listeners.
   - `background.js` `press_key` omitted standard `code`, `keyCode`, `which`, and `cancelable: true`, so SPA keyboard handlers (for example `ArrowDown` / `ArrowUp`) ignored synthetic keypresses.
   - `showIndicator()` injected `'Ailora 正在操作此标签页 · 可在侧栏点「停止」或接管'` permanently as soon as a tab was granted (even while idle) and referenced a nonexistent stop button in the tab card.
5. **Model guidance mismatch**:
   - The main agent occasionally directed users to confirm approval cards inside `浏览` (approval cards live in `对话` and `桌前小像 → 请示`, never in `浏览`) instead of dispatching `provider="extension-tab"` directly when `granted_local_tabs` already covered the requested site.

## Decision

1. **Read-Only Fallback in `PermissionEngine` Step 4 (Zero Weakening of Mutation or Red-Line Gates)**:
   - Extend `PermissionDetail` with a host-computed-only boolean `extension_tab_granted?: boolean` (stripped before persisting or emitting `approval_request.detail` in Step 6 so strict wire/DB schemas remain clean). `BrowserSessionManager.buildSiteBrowserAuthorizationRequest` sets `extension_tab_granted: true` exclusively when `session.provider === 'extension-tab'`, `effects` is strictly `['read_only']`, `originChannel !== 'inbound_email'`, and `this.bridge.listConnectedGrants()` contains an actively connected grant matching both `session.tab_id` and normalized `origin`.
   - For unauthenticated managed cloud sessions (`session.provider !== 'extension-tab'`, `effects` strictly `['read_only']`, `originChannel !== 'inbound_email'`, `!this.hasSavedSiteState(origin)`, and the session is not authenticated via restored `browser_site_states`, `profile_key`, Vault `fillCredential`, `saveSiteLoginState`, or human `takeover`), `BrowserSessionManager.buildSiteBrowserAuthorizationRequest` sets `allow_default_read: isWebFetchAllowed(db)`. Any authenticated session or saved-login origin keeps requiring explicit site authorization before even read-only access.
   - In `PermissionEngine.evaluate()` Step 4 (strictly AFTER Step 1 protected spend, Step 2 `own_workspace`, and Step 3 `autonomy_grants` ledger):
     - Allow strictly read-only browser use cases (`browser_navigate`, `browser_snapshot`, `browser_scroll`, `browser_screenshot` with `classification.reason_code === 'browser_site_read_only'`) when `(request.detail?.extension_tab_granted === true || request.detail?.allow_default_read === true)`, `riskTier !== 'high'`, `(request.permission_mode ?? 'auto') !== 'ask'`, `!request.approval_id`, and `!inboundEmailBlocksStandingGrants`.
     - Honor ADR-0085 `defer_consumption`: when `defer_consumption === true`, defer both `permission.auto_allowed` auditing (`policy: 'extension_tab_grant'` / `'web_fetch_policy'`) and retirement of matching active once-approvals until `finalizeDeferredAuthorization` runs after external action success so failed/blocked actions never write false audits or burn approvals.
   - **Hard security invariants preserved without exception**:
     - Explicit `autonomy_grants` (Step 3) and explicit `approval_id` (Step 5) continue to take precedence and preserve deferred consumption (ADR-0085).
     - `connectorPolicy.get('browser') === 'deny'` still blocks every browser action before reaching `PermissionEngine`.
     - `inbound_email`-tainted turns remain completely blocked from `extension-tab` and from all Step 4 fallbacks.
     - Every DOM interaction (`click`, `type`, `press_key`, `select_option`, `hover` on `extension-tab`), form submission, unsafe HTTP method, payment (`looks_like_payment` / `browser_purchase`), send, delete, and credential fill remains strictly fail-closed behind explicit confirmation or structured site interaction scope.
2. **Approval Deep-Linking & In-Workspace Pending Approval Bar**:
   - The Side Panel `去 Ailora 确认 ↗` button opens/focuses Ailora at `#approvals` (with optional `?id=<approval_id>`). `background.js` updates the existing Ailora tab hash in place (triggering `hashchange` without a reload) or opens `${appOrigin}/#approvals`.
   - `App.tsx` handles `#approvals` on mount, hydration, and `hashchange` by scrubbing the hash, switching to `dialogue`, and invoking `handleJumpToRequestMessage` for the matching pending approval (falling back to opening the `请示` tab when no message anchor matches).
   - `BrowserWorkspace` displays a compact inline bar whenever pending browser approval requests exist, with a one-click jump directly to the approval card in `对话`.
3. **Replace Standalone `接管此标签` Dead-End with Chat-First Local Tab Handoff**:
   - In `浏览 → 本机 Chrome` and the Start Page local-tab chips, clicking a connected granted local tab switches cleanly to `对话` (focusing an active agent session on that tab if one is already running, or seeding the composer non-destructively to ask Ailora to work on that granted tab) instead of spawning an empty standalone `user_takeover` extension-tab session.
4. **SPA-Compatible `scroll`, Standard `press_key` Metadata & Honest Two-State Tab Indicator (Extension v1.2.1)**:
   - `background.js` `scroll` tries window scrolling first, falls back to the deepest vertically scrollable container under viewport center, and if neither moves (full-viewport `overflow: hidden` SPA feeds), dispatches a bubbling cancelable `WheelEvent('wheel', { deltaY, deltaMode: 0, clientX, clientY })` at viewport center and waits briefly for the SPA transition before capturing the snapshot.
   - `background.js` `press_key` populates standard `code`, `keyCode`, `which`, `bubbles: true`, `cancelable: true`, and `composed: true` for navigation/editing keys and waits briefly before snapshotting.
   - `showIndicator` distinguishes granted-idle (`已共享给 Ailora · 可在侧栏点「收回授权」`) from actively executing an action (`Ailora 正在操作此标签页 · 可在侧栏点「收回授权」`), reverting to granted-idle once each action finishes.
5. **Prompt Grounding Alignment**:
   - Clarify in `agent-core.ts` and `worker/builtin-agent.ts` that confirmation cards live in `对话` / `桌前小像 → 请示` (never inside `浏览`), that granted local Chrome tabs support immediate read-only `snapshot`/`scroll`/`screenshot`, and that workers should use `scroll` on full-viewport feeds.

## Consequences

- **Positive**:
  - Users can click `授权此标签页` in Chrome and immediately ask Ailora in the Side Panel to read or browse/scroll SPA feeds without double-confirmation deadlocks or broken `user_takeover` tabs.
  - Clicking `去 Ailora 确认 ↗` always lands directly on the actionable confirmation card, and users looking at `浏览` immediately see any pending browser confirmation.
  - Zero weakening of payment, delete, send, credential, DOM-mutation, saved-login, or `inbound_email` isolation boundaries.
- **Residual Risks / Follow-ups**:
  - Users who already installed extension v1.2.0 must reload the updated `extension.zip` (v1.2.1) to receive the SPA `WheelEvent` scroll, `press_key` metadata, `#approvals` hash navigation, and honest two-state indicator; server-side read-only authorization and web UI fixes take effect immediately upon deployment.
