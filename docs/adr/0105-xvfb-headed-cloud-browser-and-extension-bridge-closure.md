# ADR-0105 · On-Demand Xvfb Headed Cloud Chrome, Takeover-Clean Fetch Pipeline & Extension Bridge Closure

- **Status**: Accepted and implemented (2026-12-28)
- **Scope**: Server Config / Capabilities / Orchestrator / Interaction / Web UI / Chrome MV3 Extension / Deploy
- **Amends**: ADR-0092 (local browser driver launch mode), ADR-0104 (cloud browser rendering completeness & local Chrome bridge onboarding)

---

## 1. Context & Problem

Live testing of ADR-0104 on a 4C/8GB Linux VPS (`google-chrome-stable` behind Cloudflare Tunnel) revealed three concrete gaps that limited real-world usability without altering any security boundary:

1. **Pure `--headless` rendering gaps on Linux VPS**: Launching full `google-chrome-stable` with `headless: true` omits a real X11 window compositor surface, causing complex third-party iframes and interactive verification widgets to render blank during human takeover. Heavy remote desktop stacks (XFCE + noVNC/KasmVNC or WebRTC media servers) are disproportionate for a 4C/8GB VPS and conflict with Cloudflare Tunnel (TCP/WS-only).
2. **Redundant CDP `Fetch.enable` interception during human takeover**: `PlaywrightCdpBrowserEngine` attached `context.route('**/*')` unconditionally even when `LocalPlaywrightBrowserDriver` already enforces 100% of HTTP/HTTPS/WS SSRF egress blocking structurally at the TCP socket layer via `browser-ssrf-proxy.ts` (`--proxy-server`, `--proxy-bypass-list=<-loopback>`, `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`). Leaving CDP `Fetch` active during unguarded human takeover adds per-subresource latency and can disrupt strict cross-origin redirects and verification iframes.
3. **Incomplete Local Chrome Extension onboarding & MV3 keepalive**:
   - Users accessing a remote VPS Ailora instance had no way to download the `extensions/ailora-browser` MV3 bundle from the Web UI.
   - Chrome 116+ terminates idle MV3 Service Workers after ~30 seconds; `extensions/ailora-browser/background.js` did not send periodic `heartbeat` frames or automatically reconnect on transient drops.
   - Deployments behind Cloudflare Access need a narrow path-scoped bypass on `/browser-bridge` (which enforces its own SHA-256 hashed pairing-token handshake in the first `hello` frame and fails closed with `1008 Unauthorized`).

---

## 2. Decisions

### 2.1 On-Demand `Xvfb` Virtual Display + Real Headed Chrome (`AILORA_BROWSER_DISPLAY_MODE`)

- Add optional server config `AILORA_BROWSER_DISPLAY_MODE` (`auto` | `xvfb` | `headless`, default `auto`).
- On Linux, when launching a full native Chrome/Chromium binary (`!isHeadlessShell`) and `displayMode !== 'headless'`:
  - Discover `Xvfb` purely via filesystem checks (`/usr/bin/Xvfb`, `/usr/local/bin/Xvfb`, or explicit override).
  - Create a private `0o700` temp directory with a `0o600` X11 `Xauthority` file containing a fresh 128-bit random `MIT-MAGIC-COOKIE-1` (`FamilyWild`), and spawn `Xvfb` with `shell: false`:
    `['-displayfd', '1', '-screen', '0', '1440x960x24', '-nolisten', 'tcp', '-auth', authPath, '+extension', 'GLX', '+extension', 'RANDR']`.
  - Launch Chrome with `headless: false`, `DISPLAY=:<N>`, `XAUTHORITY=<authPath>`, `--window-size=1440,960`, and `--window-position=0,0`, keeping OS sandbox ON, `ignoreDefaultArgs: ['--enable-automation']`, sanitized child env, and loopback DNS-pinned SSRF proxy intact.
  - Keep existing CDP screencast (`/ws/browser/:id`) for live viewing so Cloudflare Tunnel compatibility and the unified Cotton Paper browser window remain unchanged with minimal memory overhead (~30–60 MB for `Xvfb`, no desktop environment or VNC daemon).
  - In `auto` mode, if `Xvfb` is absent or fails to start, log a warning (`browser.local.xvfb_fallback`) and cleanly fall back to `headless: true`. In `xvfb` mode, fail closed with `ERR_SANDBOX_BROKER_UNAVAILABLE`.
  - Tear down `Xvfb` (`SIGTERM` -> `SIGKILL` fallback) and delete the private Xauthority temp directory whenever the browser is reclaimed after idle timeout, disconnects unexpectedly, fails to launch, or shuts down.
