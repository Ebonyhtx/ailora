# ADR-0107 · Cloud Browser Screen/Region Consistency & Side-Panel Chrome Companion

- **Status**: Accepted and implemented (2026-12-28)
- **Scope**: Protocol / Server Config / Capabilities / Orchestrator / Interaction / Web UI / Chrome Extension / Testing
- **Amends**: ADR-0104 (browser runtime & extension bridge), ADR-0105 (extension ZIP bundle & live bridge), ADR-0106 (adaptive viewport resizing)

---

## 1. Context & Problems

Real-world usage of both the cloud browser and the native Chrome MV3 extension revealed four concrete defects:

1. **Viewport resize clobbered `window.screen` (`screen < outer`)**: Calling `page.setViewportSize({ width, height })` in `PlaywrightCdpBrowserEngine` instructs Chromium's `Emulation.setDeviceMetricsOverride` to set `screenWidth = width` and `screenHeight = height`, overwriting the `1920×1080` monitor configured on `newContext()` and producing physically impossible geometry (`window.screen.height = 714 < window.outerHeight = 799`).
2. **Cloud browser locale/timezone forced to `user_state` regardless of egress region**: When an operator routes cloud browser traffic through a regional exit node via `AILORA_BROWSER_PROXY_URL` (for example Japan `Asia/Tokyo`), `BrowserSessionManager.resolveBrowserUserContext()` unconditionally injected `user_state.locale` (`zh-CN`) and `user_state.timezone` (`Asia/Shanghai`).
3. **Silent tab-grant failure and stale web status in the Chrome extension**:
   - `extensions/ailora-browser/background.js` called `await chrome.tabs.query(...)` before `chrome.permissions.request(...)` inside `grantCurrentTab()`, destroying Chrome MV3's synchronous user-gesture turn so `chrome.permissions.request()` threw `"This function must be called during a user gesture"`, while `sidepanel.js`'s 3-second polling timer overwrote the error message with `"已连接到本机 Ailora"`.
   - `background.js` resolved `connect()` on WebSocket `open` before server `hello_ack`, reporting connected prematurely.
   - `BrowserExtensionBridge` emitted no WebSocket event on connect, disconnect, or tab grant/revoke, leaving the web workspace stuck on `"未连接"` until manually refreshed.
4. **High-friction engineering UI in the Chrome Side Panel**: Users had to generate a JSON pairing bundle, copy/paste it into URL/token textboxes, switch tabs, and still could not talk to Ailora directly from Chrome's side panel while looking at the active webpage.

---

## 2. Decisions

### 2.1 Preserve Desktop Monitor Geometry on Viewport Resize (`browser-engine.ts`)

- Immediately after `page.setViewportSize({ width, height })` in both `resizeViewport` and `syncPageViewport`, when a page CDP session is present (`active.cdpByPage.get(page)`), re-assert `Emulation.setDeviceMetricsOverride` with `screenWidth: Math.max(1920, width)` and `screenHeight: Math.max(1080, height)` (plus matching `landscapePrimary`/`portraitPrimary` orientation and `mobile: false`, `deviceScaleFactor: 1`) so `window.screen` remains larger than `window.outerWidth`/`window.outerHeight`.

### 2.2 Browser-Scoped Locale & Timezone Overrides (`env.ts`, `browser-session-manager.ts`)

- Add strictly validated optional server environment variables `AILORA_BROWSER_TIMEZONE` (canonical IANA timezone via `Intl.DateTimeFormat`) and `AILORA_BROWSER_LOCALE` (canonical BCP-47 locale via `Intl.getCanonicalLocales`).
- Apply them in `BrowserSessionManager.resolveBrowserUserContext()` ahead of `user_state` strictly for managed cloud browser sessions without altering Ailora's UI language or user profile settings.

### 2.3 Real-Time Bridge Status Sync (`@ailora/protocol`, `browser-extension-bridge.ts`, `App.tsx`)

- Add `'browser.bridge.updated'` to `EventTypeSchema`.
- Invoke a lightweight `onChange` hook in `BrowserExtensionBridge` on connection attach/detach, tab grant/revoke, and token revocation -> `BrowserSessionManager` appends a `browser.bridge.updated` event to `event_log` and flushes `wsHub` immediately.
- `apps/web/src/App.tsx` handles `browser.bridge.updated` by refreshing bridge status so connected extensions and granted tabs appear in real time without manual reloads.

