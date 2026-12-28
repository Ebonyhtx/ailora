# ADR-0109: Chrome DevTools Protocol Companion, Seamless Live Tab Control & Zero-Spam Session Lifecycle

- **Status**: Accepted (2026-12-29)
- **Scope**: Protocol / Approval / Config / Orchestrator / Worker / Interaction / Web UI / Chrome Extension / Docs / Testing
- **Amends**: ADR-0023, ADR-0083, ADR-0085, ADR-0104, ADR-0105, ADR-0107, ADR-0108

## 1. Context

Live testing of the ADR-0107 / ADR-0108 Chrome Side Panel companion against modern full-viewport SPA web applications (such as short-video feeds and reactive web apps) exposed five compounded architectural and product defects:

1. **Worker `browser` tool discarded non-snapshot actions and spawned duplicate sessions**: When a worker invoked `browser({ action: "scroll", provider: "extension-tab", tab_id })` without `session_id`, `apps/server/src/worker/tools/external-tools.ts` unconditionally called `openSession(...)`, ran a hardcoded `snapshot`, and immediately returned — discarding the requested `scroll` action and never reusing the run's existing open session for `(run_id, provider, tab_id)`. A single short run spawned 12 identical `browser_sessions` rows, 12 duplicate Dialogue `browser_session` cards, and 12 duplicate tabs in the Browser workspace (`浏览会话 12`), while never sending a single `scroll` command to Chrome. Moreover, worker-opened sessions remained open indefinitely after a run terminated.
2. **Untrusted synthetic DOM events fail on modern SPAs**: Controlling local Chrome tabs purely via `chrome.scripting.executeScript` synthetic `WheelEvent` / `KeyboardEvent` / `el.click()` dispatches `isTrusted: false` events that modern full-viewport media players, custom virtual scrollers, shadow DOM controls, and rich-text editors routinely ignore. Mature Chrome AI companions use `chrome.debugger` (Chrome DevTools Protocol 1.3) for real browser-level trusted mouse, wheel, keyboard, text insertion, and background-tab screenshot primitives, paired with Chrome `tabGroups` for clean tab organization.
3. **Excessive approval and per-tab permission friction on live user-watched Chrome**: Even after ADR-0108 exempted read-only actions on granted tabs, every interactive `click`, `type`, `press_key`, `select_option`, or `hover` on an `extension-tab` still forced `effects: ['unknown']` → `ERR_APPROVAL_REQUIRED`, interrupting the user on every single click or search input, while requiring manual per-tab `授权此标签页` permission prompts every time the user switched sites and blocking cross-origin link navigation in the same tab.
4. **Side Panel and Web UI pollution**: `extractBridgeMessageText` in `apps/server/src/interaction/app.ts` projected every `role='card'` `browser_session` message into Side Panel chat as raw page-title text lines, flooding the chat log. `BrowserWorkspace.tsx` mixed local `extension-tab` sessions into the cloud screencast tab bar with an empty grey canvas (`实时画面仅用于云端浏览器`), and `BrowserSessionSlipCard` clipped its top detail row inside Dialogue.
5. **Missing brand identity in the Chrome extension**: `extensions/ailora-browser/manifest.json` omitted `icons` and `action.default_icon` (causing Chrome to draw a generic monochrome letter tile), and `sidepanel.html` used a plain character badge and heavy permission chrome instead of Ailora's Cotton Paper visual identity and real portrait assets.

## 2. Decision

### 2.1 Chrome Extension v2.0.0 — CDP Engine, Brand Identity & Frictionless Companion UX

1. **Real Ailora Brand Icons & Cotton Paper Side Panel**:
   - Package crisp multi-size PNG icons (`icons/icon-16.png`, `icons/icon-32.png`, `icons/icon-48.png`, `icons/icon-128.png`) and Side Panel avatar (`assets/ailora-avatar.png`) derived from `apps/web/public/assets/brand/ailora-icon-512.png`, explicitly allowlisted in `BROWSER_EXTENSION_BUNDLE_FILES` (`apps/server/src/config/extension-bundle.ts`) and registered in `manifest.json` (`icons` and `action.default_icon`).
   - Redesign `sidepanel.html` / `sidepanel.css` / `sidepanel.js` in Cotton Paper tokens with Ailora's portrait header, safe DOM-only Markdown rendering (zero `innerHTML`), a compact live action progress bar with instant `停止`, and a slim 1-line **Companion Browse** toggle integrated above the composer (ON by default once paired; automatically syncs the active non-Ailora `http(s)` tab to the bridge when switching tabs, with 1-click toggle to pure-chat mode at any time).
