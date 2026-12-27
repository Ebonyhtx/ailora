# ADR-0104 · Native Chrome Runtime, AI ARIA Ref Control, Live Takeover Workspace, Encrypted Login Reuse & Local Chrome Bridge

- **Status**: Accepted and implementing (2026-12-28)
- **Scope**: Protocol / DB / Vault / Capabilities / Worker / Orchestrator / Interaction / Web UI / Extension / Deploy / Testing
- **Amends**: ADR-0023 (Browser Matrix), ADR-0065 (completes encrypted site login-state reuse), ADR-0092 (native Chrome priority over Playwright headless shell), `docs/core/02-server-elements.md`, `docs/core/03-security-privacy.md`, `docs/core/05-ui-ux.md`

---

## 1. Problem & Context

Prior to this ADR, Ailora's browser stack had strong security boundaries (SSRF proxy, tiered approvals, credential autofill isolation, download quarantine), but six practical gaps made real-world remote browsing nearly unusable compared to mature remote-browser agents (cloud live-view sandboxes paired with Playwright MCP / local browser bridges):

1. **Headless shell fingerprinting & missing VPS browser**: `LocalPlaywrightBrowserDriver` preferred Playwright's stripped `chromium_headless_shell` over an installed system Google Chrome, increasing TLS/HTTP2/Client-Hints friction on mainstream websites; Linux VPS deployments also lacked native Google Chrome and CJK fonts out of the box.
2. **Blind CSS-selector automation**: `extractSemanticDom()` stripped all HTML structure into flat text while `click`/`type` required guessing CSS selectors, failing routinely on modern React/Vue apps and iframes; everyday primitives (`press_key`, `select_option`, `hover`, `back`, `wait`, `tabs`) were missing.
3. **Static screenshot + state-only takeover**: `BrowserSessionDialog` showed a single static PNG and clicking `takeover` only flipped a DB state flag with no live video/frame stream and no mouse/keyboard/IME input forwarding—users could not actually sign in, scan QR codes, or solve challenges on a remote VPS browser.
4. **No auto-resume after handback**: Pausing a worker for user takeover left the worker unable to resume automatically once the user clicked `handback`.
5. **Ephemeral blank contexts only**: ADR-0065 site login persistence remained unimplemented (`profile_key` was a no-op), forcing repeated sign-ins on every session.
6. **Fragmented UI & manual-only extension pairing**: Desktop users had no persistent browser entrypoint to proactively open or inspect the cloud browser, and the MV3 local Chrome extension lacked real interactive element refs and in-app pairing guidance.

---

## 2. Architectural Decisions

### 2.1 Step 1 · Native Google Chrome First, AI ARIA Ref Targeting & Multi-Tab Engine

- **Executable discovery priority (`apps/server/src/capabilities/local-browser-driver.ts`)**:
  1. Explicit `AILORA_BROWSER_EXECUTABLE` (fail-closed if missing).
  2. Installed system native browser (`google-chrome-stable` / Google Chrome → Microsoft Edge → Chromium → Brave).
  3. Playwright-managed full Chromium (`chromium-*`).
  4. Playwright `chromium_headless_shell-*` (last resort only).
- **Native launch contract**: Keep Chromium OS sandbox ON by default (`AILORA_BROWSER_NO_SANDBOX=false`), sanitized child env, anonymous stdio pipe, and in-process DNS-pinned SSRF proxy. Pass `ignoreDefaultArgs: ['--enable-automation']` for native Chrome launches so Chrome runs unified headless with coherent TLS/Client-Hints while keeping all safety and no-CAPTCHA-bypass boundaries intact.
- **VPS installer (`deploy/install-vps.sh`)**: Automatically install official `google-chrome-stable` (x86_64) or Playwright Chromium (non-x86_64), `fonts-noto-cjk`, and an Ubuntu 24.04 AppArmor userns profile so Chrome runs with OS sandbox enabled.
- **AI ARIA Snapshot + `ref` targeting (`packages/protocol/src/browser.ts`, `capabilities/browser-engine.ts`, `orchestrator/browser-session-manager.ts`, `worker/tools/external-tools.ts`)**:
  - Extend `BrowserActionNameSchema` with `press_key`, `select_option`, `hover`, `back`, `wait`, `tabs` (retaining all existing actions).
  - `BrowserSnapshotSchema` adds optional `aria_snapshot` (Playwright 1.66 `page.ariaSnapshot({ mode: 'ai' })`, including `[ref=eN]` / cross-frame `[ref=f1eN]`) and `tabs` (`{ index, url, title, active }[]`). Both `text` and `aria_snapshot` pass through `redactBrowserSnapshotSecret` and `wrapUntrustedExternalContent` (ADR-0045).
  - Target resolution prefers `ref` (`page.getByRef(ref)`), returning an explicit actionable error when a ref is stale, while keeping `selector` fallback for compatibility.
  - Multi-tab support: `ActivePageSession` tracks `pages[]` and `activePageIndex`. During `unguarded` user takeover or approved `unknown` actions, newly opened tabs/OAuth popups attach to `pages[]` cleanly; unapproved agent popups remain blocked as `unknown` by the structured effect guard (zero security regression).

