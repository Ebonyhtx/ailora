# ADR-0114: Mobile-First PWA Redesign, Chrome Side Panel Closure & Frontend De-Storm

- **Status**: Accepted and implemented (2026-12-29)
- **Scope**: Protocol / Interaction Server / Chrome Extension / Web UI / Build / Docs / Testing
- **Amends**: ADR-0069, ADR-0081, ADR-0094, ADR-0104, ADR-0109, ADR-0112

## Context

End-to-end audits of Ailora's mobile PWA, Chrome MV3 Side Panel, and Web bundle identified three compounding experience and performance bottlenecks:

1. **Desktop-compressed mobile UX**: Compact viewports (`<= 639px`) hid primary navigation inside a top 228 px icon strip, omitted `interactive-widget=resizes-content` and `visualViewport` keyboard adaptation, auto-submitted on touch Enter without a touch voice-cancel control, dropped touch drag gestures on `BrowserLiveStage` while forcing soft-keyboard focus on every tap, stacked four header rows inside a `90dvh` mobile Settings modal, and rendered a non-interactive bottom-sheet grabber on `CompanionPanel`.
2. **Side Panel isolation and fragility**: The Chrome MV3 Side Panel locked onto `thread_main`, lacked human checkpoint/progress/attachment forwarding, reset visible chat history back to onboarding on brief disconnects, rebuilt all message DOM nodes on every streaming token, had a `waitForTabComplete` completion race, hardcoded light Chinese styling, and kept ~3,000 lines in a single monolithic `background.js`.
3. **Frontend streaming re-render storm and initial bundle bloat**: Holding `streamingText` in the root `App.tsx` component forced 20–60 Hz re-renders across top bars, side panels, and workspaces while tearing down keyboard listeners and sync timers; missing `/*#__PURE__*/` annotations defeated tree-shaking across 78 vendored animated icons; `@phosphor-icons/react` was bundled for a single icon fallback file; five root fontsource imports emitted unused scripts; and no root `ErrorBoundary` protected against uncaught render failures.

## Decision

### 1. Mobile-First PWA Ergonomics (`apps/web`)
- Add `interactive-widget=resizes-content` to `apps/web/index.html` and track `window.visualViewport` via `useVisualViewport` to expose keyboard-open state (`data-keyboard-open`) and live inset tokens without pushing composer chrome off-screen.
- Add a calm Cotton Paper bottom thumb navigation bar (`MobileBottomNav`) strictly on Compact viewports (`<= 639px`) exposing the five core workspaces (`对话` / `关注` / `收藏` / `信箱` / `浏览`) with `>= 44×44px` hit targets, `>= 12px` labels, safe-area inset padding, `scroll-padding-bottom`, and automatic hiding while the virtual keyboard or a modal dialog is active; on Compact viewports, tapping `#topCompanionTrigger` (or the non-dialogue top-left mini-portrait) opens `CompanionPanel` directly without unfolding the desktop top ribbon, and thread/app switching uses a Cotton Paper bottom sheet (`mobile-branch-sheet`) triggered from the inline thread pill or active `对话` tab, while desktop (`> 639px`) `.bookmark-ribbon` behavior remains unchanged.
- Make `ComposerIsland` IME-safe (`isComposing || keyCode === 229`) and coarse-pointer aware (touch Enter inserts a newline; explicit send button submits), add a `>= 44×44px` touch voice-cancel button during `listening`/`polishing`, and preserve the user-retained signature `<BorderBeam>` composer halo and `<CoolMode>` `+` particle burst (respecting `prefers-reduced-motion` and `motion: off`).
- Enable 1-finger touch scroll (`wheel`) and short-tap (`click`) on `BrowserLiveStage` without auto-focusing the hidden IME proxy on touch taps (adding an explicit touch keyboard toggle), and eliminate double vertical scrollbars.
- Render Settings full-bleed on Compact viewports (`100vw × 100dvh`) with a single compact header and top-right close button, hide Edge/Chromium duplicate `::-ms-reveal` eye buttons, vertically center `.settings-main-head`, wire real pointer drag-to-dismiss + backdrop dismiss on `CompanionPanel`, allow `Cmd/Ctrl+K` from the composer with scroll-to-message anchoring, keep `EditorialDocView` text selectable with an explicit Edit trigger, and mount a root `ErrorBoundary`.

### 2. Chrome Side Panel Closure & MV3 Modularization (`extensions/ailora-browser` + `/browser-bridge`)
- Extend `BrowserBridgeClientFrameSchema` / `BrowserBridgeServerFrameSchema` with optional `thread_list` / `threads` listing, `checkpoints`, `progress`, `attachments` / `delivery` items, and synced `theme`/`locale` hints so the Side Panel supports switching non-email branch threads, displays pending human checkpoints alongside approvals, shows live task progress, and links deliverables cleanly back to the Desk.
- Keep conversation history mounted across temporary disconnects behind a non-destructive reconnect banner, preserve unsent drafts on send failure, switch streaming replies to incremental single-node DOM updates (zero full-list rebuilds), fix the `waitForTabComplete` race by checking tab status after registering `onUpdated`, add automatic + synced dark-mode tokens (`color-scheme: light dark`), and modularize shared pure logic out of `background.js` into ES modules (`lib/url-policy.js`, `lib/key-map.js`, `lib/redline-inspector.js`) listed in `BROWSER_EXTENSION_BUNDLE_FILES`.

### 3. Frontend State De-Storm, Markdown & Bundle Hygiene (`apps/web`)
- Adopt lightweight MIT frontend primitives: **`zustand`** (isolated hot streaming store so 20–60 Hz token deltas do not re-render `App.tsx` or sibling workspaces and never tear down listeners/timers), **`@tanstack/react-query`** (root `QueryClientProvider` + typed query hooks), **`wouter`** (`useHashLocation` hash-route sync), and **`react-markdown` + `remark-gfm`** (strictly safe zero-raw-HTML GFM rendering behind the existing `renderLiteraryMarkdown` contract).
- Replace `@phosphor-icons/react` in `AppSquircleIcon.tsx` with `lucide-react` and uninstall `@phosphor-icons/react`; annotate vendored `lucide-animated` `forwardRef` exports with `/*#__PURE__*/`; trim unused font styles and split Markdown/chart chunks cleanly in `vite.config.ts`.

## Consequences

- Mobile users gain thumb-reachable navigation, stable virtual-keyboard chat, touch newlines and voice cancellation, usable remote browser scrolling, and full-bleed Settings without diverging into a separate native codebase.
- Chrome Side Panel becomes a resilient, dark-mode-ready, multi-thread companion that preserves history and checkpoints across MV3 service worker wakes.
- Streaming replies stop re-rendering the entire application shell, and the initial web bundle shrinks materially while keeping 100% Cotton Paper visual fidelity and WCAG 2.5.5 touch targets.