### 2.4 Non-Secret Server Defaults in `extension.zip` & Zero-Copy-Paste 1-Click Auto-Pairing

- `GET /api/browser/bridge/extension.zip` packs a non-secret `ailora-browser/server-defaults.json` (`{ app_origin, bridge_url }`) derived strictly from `config.publicOrigin` (never embedding secrets or tokens in the ZIP).
- In the Chrome Side Panel, clicking **"一键连接 Ailora"** requests host permission synchronously (zero `await` before `chrome.permissions.request`) strictly for `app_origin/*`, locates or opens the user's authenticated Ailora tab, invokes same-origin `POST /api/browser/bridge/pair` inside that tab (preserving `HttpOnly; SameSite=Strict` cookies, `frame-ancestors 'none'`, and Cloudflare Access authentication without weakening any host security policy), stores the resulting pairing token locally, drops the temporary `app_origin/*` permission, and connects `/browser-bridge` after verifying `hello_ack`.
- Manual URL/token entry, disconnect, and token revocation remain available inside a collapsible settings drawer for advanced/local workflows and CI parity.

### 2.5 Authenticated Side-Panel Chat & Synchronous MV3 Tab Grant (`/browser-bridge`)

- Extend `BrowserBridgeClientFrameSchema` (backward-compatibly) with `chat_sync`, `chat_send`, and `chat_stop`, and `BrowserBridgeServerFrameSchema` with `chat_history`, `chat_ack`, and `chat_event` (accepted strictly after verified `hello` on `/browser-bridge`).
- Authenticated `/browser-bridge` sockets attach a filtered read-only `WsSendSink` to `wsHub` forwarding strictly thread-scoped `chat.delta`, `chat.error`, `system.notice`, and minimal sanitized `message.created`/`message.updated`/`card.updated`/`approval.dismissed`/`browser.bridge.updated` events as `chat_event` frames (never exposing raw card internals, cross-thread traffic, or global session traffic), and enforce token expiry on live connections (detaching and closing with `1008` when `expires_at` elapses).
- `chat_send` routes directly through `deps.router.handleUserTurn(...)` (same authorization, untrusted-content wrapping, and approval gateway as `POST /api/threads/:id/messages`). Approval decisions stay strictly out-of-band via `/api/approvals/:id/decide` (the side panel surfaces an inline notice linking straight to the Ailora tab when approval is pending).
- Tab granting calls `chrome.permissions.request({ origins: [origin + '/*'] })` synchronously inside the Side Panel click handler before any `await`, never lets background status refreshes overwrite explicit error banners, and waits for server `hello_ack` before displaying connected status.
- `formatBrowserCapabilitiesLine` instructs `main` and workers to prefer a connected granted local Chrome tab (`provider="extension-tab"`) whenever the user asks about or wants to act on their current/local Chrome page.

---

## 3. Verification Plan

- Protocol tests verifying `browser.bridge.updated` and the new `/browser-bridge` chat schemas (`chat_sync`, `chat_send`, `chat_stop`, `chat_history`, `chat_ack`, `chat_event`).
- Server tests verifying `Emulation.setDeviceMetricsOverride` preserves `1920×1080` screen geometry on `resizeViewport`/`syncPageViewport`, strict `AILORA_BROWSER_TIMEZONE`/`AILORA_BROWSER_LOCALE` validation and override precedence, `browser.bridge.updated` emission, `server-defaults.json` in `extension.zip` (zero secrets), and authenticated `/browser-bridge` `chat_sync`/`chat_send`/`chat_stop` + filtered live event streaming.
- Extension E2E (`pnpm e2e:extension`) verifying synchronous `chrome.permissions.request` from the Side Panel click turn (failing if any `await` precedes it), real-server `hello_ack` handshake, tab grant/revoke, in-side-panel chat sync/send, and server/client token revocation cleanup.
- Visual QA screenshots of the redesigned Cotton Paper Chrome Side Panel + desktop/mobile Web workspace, Blind Code Review until `ACCEPT`, and live verification on the HK VPS (`1920×1080` screen metrics, `Asia/Tokyo` timezone, and live Chrome extension pairing/tab-grant/side-panel chat).
