# ADR-0081 · Paper Shaders Startup & Empty-State Paper Shimmer

- **Status**: Accepted and implemented (2026-12-24, D4).
- **Scope**: Web UI / Design Tokens / Package Dependencies / Docs / Testing.
- **Supersedes / amends**: Does not amend protocol, server, approval, vault, DB, or role boundaries. Adds one optional decorative surface over ADR-0044/ADR-0073's paper-and-ink design system; the existing `.ailora-grain` overlay and all motion-intensity rules remain authoritative.
- **Related**: ADR-0044 (design system v2.1 tokens), ADR-0073 (motion intensity and GPU-only motion), ADR-0080 (declarative blocks; no shared runtime surface).

---

## 1. Context

The paper-and-ink visual system already provides a global CSS noise grain (`--ailora-grain-opacity`, 2.6%–3.2%) and editorial ink illustrations for empty states. Startup (Day-0 `OnboardingHero`) and the existing empty surfaces—chat, watch, trash, device-file preview, and usage—would benefit from an extremely faint, slowly breathing paper-fiber shimmer that reads as quiet stationery rather than decoration. It must:

- appear only on startup/onboarding and the explicitly listed empty surfaces;
- never cover the chat scroll background, message bubbles, global content surfaces, or fixed chrome;
- be built from a ready-made open-source paper-texture asset/component rather than hand-drawn AI texture or a custom WebGL shader;
- remain offline/self-hosted with no CDN, runtime fetch, telemetry, fonts, or images;
- obey `data-motion="full|soft|off"` and `prefers-reduced-motion`: `off`/system-reduce render no animation, no transitions, no rAF, and no timers; `soft` is slower and fainter;
- stay lazy-loaded and within the 480 KiB initial-JS gzip budget;
- be decorative only (`aria-hidden="true"`, `pointer-events: none`, no layout/44px impact) and readable across all four themes and 390px mobile.

### 1.1 Paper Shaders evaluation

