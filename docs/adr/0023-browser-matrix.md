# ADR-0023: Browser Matrix — Managed Chromium, Browser Extension, Mobile Takeover & Local Bridge

- **Status**: Accepted (Wave 5 shipped 2026-12-14; native mobile/desktop streaming and store-packaged extension remain v1.1 boundaries)
- **Date**: 2026-12-14
- **Domain**: Capabilities / Interaction / Web / Mobile / Desktop
- **Amends**: ADR-0005 (lazy browser), ADR-0014 (browser quarantine/supply chain). Shipped browser behavior remains authoritative until this ADR lands.

## Context

Browser use is a primary productivity capability, not a peripheral tool. Ailora must work in four very different environments:

- a cloud server with no display;
- a user's desktop browser with existing logins;
- a phone, where the user can watch and take over;
- a local Docker/WSL installation on the user's own machine.

Before Wave 5, the implementation launched Playwright in-process from the worker. That was useful for development but not a durable multi-surface browser architecture: it had no explicit session lease, no visible takeover state, no extension bridge, and no clean separation between the managed browser and the user's own browser.

## Decision

### 1. One BrowserSessionManager, four providers

All surfaces implement the same action contract (`navigate`, `snapshot`, `click`, `type`, `scroll`, `screenshot`, `takeover`, `handback`, `close`):

| Provider | Environment | Control |
| :--- | :--- | :--- |
| `server-headless` | cloud / Docker / WSL | managed Chromium via CDP, loopback only |
| `extension-tab` | desktop Chrome/Edge | MV3 extension, user-granted tab, Side Panel |
| `mobile-viewer` | iOS/Android | remote page stream + takeover, optional on-device WebView |
| `local-headed` | desktop Linux/macOS/Windows | visible managed Chromium where a display exists |

The core never embeds Chromium directly; it talks to a browser sidecar or extension bridge. No Docker socket is mounted into core.

### 2. Managed browser (cloud and local)

- Playwright + Chromium sidecar (`ailora-browser`) is the primary engine: CDP, mobile emulation, downloads, tracing, and broad site compatibility.
- One concurrent browser context by default on 2C/2G; lazy start; 5-minute idle shutdown; memory/PID limits; `--disable-dev-shm-usage`.
- Per-task `BrowserContext`; persistent profiles only for sites that need login, encrypted at rest; no cross-task cookie leakage.
- Server CDP listens on loopback/internal network only; never public.
- A lighter CDP-compatible engine may be evaluated later as a read-only/low-resource fast path, but not as the primary interactive engine until login, uploads, payments, and takeover pass the same acceptance suite.

### 3. Desktop browser extension (shipped artifact)

- MV3 extension with a Side Panel; Chrome and Edge builds.
- The user grants a specific tab; the extension uses `chrome.scripting` for DOM actions and `chrome.tabs` for navigation/status, with a visible “Ailora is operating this tab” indicator. The originally proposed optional `debugger` permission was removed by ADR-0070 and is no longer requested or referenced.
- No all-tabs control, no cookie export, no reading unrelated tabs.
- Extension connects to local/remote Ailora over WebSocket with a pairing token; per-tab/site permission.
- If `scripting` is insufficient for a future action, fall back to explicit user takeover; do not reintroduce `debugger` without a new security review.

### 4. Mobile: two first-class modes

1. **Remote browser (default)**: managed Chromium on server/local, CDP screencast or WebRTC to an in-app viewer; user can watch/take over/hand back; session survives app backgrounding.
2. **On-device browser (opt-in for mobile-only sites)**: `react-native-webview` inside Ailora; limited automation via a restricted bridge, user takeover for anything unsupported.

Ailora cannot inject into arbitrary system Safari/Chrome on iOS/Android. “Control the phone browser” therefore means the in-app WebView or remote viewer, not cross-app control. This is a platform boundary, not a missing feature.

### 5. WSL / local bridge

- Managed headless Chromium runs in WSL/Docker; CDP is loopback-only.
- For the user's Windows Chrome, the **extension bridge** is the default: extension → loopback WebSocket → WSL Ailora, with pairing token and per-tab grant.
- Direct CDP from WSL to Windows Chrome is an advanced, opt-in path (debug port exposure, non-default profile constraints, firewall); not the default.
- WSLg/headed Chromium is optional when a display is available.

