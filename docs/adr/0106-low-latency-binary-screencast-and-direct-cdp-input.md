# ADR-0106 · Low-Latency Binary Screencast, Ack-Paced Backpressure, Direct CDP Input & Adaptive Viewport

- **Status**: Accepted and implemented (2026-12-28)
- **Scope**: Protocol / Capabilities / Orchestrator / Interaction Routes / Web UI / Testing
- **Amends**: ADR-0104 (`/ws/browser/:id` live-view wire contract and interactive input pipeline), ADR-0105 (`Xvfb` default monitor geometry)

---

## 1. Context & Problem

Live interactive usage of the cloud browser over a cross-border WAN / Cloudflare Tunnel (`HK VPS -> browser`) revealed severe visual lag, delayed/dropped clicks, and occasional stuck pointer inputs:

1. **Unthrottled ~76 FPS base64 screencast flood**: `PlaywrightCdpBrowserEngine` previously called `page.screencast.start({ quality: 72, fps: 8 })`. In `playwright-core@1.66.0`, Chromium's `startScreencast` ignores `fps` (only toggling `maxFramesInFlight: 5`), and our synchronous `onFrame` callback immediately acknowledged every frame—producing 60–76 FPS of 80–200 KB JSON-wrapped base64 frames (6–15 MB/s) onto `/ws/browser/:id` with zero backpressure, zero `bufferedAmount` checks, and zero client acknowledgment. TCP buffers backed up by seconds over WAN links, and the client ran full-string base64 regexes plus React `setState(<img src="data:...">)` re-renders on every frame.
2. **281 ms compositor stalls on every input (`scheduleLiveFramePulse`)**: Every `mouse`, `wheel`, `key`, and `insert_text` event armed a 120 ms timer calling `page.screenshot({ type: 'jpeg' })`, stalling the SwiftShader compositor (`GPU stall due to ReadPixels`) while screencast was already active.
3. **140–190 ms two-step Playwright input + uncoalesced wheel queue overflow**: `dispatchLiveInput` issued two sequential Playwright calls (`page.mouse.move` then `page.mouse.down`/`up`/`wheel`, measured ~188 ms/wheel on VPS) behind a 32-item serial queue while the client sent `wheel` on every `rAF` (60–144 Hz). Under brisk scrolling, the queue filled in <0.5 s and dropped `mouse up`/`click` frames with `ERR_RATE_LIMITED`, leaving buttons stuck pressed.
4. **Missing native desktop browser polish**: Double/triple click (`click_count`) and modifier masks (`Ctrl`/`Shift`/`Alt`/`Meta`) were omitted on pointer events; in-page link clicks never pushed updated URL/title state to the omnibox; and fixed `1280×800` viewport emulation set `screen.height = 800 < outerHeight = 885` while leaving wide grey pillars on desktop displays.

---

## 2. Decisions

### 2.1 Binary Frame Envelope (`ALBF`) & Client Ack / Resize Wire Frames (`@ailora/protocol`)

- Extend `BrowserLiveClientFrameSchema` with:
  - `{ type: 'frame_ack', seq: uint32 }` — client acknowledges decode/paint completion of frame `seq` (exempt from input rate limiting and input queue).
  - `{ type: 'resize', width: 320..1920, height: 360..1200 }` — full-stage takeover viewport sync (supports both desktop and portrait mobile stages `>= 320×360`).
  - Optional `modifiers: 0..15` on `wheel` frames (matching `mouse` and `key` bitmask: `Alt=1, Control=2, Meta=4, Shift=8`).
- Extend JSON `BrowserLiveServerFrameSchema` `frame` variant with optional `seq: uint32` for backward compatibility.
- Define a shared, zero-dependency 16-byte big-endian binary envelope (`encodeBrowserLiveBinaryFrame` / `decodeBrowserLiveBinaryFrame` in `@ailora/protocol`) for `/ws/browser/:id` screencast frames sent with `{ compress: false }`:
  - Bytes `0..3`: Magic `0x414C4246` (`ALBF`)
  - Byte `4`: Version `1`
  - Byte `5`: MIME code (`1` = `image/jpeg`, `2` = `image/png`)
  - Bytes `6..7`: `uint16` `viewportWidth` (`1..4096`)
  - Bytes `8..9`: `uint16` `viewportHeight` (`1..4096`)
  - Bytes `10..11`: Reserved `0`
  - Bytes `12..15`: `uint32` `seq`
  - Bytes `16..end`: Raw JPEG/PNG payload bytes.
- Clients keep full backward-compatible handling of JSON `type: 'frame'` frames alongside binary `ALBF` frames.

### 2.2 Paced Direct CDP Screencast, Zero-Screenshot-Stall Direct CDP Input & Live Navigation Sync