The official [Paper Shaders](https://github.com/paper-design/shaders) packages were inspected before adoption:

| Item | Finding |
| :--- | :--- |
| Packages | `@paper-design/shaders-react@0.0.84` (430,993 B unpacked, tarball ~62 KB) + transitive `@paper-design/shaders@0.0.84` (903,577 B unpacked, tarball ~224 KB). |
| License | Apache-2.0 for both packages; bundled NOTICE: `Paper Shaders · Copyright 2026 Paper · Powered by Paper Shaders: https://shaders.paper.design`. Attribution is recorded in `THIRD-PARTY-NOTICES.md`. |
| Runtime / peers | Core has zero runtime dependencies; React package peers `react`/optional `@types/react` `^18 \|\| ^19` (repo uses React 19.1). |
| Preset | `PaperTexture` ships four presets (`Default`, `Spread`, `Creased`, `Flat`) and a built-in paper-fiber fragment shader. `Flat` uses roughness 1 / roughnessSize 0.5 / roughnessRows 0.6 / fiber 0.7 / fiberSize 1 / folds 0 / wrinkles 0 / crumples 0 / drops 0.2 / distortion 0 / seed 455. The shader has no `u_time` input, so the texture itself is static; any shimmer must come from a `transform`/`opacity`-only layer applied by Ailora. |
| Offline / telemetry | Imported `PaperTexture` code contains no `fetch`, XHR, WebSocket, analytics, or telemetry. Its noise texture is an embedded ~23 KB PNG data URI; image/blob fetch paths exist only in unrelated `gem-smoke`/`liquid-metal` shaders that this app does not import. The wrapper's default `u_image` value is an empty string, which its uniform loader resolves to the bundled `emptyPixel` data URI through `new Image()`; Ailora passes resolved colors and no external URL, so no network request occurs. |
| Lifecycle | `PaperTexture` mounts a WebGL2 canvas and a `ResizeObserver`, `IntersectionObserver`, and `visibilitychange` listener; `dispose()` cancels its rAF, releases GL textures/program, disconnects both observers, removes listeners, and removes the canvas. The React component disposes on unmount. `speed={0}` leaves its internal rAF idle. |
| Constraints | Requires WebGL2 (`new ShaderMount` throws when unavailable); a capability check and graceful skip are mandatory. It is therefore lazy-loaded only when motion is active, WebGL2 is supported, and the surface is in view. |
| Acceptance gate | The lazy Paper Shaders chunk must stay ≤ 64 KiB gzip in the Vite build, and no Shader module may enter the initial JS graph; if either fails, remove the dependency and keep the existing static grain. Enforced by `scripts/audit-ui.mjs` (`buildBudget` + `shaderChunkBudget`). |

## 2. Decision

### 2.1 Dependency and attribution

Add `@paper-design/shaders-react@0.0.84` to `apps/web/package.json` (transitively `@paper-design/shaders@0.0.84`), both Apache-2.0. Record the package versions, source URL, license, NOTICE attribution, offline noise data URI, and no-telemetry finding in `THIRD-PARTY-NOTICES.md`. No root-level dependency and no other package is added.

### 2.2 Reusable decorative layer

Add `PaperShimmer` (`apps/web/src/components/PaperShimmer.tsx`) and a lazy `PaperShimmerCanvas` module (`apps/web/src/components/PaperShimmerCanvas.tsx`) that imports `PaperTexture` from `@paper-design/shaders-react`:

- The canvas uses the `Flat` preset's fiber/roughness settings with `colorBack`/`colorPaper` transparent and `colorShadow` black, producing a monochrome ink-alpha fiber texture. CSS supplies a low opacity, a radial mask, and `filter: invert(1)` on the two dark themes so the texture follows every theme without JS theme plumbing.
- `PaperShimmer` is an absolute, `z-index: -1`, `pointer-events: none`, `aria-hidden="true"` layer inside relatively positioned, isolated surfaces. It has `startup` and `empty` variants (different masks/opacities); it never occupies layout space and never changes hit targets.
- The lazy canvas mounts only after: (a) motion is not `off`/system-reduced, (b) `WebGL2RenderingContext` exists and the guarded capability probe succeeds, (c) the wrapper is intersecting the viewport, and (d) the document is visible. While hidden or offscreen the lazy canvas unmounts (releasing WebGL via `PaperTexture`'s `dispose`) and remounts when visible/intersecting again; the CSS layer's `data-paused` attribute also pauses the animation. A local `ShaderErrorBoundary` catches lazy-chunk/render failures and renders nothing. A `MutationObserver` tracks `data-motion` changes, a `matchMedia('(prefers-reduced-motion: reduce)')` subscription (via `useSyncExternalStore`) tracks system changes dynamically, and both plus visibility listeners and intersection observers are cleaned up on unmount. Under `off`/reduced, no lazy chunk is imported, no WebGL context is created, and no rAF/timer runs.
- The texture layer animates only `opacity` and `transform` with CSS keyframes: `full` ~18 s slow drift/breathe; `soft` ~34 s at 75% opacity. Global `data-motion="off"`/`prefers-reduced-motion` rules already disable animations/transitions; the component additionally renders no canvas in those modes. No `transition: all`, no layout-property animation, no `will-change`.
- No new copy is introduced; the layer is purely decorative.

### 2.3 Permitted surfaces

`PaperShimmer` is rendered only in:

- `OnboardingHero` startup cards (Day-0 hero and model step);
- chat empty state (`empty-chat.webp` area inside the `.ailora-empty-surface` wrapper around the illustration only);
- watch empty state (`empty-watch.webp` block inside `.ailora-empty-surface`);
- trash empty state (`empty-trash.webp` block inside `.ailora-empty-surface`);
- device-file preview empty state (`empty-device.webp` block inside `.ailora-empty-surface`);
- usage empty states (`UsageSection` empty daily trend and zero-token empty card).

It is NOT added to the chat scroll background, chat bubbles, composer, global desk overlay, settings/panel/card surfaces in general, or any navigation/ribbon entry. The existing global `.ailora-grain` static texture stays unchanged.

### 2.4 Fallback and boundaries

If WebGL2 is unavailable, the shader fails capability detection, or the lazy chunk/render fails, the wrapper renders nothing visually beyond the existing global grain; a local error boundary catches lazy-chunk and render throws, and no error text, layout shift, or user-facing failure is introduced. Upstream `ShaderMount` initializes inside an async effect, so a rare failure inside that promise is not catchable by React error boundaries; the WebGL2 capability guard runs before mount and such an edge case still cannot break layout or show user-facing errors. No server, protocol, DB, backup, approval, vault, BoardBridge, sandbox, CSP, or service-worker boundary changes. If Paper Shaders is later removed, deleting the dependency/component restores the prior state.

## 3. Consequences

- Startup and the five empty surfaces gain a very subtle breathing paper-fiber light derived from an audited Apache-2.0 preset, with no reference to third-party inspiration in product code.
- Bundle cost is isolated to a lazy chunk (no Shader code in the initial JS graph): measured `PaperShimmerCanvas` chunk 31,754 B gzip (63,689 B raw, within the ≤ 64 KiB acceptance gate), initial JS 436,030 B gzip (budget 491,520 B), CSS 138,683 B gzip.
- Off/reduced users and non-WebGL2 browsers pay zero shader/rAF cost and see the existing static paper system.
- Maintenance risk is small and contained: one pinned optional UI dependency with a documented rollback path.

## 4. Verification

- Unit tests (`apps/web/src/__tests__/paper-shimmer.test.tsx`, 8 tests): full/soft render only after WebGL2 capability, intersection, and motion checks; `off` and mocked `prefers-reduced-motion` render no shader/canvas and schedule no `requestAnimationFrame`/timers; visibility/offscreen pause and unmount cleanup disconnect observers and listeners; shader render throws fail closed behind the error boundary without breaking surrounding UI; `aria-hidden`/pointer CSS/`transition`-free animation contracts; theme invert/mask/opacity; notice/dependency assertions; usage empty states keep existing copy/semantics and ZH/EN rendering; onboarding controls retain their 44px/48px hit targets (surrounding 44px targets remain covered by `audit:ui --strict`).
- CSS contracts: `.paper-shimmer` absolute/pointer-events none/z-index -1; keyframes animate only opacity/transform; `data-motion="soft"` slower/fainter; dark theme filter; no layout impact.
- Real-browser screenshots at desktop 1360×900 and mobile 390×844 across all four themes and `full`/`soft`/`off`, covering onboarding and every changed empty state (chat, watch, trash, device, usage); initial JS gzip and lazy chunk size measured.
- Gates: `pnpm build && pnpm typecheck && pnpm lint && pnpm test`; `pnpm verify`; `pnpm eval` (18/18); `pnpm e2e:phase2` (6/6); `node scripts/e2e-live.mjs --mode=smoke`; `pnpm audit:ui --strict`; independent read-only review to ACCEPT.