### 6. Session card and mobile browser entry

- A browser task posts a **live session card** in the message stream: site, state (browsing / waiting for you / paused), `查看` / `接管` / `停止`.
- Dismissing the card does **not** stop the session; only the explicit `停止` action ends it.
- The card is a live-session surface, not an approval/question card; when the session ends it collapses into the footprint.
- On mobile only, a peer `浏览` entry appears beside `足迹` / `请示` / `性格` for active sessions and history. Web adds no persistent entry; desktop uses the extension Side Panel.
- All labels are literary/plain-language; no CDP/port/session jargon.

### 7. Takeover and safety

- State machine: `agent_control → user_takeover → agent_control`; during takeover the agent must not inject input; on handback it re-snapshots and verifies page state.
- CAPTCHA/login: pause, ask the user to take over; never auto-solve or bypass.
- Purchases: pre-approval bound to merchant/amount/scope; fresh confirmation at payment time; no long-lived payment grant.
- Downloads go to `tasks/<run-id>/quarantine/`, MIME/size checked, never auto-executed.
- Page text/screenshots are untrusted data; they cannot trigger unapproved state changes.
- 429/risk-control is a hard stop: no bypass, no IP switching, no retry storms.
- Profile/cookies encrypted at rest; the model never sees plaintext cookies.

### 8. Engine posture

- Playwright + Chromium is the primary engine.
- Optional compatibility profiles (anti-detect/patched drivers) are opt-in, not default; they must not be used to bypass CAPTCHA or platform protections and require license/security review.
- Lightweight engines are evaluated only after the same acceptance suite (login, uploads, payments, takeover, downloads) passes; they do not replace Chromium in v1.
- The desktop app is a shell (Tauri 2); browser capability comes from managed Chromium or the extension, not a second embedded engine.

## Consequences

- One browser abstraction covers cloud, desktop, mobile, and local deployments, so agent tools do not fork per platform.
- The user can always see and take over; closing a card does not silently kill work.
- The desktop extension becomes a shipped artifact and needs store review/privacy documentation.
- The mobile remote viewer needs a streaming path and input mapping; on-device WebView remains limited by OS sandboxing.
- Browser session data and downloads require retention/encryption rules consistent with ADR-0022.

---

## Implementation Notes (Wave 5, 2026-12-14)

- **Shipped**: `orchestrator/browser-session-manager.ts` implements one action contract (`navigate`/`snapshot`/`click`/`type`/`scroll`/`screenshot`/`takeover`/`handback`/`close`), persisted `browser_sessions` + `browser_session_events`, restart recovery, live cards, SSRF/allowlist checks, CAPTCHA/login pauses, 429 hard stops, purchase pre-approval + fresh `once` approval, and Footprint evidence on close.
- **Managed provider**: `capabilities/browser-engine.ts` (`PlaywrightCdpBrowserEngine`) connects over loopback/internal CDP to the `ailora-browser` sidecar acquired through `sandbox-broker`; downloads are validated and saved under `tasks/<run-id>/quarantine/`.
- **Extension + WSL bridge**: `orchestrator/browser-extension-bridge.ts` provides hashed pairing tokens, per-tab grants, WebSocket `/browser-bridge`, and bounded action dispatch; `extensions/ailora-browser/` is an unpacked Chrome/Edge MV3 artifact with a Side Panel (`tabs`/`scripting`/`sidePanel`/`storage`; Phase 1/ADR-0070 removed the unused optional `debugger` permission). Store packaging/review is not done.
- **Mobile viewer**: shipped as the narrow-viewport (`<= 640px`) PWA `浏览` tab + `BrowserSessionDialog` (status, screenshot, takeover/handback/stop) over the same BrowserSessionManager session; `mobile-viewer` reuses the managed engine. Native `apps/mobile` remote streaming/WebRTC and on-device WebView remain v1.1.
- **Live card & Footprint**: a `browser_session` card collapses to `ended` on close; closing the card only hides the slip locally, while `停止` closes the session and writes a `run_steps` evidence row.
- **Honest limits**: `local-headed` uses the same configured CDP URL; there is no browser-in-browser native shell yet; extension live UI is verified by the wiring-level loopback browser E2E (`scripts/e2e-extension.mjs`: real extension/server/pairing/tabs/storage; permission prompts and scripting injection stubbed) as documented in ADR-0070 §2.4.