- **Primary paced CDP screencast**: When a page CDP session is available (`active.cdp`), prefer direct `Page.startScreencast({ format: 'jpeg', quality: 68, maxWidth, maxHeight, everyNthFrame: 1 })` with paced `Page.screencastFrameAck` (minimum interval 45 ms -> ~22 FPS ceiling). Using `everyNthFrame: 1` guarantees the final static frame after a click, hover, or scroll is never dropped, while delayed ack caps CPU and prevents runaway frame floods. Keep Playwright `page.screencast.start` strictly as a fallback when `active.cdp` is unavailable (also paced via async `onFrame`). Keep `showActions`/`hideActions` orthogonal for `guarded` agent-watching mode.
- **No `page.screenshot()` during active screencast**: `scheduleLiveFramePulse` only runs when no live screencast stream is active, eliminating per-input 281 ms compositor stalls.
- **Direct single-call CDP input**: When `active.cdp` is available, `dispatchLiveInput` dispatches `Input.dispatchMouseEvent` (`mouseMoved`, `mousePressed`, `mouseReleased`, `mouseWheel` with inline `(x, y)`, `modifiers`, `clickCount`, and tracked `buttons` drag bitmask) and `Input.insertText` directly in a single CDP call (falling back to `page.mouse.*`/`page.keyboard.*` when `active.cdp` is absent).
- **Live navigation & tab state sync**: Listen to main-frame `framenavigated` and `load` events (plus tab open/close) to debounce-sync session URL/title in `BrowserSessionManager` and push `{ type: 'state', ... }` to connected `/ws/browser/:id` viewers.
- **Consistent monitor & adaptive viewport**: Bump `DEFAULT_XVFB_SCREEN` to `1920×1080×24` and pass `screen: { width: 1920, height: 1080 }` to `browser.newContext` so `window.screen` is always a consistent desktop monitor larger than `outerWidth`/`outerHeight`. Add `resizeViewport(sessionId, width, height)` (clamped to even `320..1600` × `360..1000`) serialized inside `liveOpChain` (stopping active screencast/capture before `setViewportSize` and using unclipped direct CDP `Page.captureScreenshot` for the initial live frame) so Chromium's `Page.captureScreenshot` cleanup can never race with `Emulation.setDeviceMetricsOverride` and revert the compositor to stale `1280×800` metrics.
- **Browser-scoped upstream proxy (`AILORA_BROWSER_PROXY_URL`)**: Allow operators to route cloud browser traffic through a dedicated local HTTP proxy (chained strictly after `browser-ssrf-proxy.ts` DNS-pinned SSRF checks) without setting host-wide `HTTPS_PROXY` for LLM APIs or webhooks.

### 2.3 Per-Client Ack Backpressure & Coalescing Input Queue (`/ws/browser/:id`)

- Each `/ws/browser/:id` socket maintains a single in-flight frame gate (`unackedSeq`) plus `ws.raw?.bufferedAmount < 131_072` check and a 1-slot `pendingLatestFrame` buffer (latest-frame-wins, zero queue accumulation, 1200 ms self-healing ack fallback timer).
- The per-socket `inputQueue` (limit 64, rate limit 180/s for non-move events):
  - Coalesces consecutive `mouse move` frames and consecutive `wheel` frames (summing clamped `delta_x`/`delta_y` with latest `(x, y)`), and replaces any pending `resize` frame with the latest dimensions.
  - Never drops `mouse up` or `key up` frames when full—evicting stale queued `mouse move` or `wheel` entries first so buttons and keys cannot become stuck pressed.

### 2.4 Zero-Re-Render Canvas Renderer & Native Input (`BrowserLiveStage.tsx`)

- Set `ws.binaryType = 'arraybuffer'`, decode binary `ALBF` frames off-main-thread via `createImageBitmap(blob)` (with `Image` fallback when unavailable), paint directly onto a `<canvas>` ref (`object-contain`), call `bitmap.close()`, and immediately reply `{ type: 'frame_ack', seq }`. Steady-state video frames trigger zero React state updates or DOM layout thrashing.
- Forward real multi-click `click_count` (1–3 via `e.detail` with timestamp/distance streak fallback) and modifier bitmasks on mouse & wheel events, keep rAF wheel coalescing (with 24 ms high-refresh floor), and observe full-stage container size (`ResizeObserver`, debounced 220 ms with 60 ms initial sync) to emit `resize` frames during takeover.

---

## 3. Verification Plan

- Protocol tests for `encodeBrowserLiveBinaryFrame`/`decodeBrowserLiveBinaryFrame` round-trip and malformed header rejection, plus `frame_ack`, `resize`, and `wheel.modifiers` schema validation.
- Server tests (`adr0104-browser-control.test.ts`, `local-browser-driver.test.ts`) verifying paced CDP `Page.startScreencast` & `Page.screencastFrameAck`, zero `page.screenshot()` stalls while screencast runs, single-call CDP `Input.dispatchMouseEvent` (including drag `buttons` bitmask, `clickCount`, `modifiers`, `mouseWheel`) & `Input.insertText`, `resizeViewport` clamping, live `framenavigated` state push, binary `/ws/browser/:id` `frame_ack` backpressure + latest-frame-wins, `wheel`/`move`/`resize` coalescing, never-drop `mouse up` under saturation, and `1920×1080` Xvfb defaults.
- Web tests (`adr0104-browser-workspace.test.tsx`) verifying binary `ALBF` frame decode -> `<canvas>` paint -> `frame_ack` echo, backward-compatible JSON `frame` rendering, double-click `click_count` & modifier forwarding, and debounced `resize` emission.
- Full verification gates, desktop/mobile Visual QA, Blind Code Review, and live VPS latency & interaction measurement on `https://ailora.astronebony.top`.