### 2.2 Step 2 · Live View Screencast, Interactive Takeover, Top-Capsule `浏览` Workspace & Auto-Resume

- **Authenticated live WebSocket `/ws/browser/:sessionId`**:
  - Reuses the existing same-origin authenticated HTTP session cookie and Origin guard (works cleanly through Cloudflare Tunnel/Access with zero extra ports, zero Xvfb/noVNC/WebRTC daemons).
  - Reference-counted on-demand streaming via Playwright 1.66 `page.screencast.start({ onFrame, quality, fps, size })` + `page.screencast.showActions({ cursor: 'pointer' })`: **0 FPS when no viewer is attached**, dynamic JPEG streaming with visible AI cursor annotations while watched.
  - **Interactive takeover input forwarding**: Accepted **only** when `session.state === 'user_takeover'` on an authenticated connection. Supports mouse move/down/up/wheel (viewport-normalized coordinates), keyboard control keys (`Input.dispatchKeyEvent`), **IME / CJK text injection (`Input.insertText`)**, and tab/navigation controls (`navigate`, `back`, `forward`, `reload`, `switch_tab`, `close_tab`, `new_tab`). User-typed characters/passwords go directly in memory to the remote page—never stored in SQLite, audit logs, or LLM context. Host SSRF proxy remains enforced even during takeover.
- **Durable takeover pause → handback auto-resume**:
  - When a worker hits `needs_takeover` / `ERR_BROWSER_TAKEOVER_REQUIRED` on a session, the worker returns a structured `blocked_needs_user` handoff (`failure_class: 'browser_takeover'`, `session_id`), transitioning the run to `awaiting_user` without burning failure retries.
  - When the user clicks `handback` (`POST /api/browser/sessions/:id/handback`), the manager restores `guarded` mode, captures a fresh redacted snapshot, and automatically re-queues any waiting run bound to that session and triggers `triggerRunDrain()`.
- **Top-Capsule `浏览` Workspace (`apps/web`)**:
  - Adds a 5th pure-icon core navigation button **`浏览`** (`AnimatedCompass`, circular `999px` active indicator, live status dot when browsing or awaiting takeover) to `nav.bookmark-ribbon` alongside `对话`, `关注`, `收藏`, `信箱`, and removes the duplicate mobile-only `浏览` tab from `CompanionPanel` so desktop and mobile share one coherent surface.
  - Supports **user-initiated standalone sessions (`run_id: null`)** via `POST /api/browser/sessions` (no active worker run required) so users can proactively open the cloud native Chrome, sign into sites, and manage saved logins or local Chrome pairing.
  - Upgrades both `BrowserWorkspace` and `BrowserSessionDialog` to share one reusable `BrowserLiveStage` canvas supporting desktop pointer/keyboard/IME and mobile touch + quick text input bar.

### 2.3 Step 3 · Vault-Encrypted Per-Origin Login-State Persistence (Completes ADR-0065)