- Update `deploy/install-vps.sh` to install `xvfb` alongside `google-chrome-stable` and `fonts-noto-cjk`.

### 2.2 Takeover-Clean Fetch Pipeline for Local SSRF-Proxied Sessions

- `PlaywrightCdpBrowserEngine.open()` accepts optional `initialGuardMode?: BrowserEffectGuardMode` (standalone user sessions pass `'unguarded'`; agent sessions default to `'guarded'`).
- Only when **both** (a) the session uses `LocalPlaywrightBrowserDriver` (`isLocalBrowser === true`, structurally protected by the loopback DNS-pinned SSRF proxy) **and** (b) default `validateBrowserRequestUrl` is in effect (no custom request validator override):
  - Standalone user sessions (`initialGuardMode === 'unguarded'`, which cannot hand back to an agent) skip attaching Playwright `context.route('**/*')` and `context.routeWebSocket('**/*')`, avoiding CDP `Fetch.enable` interception altogether while preserving structural TCP-layer SSRF enforcement.
  - Agent sessions attach full `context.route('**/*')` and `context.routeWebSocket('**/*')` on open; switching to `'unguarded'` during human `takeover` calls `context.unroute('**/*', handler)` so interactive human browsing runs without CDP `Fetch` interception, and `await setGuardMode(id, 'guarded')` on `handback` re-arms `context.route('**/*', handler)` (failing closed on `supportsStructuredGuards` if re-attach fails) before returning control to the agent.
- Remote CDP sidecars and custom-validator sessions keep `context.route` and `context.routeWebSocket` active unconditionally in all modes.

### 2.3 Local Chrome Extension ZIP Download & MV3 Keepalive

- Bundle `extensions/ailora-browser` into `apps/server/dist/extensions/ailora-browser` during `@ailora/server` builds (and `deploy/docker/Dockerfile.core`).
- Add authenticated `GET /api/browser/bridge/extension.zip` (built in memory via `createZipArchive` from an explicit non-symlink file allowlist: `manifest.json`, `background.js`, `sidepanel.html`, `sidepanel.js`, `sidepanel.css`, `README.md`, returning `application/zip`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).
- Add a secondary `下载扩展包（.zip）` button to the `浏览 → 本机 Chrome` panel in `apps/web` and update the 3-step onboarding instructions.
- Upgrade `extensions/ailora-browser` to v1.1.0:
  - Add `"alarms"` to `manifest.json` permissions (still zero `debugger`, zero `<all_urls>` static host permissions, zero cookie export).
  - Send `{ type: 'heartbeat', ts }` every 20 seconds while connected (matching the server's existing `heartbeat` -> `pong` handler) to reset Chrome's 30-second MV3 Service Worker idle timer.
  - Persist `autoConnect` in `chrome.storage.local`, schedule a 1-minute `chrome.alarms` watchdog + bounded exponential backoff auto-reconnect on transient drops, re-register still-valid granted tabs upon `hello_ack`, and immediately stop reconnecting on explicit `disconnect`, `revoke_token`, `token_revoked`, or `1008 Unauthorized`.

---

## 3. Verification Plan

- Unit tests in `local-browser-driver.test.ts` covering `Xvfb` discovery, private Xauthority generation, headed launch args/env, teardown on idle/crash/dispose/launch failure, `auto` fallback vs `xvfb` fail-closed vs `headless` opt-out.
- Unit tests in `adr0104-browser-control.test.ts` covering local-proxy standalone unguarded session (zero `context.route`), agent takeover `unroute` -> handback re-`route` (plus fail-closed if re-route throws), remote CDP unchanged security invariant, and authenticated `GET /api/browser/bridge/extension.zip` ZIP contents & 401 guard.
- Web component tests in `adr0104-browser-workspace.test.tsx` covering extension `.zip` download trigger and updated 3-step onboarding.
- Full verification gates (`build`, `typecheck`, `lint`, `verify`, `test`, `e2e:phase2`, `e2e:extension`, `e2e-live --mode=smoke`), Visual QA, Blind Code Review, and live verification on HK VPS with real `Xvfb` + `google-chrome-stable` + Cloudflare Access `/browser-bridge` bypass.
