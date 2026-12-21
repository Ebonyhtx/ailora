# ADR-0073 · Motion Intensity, Squircle Material & Fluid Ribbon Choreography

- **Status**: Accepted and implemented (2026-12-21, Batch 2 UI polish).
- **Scope**: Design tokens / Web UI / Interaction Settings / Backup / Protocol (schema docs) / Docs / Testing / UI Audit
- **Supersedes / amends**: Amends the Cotton Paper visual/motion rules in ADR-0029/0033/0044 and raises only the initial JS gzip budget line recorded in ADR-0067/0068; all security, approval, agent-boundary, verification, and reduced-motion contracts remain unchanged.
- **Related**: ADR-0044 (W0–W4 design system), ADR-0029/0032 (settings persistence/rollback), ADR-0069 Phase 2 (`app_bundle` previews), ADR-0072 (Collection workspace), ADR-0067/0068 (initial JS budget guard).

---

## 1. Context

Batch 1 fixed real height and reminder-dismissal usability pain points. The visual pass left the app below its intended tactile quality: flat gray-black shadows did not follow each paper-and-ink theme, floating chrome and cards lacked a continuous squircle material language, and state changes (listening/thinking/working/checking, navigation, card-to-detail, delivery) were largely instant or CSS-only without a rhythmic motion vocabulary. Motion was already installed (`motion@15.0.2`) and used lightly in the Usage chart, while `pnpm audit:ui --strict` still enforced the original `307,200 B` (300 KiB) initial JS gzip budget.

## 2. Decision

### 2.1 Theme-tinted depth tokens

- Extend [`packages/design-tokens/theme.tokens.json`](../../packages/design-tokens/theme.tokens.json) with a `shadow` group per theme: `soft`, `card`, `lifted`, `island`, and `overlay`. Each value is a layered diffusion curve tinted with the theme's ink hue (warm umber on cotton paper, mineral green-ink on celadon mist, warm obsidian on midnight study, cool slate on ink slate) instead of neutral dead black.
- `toCssVariables` emits `--ailora-shadow-soft/card/lifted/island/overlay`, static `--ailora-highlight-top: inset 0 1px 0 rgba(255, 255, 255, 0.22)` and `--ailora-sheen`; `scripts/generate-theme-css.mjs` continues to generate both theme CSS and the first-paint `theme-init.js` bootstrap from one source.
- No text/color token contrast changes; all four themes still pass WCAG 2.1 AA (`>= 4.5:1`) through `auditThemeContrast`.

### 2.2 Squircle material system

- A new late-cascade [`apps/web/src/styles/desk-material.css`](../../apps/web/src/styles/desk-material.css) upgrades floating chrome, cards, dialogs, and settings with continuous squircle corners via progressive `@supports (corner-shape: squircle)` while keeping standard `border-radius` fallbacks, top inner highlight, theme-tinted diffusion shadows, transform-only hover lift, active press compression, and a restrained one-shot sheen sweep.
- Applied surfaces: Top-Center Living Companion trigger/media/halo, bookmark ribbon/top-right islands, composer pill, inline delivery and `board_preview` cards, Collection/Apps cards, Settings cards/tabs/theme cards/segmented controls/dialogs, and the companion panel; Watch detail subgoal/commitment/activity lists deliberately stay borderless hairline rows with `tabular-nums` instead of squircle cards. No background grid, neon/blue-purple gradient, or nested gray rounded boxes are introduced; the living `小萝` portrait remains the sole visual protagonist.
- All hover/press/sheen/entry motion is `transform`/`opacity` only (plus the explicitly allowed SVG `stroke-dashoffset` flow on the ribbon wave); `pnpm audit:ui --strict` remains the enforcement gate with zero non-GPU transitions.

### 2.3 Motion runtime & ribbons