- **Migration `0006_browser_site_states.sql`**: Adds `browser_site_states` (`STRICT`) storing only non-secret metadata (`id`, `origin` UNIQUE, `site_label`, `vault_handle` `cred://browser_state_<id>`, `cookie_count`, `expires_at`, `last_used_at`, `created_at`, `updated_at`).
- **Vault isolation (`browser` namespace)**: Extends `CredentialNamespaceSchema` in `apps/server/src/vault/crypto.ts` with `'browser'` (strictly separate from `model`, `personal`, `email`, `mcp`, `connector`). Serialized Playwright `storageState` JSON is filtered strictly to the target site's origin/registrable cookies + localStorage, bounded in size, encrypted via `SealedVault` (AES-256-GCM + Argon2id), never logged, never exposed to models, and excluded from ordinary plaintext exports.
- **Explicit user opt-in & revocation**: Saved **only** on explicit authenticated user action (`POST /api/browser/sessions/:id/save-login` or handback checkbox `"remember_login": true`); never auto-saved silently and never extracted from extension tabs. Automatically injected into managed `BrowserContext` at session open for remembered origins (while non-expired, and strictly excluded for `inbound_email`-tainted runs). Listed and one-click revocable via `GET /api/browser/site-states` and `DELETE /api/browser/site-states/:id` in both `浏览` workspace and `设置 → 权限与凭据`; cleared on Day-0 reset.

### 2.4 Step 4 · Native Local Chrome Extension Bridge Upgrade (Dual-Browser Parity)

- **Extension real DOM + ARIA Ref engine (`extensions/ailora-browser/`)**: Upgrades the MV3 content-script runner to build an interactive element snapshot with ephemeral `[ref=eN]` handles (`data-ailora-ref` or WeakMap registry inside isolated world) and execute real DOM `click`, `type`, `press_key`, `select_option`, `hover`, `scroll`, `back`, `wait`, and `navigate` actions inside explicitly user-granted tabs, keeping minimal permissions (`tabs`, `storage`, `sidePanel`, `scripting`—no `debugger`, no cookie export, no all-tabs access).
- **1-click in-app pairing & dual-browser UX**: Adds a clean pairing panel inside the `浏览` workspace (plus chat setup card support) that generates a 24h one-time pairing token (`POST /api/browser/bridge/pair`), pre-fills the exact `wss://<host>/browser-bridge` URL for 1-click copy, displays online local Chrome instances and granted tabs, and allows 1-click token/tab revocation. Worker `browser` tool adds `list_extension_tabs` and `provider: 'extension-tab'` + `tab_id` targeting so Ailora can use cloud native Chrome by default or explicitly operate a user-granted local Chrome tab when residential IP or existing local sessions are needed.

---

## 3. Verification Plan

- **Unit & Integration Tests**:
  - `local-browser-driver.test.ts`: Native Chrome > system browser > Playwright priority, `ignoreDefaultArgs: ['--enable-automation']`, sandbox ON, SSRF proxy preserved.
  - `adr0104-browser-control.test.ts`: AI ARIA snapshot + `getByRef`, stale ref errors, new primitives (`press_key`, `select_option`, `hover`, `back`, `wait`, `tabs`), multi-tab takeover/popup guard preservation, `/ws/browser/:sessionId` auth + screencast streaming + takeover-only input forwarding (including `insert_text` IME), takeover-pause → handback auto-resume of waiting runs, Vault-encrypted site login persistence + namespace isolation + expiry/revocation + Day-0 reset, and extension bridge ref dispatch.
  - Web unit tests (`apps/web/src/__tests__/`): Top-capsule `浏览` workspace, standalone session open, live stage rendering, takeover/handback controls, site login management, and extension pairing panel.
- **Real-Machine E2E, Visual QA & Blind Review**:
  - Local 8 mandatory gates (`pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm verify`, `node evals/run-evals.mjs`, `pnpm test`, `pnpm e2e:phase2`, `node scripts/e2e-live.mjs --mode=smoke`).
  - WSL real-Chromium/Chrome E2E exercising real ARIA ref automation, live screencast frames, mouse/keyboard/CJK IME takeover, encrypted login persistence across restart, and MV3 extension DOM round-trip.
  - Independent desktop + mobile Visual QA subagent and independent Blind Code Review subagent until `ACCEPT`.
  - Live provisioning of official `google-chrome-stable` + `fonts-noto-cjk` + AppArmor profile on HK VPS (`https://ailora.astronebony.top`) and live smoke verification.