2. **Real Trusted CDP Control via `chrome.debugger` (1.3) + `tabGroups`**:
   - Declare `"permissions": ["debugger", "scripting", "tabs", "tabGroups", "storage", "sidePanel", "alarms"]` and `"host_permissions": ["http://*/*", "https://*/*"]` in `manifest.json` (plus optional keyboard shortcut `Alt+Shift+A` to open/focus the Side Panel).
   - Attach `chrome.debugger` lazily to the target tab on active browser actions, dispatch real hardware-trusted `Input.dispatchMouseEvent` (`mouseWheel`, `mouseMoved`, `mousePressed`, `mouseReleased`), `Input.dispatchKeyEvent`, `Input.insertText`, and `Page.captureScreenshot` (which also works on non-focused tabs), and automatically detach `chrome.debugger` cleanly on `close`, `takeover`, user `停止`, or idle timeout (30 s after the last action) while handling external `chrome.debugger.onDetach` gracefully. Fall back to `chrome.scripting.executeScript` only when `chrome.debugger` is unavailable in restricted test harnesses.
   - Support Chrome `tabGroups` (`title: 'Ailora'`) and multi-tab `tabs` (`list` / `new` / `switch` / `close`) plus public `http(s)` cross-origin navigation in the active companion tab (updating the server bridge's tracked origin cleanly on navigation; private/loopback/non-HTTP(S) URLs remain blocked).
   - Keep the in-page indicator strictly transient (subtle bottom-center pill shown ONLY while Ailora is actively executing an action, never obstructing top-right site navigation controls when idle).

### 2.2 Live Local Chrome Companion Authorization (`extension_tab_companion`)

- Extend Step 4 of `PermissionEngine` (`apps/server/src/approval/permission-engine.ts`) with host-verified `extension_tab_companion` for actively connected local Chrome companion tabs (`provider === 'extension-tab'`, host-verified active connected `tab_id` grant in `BrowserExtensionBridge`, `riskTier !== 'high'`, `permission_mode !== 'ask'`, `browser !== 'deny'`, `!approval_id`, `origin_channel !== 'inbound_email'`):
  - Normal interactive browsing actions (`browser_navigate`, `browser_snapshot`, `browser_scroll`, `browser_screenshot`, `browser_click`, `browser_type` — covering `click`, `type`, `press_key`, `select_option`, `hover`, `scroll`, `navigate`, `back`, `wait`, `tabs`, `snapshot`, `screenshot`) execute directly on the user's live watched Chrome tab without per-click approval popups, audited as `extension_tab_companion` with ADR-0085 `defer_consumption` (failed dispatches audit/consume nothing).
  - **All security red lines remain strictly fail-closed with zero exceptions**:
    1. **Payments / Checkout** (`looks_like_payment` / `browser_purchase`) always trigger `verifyPaymentApproval` + fresh high-risk `once` confirmation.
    2. **Protected red-line use cases** (`browser_delete`, `browser_send`, `browser_fill_credential`) remain `protected_redline` (`risk_tier: 'high'`, never matched by Step 4 or grants); extension tabs never read password field values, never receive Vault secrets, and never export cookies or `storageState`.
    3. **Inbound-email taint isolation** (`origin_channel === 'inbound_email'`) continues to block all `extension-tab` listing, opening, and actions.
    4. **Explicit `permission_mode === 'ask'`** (e.g. ask-mode routines) and **`connectorPolicy === 'deny'`** skip Step 4 and remain fail-closed; host-only `extension_tab_granted` continues to be stripped from persisted Step-6 `approval_request.detail`.
    5. **Managed cloud browser (`server-headless`)** keeps its ADR-0083 structured-effect host guard and ADR-0108 clean unauthenticated read-only policy unchanged.

### 2.3 Zero-Spam Session Deduplication, Automatic Run Cleanup & Clean UI Surfaces

1. **Worker `browser` tool & `BrowserSessionManager` reuse**:
   - `BrowserSessionManager.openSession` reuses an existing non-closed `agent_control` session when called for the same `(runId, provider='extension-tab', tabId)` instead of inserting a duplicate `browser_sessions` row.
   - `external-tools.ts` looks up the current run's active session matching `(provider, tab_id)` before calling `openSession`, and after opening/reusing a session ALWAYS executes the caller's actual requested `brokerAction` (`scroll`, `click`, `type`, `press_key`, `screenshot`, etc.) instead of discarding it behind a hardcoded `snapshot`.
   - `BrowserSessionManager.closeSessionsForRun(runId, reason)` closes any remaining non-`user_takeover` active sessions owned by `runId` whenever `run-worker.ts` transitions a run to a terminal state (`completed`, `failed`, `cancelled`, `escalated`).
2. **Zero UI Spam across Side Panel, Dialogue & Browser Workspace**:
   - Local Chrome `extension-tab` sessions opened by a worker do not emit Dialogue `browser_session` slip cards (the user is already watching Chrome live); cloud `server-headless` sessions retain their single live Dialogue card for takeover/handback, with fixed `SlipCards.tsx` / `desk-shell.css` row alignment so labels never clip.
   - `/browser-bridge` `chat_history` excludes `role='card'` `kind='browser_session'` messages so the Side Panel chat never floods with repeated page-title lines, while the Chrome extension emits live `bridge_activity` status-bar updates directly during CDP/DOM action execution (with instant `停止`).
   - `BrowserWorkspace.tsx` deduplicates local Chrome companion sessions (at most one active session per tab) and replaces the blank grey `extension-tab` canvas in `BrowserLiveStage.tsx` with a Cotton Paper Ailora companion status card while surfacing connected local Chrome companion controls cleanly under **本机 Chrome**.

## 3. Consequences

- Users get immediate, fluid, real-browser control from Ailora's Chrome Side Panel (real mouse wheel on Douyin/short-video feeds, real clicks/typing on SPAs, cross-origin navigation, zero per-click approval popups, zero per-tab permission chores, real Ailora portrait icons and Cotton Paper UI) while keeping payments, deletes, credentials, external sends, SSRF, and inbound-email isolation strictly protected.
- Worker browser runs create at most one reusable session per tab and clean up automatically on completion, eliminating session/tab/card spam across Dialogue, Side Panel, and Browser Workspace.
- Existing tests that previously asserted `extension-tab` click/type fails closed without a site grant or that `manifest.json` omits `debugger` are updated to verify the new ADR-0109 contract alongside strict red-line tests (`looks_like_payment`, `permission_mode='ask'`, `inbound_email`, `browser='deny'`, SSRF, and managed cloud structured-effect isolation).