- [`apps/web/src/lib/motion-runtime.tsx`](../../apps/web/src/lib/motion-runtime.tsx) provides `AiloraMotionProvider` using `MotionConfig` + `LazyMotion` + `m`. Motion 15 keeps layout projection out of `domAnimation`; [`motion-features.ts`](../../apps/web/src/lib/motion-features.ts) dynamically imports `domLayout` (animation + layout, no drag) only as lazy feature chunks (`motion-features` / `features-animation`) so `layoutId` spring indicators work without growing the initial chunk with layout code.
- [`apps/web/src/components/motion/SoundRibbon.tsx`](../../apps/web/src/components/motion/SoundRibbon.tsx) renders an inline, gradient-free three-stroke SVG ribbon whose `d` paths share one cubic command structure and morph with Motion; a short dash travels along the primary stroke while active. States: `idle` (quiet hairline), `listening`, `thinking`, `working`, `checking`, `wait`, `done`. It appears in the composer dock and the Top Companion caption (with a tiny square status tick driven by state), is `aria-hidden`, and stops all loops under reduced motion or motion off.
- `layoutId` spring indicators move between ribbon navigation buttons (`ribbon-nav-indicator`) and Settings tabs (`settings-tab-indicator`). Message rows use `@starting-style` spring rise, deliverable cards get a one-time GPU sheen, and long Collection/Watch surfaces gain a 2px sticky reading-progress hairline driven by `transform: scaleX()` via [`use-scroll-progress.ts`](../../apps/web/src/lib/use-scroll-progress.ts) (rAF scroll + ResizeObserver/MutationObserver, no React re-render per scroll).
- Watch goal detail subgoals, commitments, and recent activity become quiet borderless/hairline rows with `tabular-nums` instead of elevated rounded cards.

### 2.4 Persisted motion intensity (`full` / `soft` / `off`)

- `UiPrefs` adds `motion_intensity: 'full' | 'soft' | 'off'`, default `'full'`, persisted in `system_meta.ui_prefs_v1` through strict Zod schemas (`SettingsPatchSchema`/`UiPrefsSchema` and backup `RestoredUiPrefsSchema` with legacy default `'full'`). Backup export/restore carries the field; Day-0 reset clears it with `ui_prefs_v1`.
- Settings → 外观 adds a three-level segmented control (`饱满` / `柔和` / `关闭`, EN `Full` / `Soft` / `Off`, aria-label `动效强度` / `Motion level`), following the existing serialized optimistic-save + failure rollback + notice behavior (no separate confirmation because it is a display preference, not a behavior/world-changing switch).
- `theme-init.js` applies the saved `data-motion` attribute before first paint (`localStorage` key `ailora_motion_intensity`, invalid values fall back to `full`); `applyMotionIntensity` keeps it synchronized with server hydration/reset. The provider listens to `prefers-reduced-motion: reduce` (`MotionConfig reducedMotion="always"`), and CSS disables animations/transitions under both `data-motion="off"` and system reduced motion. `soft` shortens duration/amplitude tokens; `full` is default. Live portrait videos already pause to posters whenever reduced motion is active.

### 2.5 Initial JS budget & honesty

- The Motion runtime shell (`m`, `LazyMotion`, `MotionConfig`, `AnimatePresence`) and new components add a bounded amount to the initial bundle while all layout/animation features remain in the lazy `domLayout` chunk.
- Measured initial JS gzip after this change: **321,065 B** (up from 301,154 B after Batch 1). The historical `307,200 B` (300 KiB) budget is raised modestly to `332 KiB` = **339,968 B** in `scripts/audit-ui.mjs` (well under the requested `<= 340,000 B` ceiling), and `audit:ui --strict` continues to fail on budget overflow, contrast, hit targets, icon sizes, overflow, and non-GPU transitions. No audit check is removed or weakened.
- `DESIGN.md` and `docs/06-ui-ux-spec.md`/`docs/core/05-ui-ux.md`/`docs/09`/`docs/17` document the new material, motion intensity, ribbon states, and budget.

## 3. Consequences

- Users get a cohesive, theme-aware tactile surface language and an opt-out / softer motion control without changing the literary chat rules (`#chatScroll` remains free of avatars, timestamps, and inline copy buttons).
- Existing backup/restore and older `ui_prefs_v1` payloads remain compatible via Zod default `'full'`.
- The lazy `domLayout` chunk is fetched on demand after initial paint; tests rendering components outside the provider remain safe because `m` falls back to the default context.
- Rollback is a pure UI commit revert plus restoring the previous `INITIAL_JS_BUDGET_BYTES`; no database migration or schema table is added.

## 4. Verification

- `pnpm build && pnpm typecheck && pnpm lint && pnpm test`
- `pnpm verify`, `pnpm eval`, `pnpm e2e:phase2`, `pnpm e2e:runner`, `pnpm e2e:smoke`
- `pnpm audit:ui --strict` — 41 scenarios, failed none, non-GPU transitions 0, contrast pass, 44px hit targets, no overflow, initial JS gzip **321,065 B / 339,968 B**.
- Real WSL 8080 desktop/mobile/midnight-study screenshots inspected personally, including listening ribbon, delivery/board cards, reminders, Collection/detail page 8, long app/content, Watch detail, Settings → 外观 motion intensity, and dark-theme cards.
