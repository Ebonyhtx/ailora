# ADR-0037 · Design System v2.1 — Calm Paper-Ink Palette, Single-Source Theme CSS, Variable Serif & Signature Icon Motion

- **Status**: Accepted (2026-12-16)
- **Domains**: Web UI / Design Tokens / Typography / Icons / Dependencies / Testing
- **Related**: ADR-0030, ADR-0026, ADR-0033
- **Schema changes**: None (no migration required)

## Context

The Design System v2 audit found several user-visible rough edges behind the four paper-and-ink themes:

1. The shipped palettes drifted from their claimed calm literary register: warm-canvas surfaces leaned yellow, light-theme vermilion and pine accents clashed at high chroma, and the warm dark theme read brown-black with salmon highlights. Several text tokens (`textMuted`, `accentSeal`, `accentAmber`, `success`, `danger`) fell below WCAG AA 4.5:1 on at least one surface, while `auditThemeContrast` only checked nine pairs.
2. `desk.css` duplicated palette values from `theme.tokens.json`, `theme.tokens.json` still carried an unused legacy `color.light`/`color.dark` fork, and `theme-init.js` set only `data-theme` plus a hard-coded background. Deep themes therefore flashed the light canvas on reload and could not rely on static CSS variables before React mounted.
3. Noto Serif SC was bundled as three static weights (nine megabytes and hundreds of `@font-face` slices) instead of a single variable family, inflating both CSS and font payloads.
4. Motion durations conflicted between `theme.tokens.json` (`150/300/480ms`) and `desk.css` (`100/160/240/360/280ms`).
5. The user approved a more expressive icon motion direction without changing the single Phosphor icon family.

## Decision

### 1. Calm, low-chroma paper-and-ink palette

- All four themes are retuned in `packages/design-tokens/theme.tokens.json` toward neutral paper surfaces, quieter dark canvases, softer cinnabar/terracotta seal accents, and less saturated celadon/sage accents. The canonical values live only in the token file.
- Every text-bearing token (`ink`, `muted`, `textSecondary`, `textMuted`, `accent`, `accentSeal`, `accentAmber`, `success`, `danger`) must reach **≥4.5:1** on every surface (`bg`, `chatBg`, `panel`, `panelSubtle`, `elevated`, `surfaceSubtle`). Inverse text (`accentSealInk/accentSeal`, `actionInk/actionBg`, `meBubbleInk/meBubble`) is also checked at ≥4.5:1; `coral` and semantic accents keep ≥3:1 as UI/large-text accents.
- `auditThemeContrast` expands from 9 pairs to the full surface/token matrix so custom palettes fail closed on any regression.

### 2. Single-source theme CSS and flash-free first paint

- `scripts/generate-theme-css.mjs` imports the design-token palette module (Node 24 native TypeScript execution) and writes two files from the same tokens: `apps/web/src/styles/theme-tokens.generated.css` (default `:root`, per-theme `:root[data-theme='…']` blocks, and a `prefers-color-scheme` fallback for `:root:not([data-theme])`) and `apps/web/public/theme-init.js` (synchronous bootstrap with the generated theme→surface map so `theme-color`, `color-scheme`, background and `data-theme` are correct before the stylesheet or React mounts).
- `apps/web` `dev`/`build` run the generator first; `pnpm check:theme-css` (also in `verify`) fails if either committed generated file is stale.
- `desk.css` imports the generated CSS and keeps only non-palette layout/typography variables; duplicate palette declarations and the legacy `color.light/dark` fork are removed.
- `theme-init.js` is generated and sets `data-theme`, `data-theme-pref`, background, and meta attributes with no hand-written duplicate hex values. Runtime theme application still writes the same token bundle for cross-platform/board consumers and tests.
- Export/board templates (`artifact-download.ts`, `board-bridge.ts`) align their font stacks with `Noto Serif SC Variable`/`JetBrains Mono Variable` (with static fallbacks) and exported document colors read the light palette tokens.

### 3. Variable Noto Serif SC

- Replace `@fontsource/noto-serif-sc/400/500/600.css` with `@fontsource-variable/noto-serif-sc@5.3.2` and import its variable CSS once.
- `font.serif` in the token file now prioritizes `Noto Serif SC Variable` while keeping system serif fallbacks; the static `@fontsource/noto-serif-sc` dependency is removed.

### 4. Unified motion tokens

- `duration` in `theme.tokens.json` becomes `micro 100ms / fast 160ms / base 240ms / gentle 360ms / panel 480ms`; `toCssVariables` emits both `--ailora-duration-*` and `--ailora-motion-*` aliases, with `--ailora-motion-wing` mapped to the 480ms panel duration.
- `desk.css` consumes the generated motion variables instead of maintaining a second set.

### 5. Signature icon motion without a second icon family

- Keep Phosphor (`@phosphor-icons/react`) as the single icon family. For high-intent touchpoints (send, copy→check, bookmark, search, settings, create/close, trash, mic, refresh, lock/eye, sparkle), adopt a selective signature motion layer with spring overshoot, part separation, stamp/ink-drop choreography, and state-linked transforms.
- Reference MIT open-source Phosphor motion recipes (e.g. `ln-dev7/icons-animated`, `smammar100/Iconimate`) only as copy-in inspiration or adapted components with license notices; do not add a second icon family, auto-loop motion, or a new runtime dependency in this ADR. Any copied source must keep MIT notices in `THIRD_PARTY_NOTICES` and be verified against Motion 15 public APIs.
- All icon motion must respect `prefers-reduced-motion`, preserve 44×44px hit targets, and never auto-play. The 250KB gzip initial JS budget remains the W4 target: the W1 build measures 256KB gzip (~6KB over), which `audit-ui` reports honestly as `buildBudget` FAIL until lazy-splitting lands (signature motion itself is CSS-only, no new runtime dependency).

### 6. Cascade layering, Tailwind theme bridge, z-index scale & UI audit

- `desk.css` declares an `@theme inline` bridge so Tailwind `font-sans/serif/mono`, `text-xs…2xl`, radius, semantic color and easing utilities consume Ailora tokens instead of Tailwind defaults. Custom component styles after the token root blocks live in `@layer components`, letting Tailwind utilities win predictably (fixing defeated `border-0`/`p-0`/`min-w-*` overrides) and removing duplicate `.ailora-switch` definitions and the overridden mobile Settings width rule.
- `zIndex` and `breakpoint` token groups are added to `theme.tokens.json` and emitted as `--ailora-z-*` / `--ailora-breakpoint-*` variables; structural layers (grain, top chrome, companion panel, popovers, modal/lightbox/toast, portalled popups) consume the semantic scale.
- `scripts/audit-ui.mjs` (`pnpm audit:ui`) boots an isolated server against the built web app and audits the real UI across four themes, desktop/tablet/mobile widths and all six Settings tabs: visible text <12px, runtime contrast, token contrast, 44px hit targets, icon-button labels, decorative SVG `aria-hidden`, horizontal overflow, first-paint theme variables, retired labels, Settings tab count, and JS/CSS/font budgets. It writes `report.json`, `report.md` and screenshots under `.ailora-ui-audit/`; `--strict` turns threshold failures into a non-zero exit.

## Consequences

- Themes read calmer and more legible in both light and dark modes; contrast failures become CI-visible instead of shipping silently.
- First paint applies the resolved theme without a light flash, and palette edits require changing one JSON file plus regenerating.
- Variable Noto Serif SC removes roughly 3.5MB of duplicate font payload and hundreds of `@font-face` declarations.
- Motion durations have one source of truth; existing components keep working through the `--ailora-motion-*` aliases.
- W1 implements signature icon motion as a dependency-free `.ailora-sig` CSS layer over existing Phosphor SVGs (one-shot hover/focus/active and confirmed-state recipes, no auto-loop, disabled at 0ms/removed under `prefers-reduced-motion`), alongside the 16/18/20/24 optical size contract, `aria-hidden`/label discipline, semantic button variants, GPU-only transitions and media loading attributes. `scripts/audit-ui.mjs` now also fails on visible icons under 16px, non-GPU CSS transitions and broken reduced-motion signature behavior. No third-party icon source was copied, so `THIRD_PARTY_NOTICES.md` is unchanged.
- W2 adopts existing Base UI primitives without new dependencies: `Switch` (10 toggles, preserving secondary confirmations), roving-focus/keyboard `Tabs` (Settings, Companion Panel, spreadsheet sheets), and `Tooltip` replacing the 35 `data-tooltip` pseudo-element hints. Form controls receive explicit localized labels and `aria-invalid`/`aria-busy` states; `TimeField` gains roving listbox keyboard control and `aria-activedescendant`; `ModelEditModal` uses combobox semantics without nested option buttons; `NumberField` keeps its free-form string commit semantics while localizing step labels. Native dialogs share `useAiloraDialog` and confirmations use `ConfirmDialog`; the two ChatStream overlay dialogs gain focus trap/restore and the split separator is keyboard-resizable. Destructive actions in Collection (boards, items, permanent trash deletes), Watch, Ribbon, Security, and Models require confirmation; mutated actions surface failure states and detail dialogs render loading/retry UI instead of blank shells; `ModelsSection` rolls back optimistic drafts on save failure; `html lang` follows the active locale. `scripts/audit-ui.mjs` adds `unlabeledControls`, `invalidAria`, and `unlinkedTabs` checks (all 0, with explicit `aria-controls`/`aria-labelledby` linkage on every Tabs surface). At the end of W2 the initial JS bundle measured 309KB gzip against the 250KB budget because the new Base UI primitives landed in the initial chunk; `buildBudget` stayed an honest W4 lazy-splitting gap.
- W3 polishes the six Settings tabs and high-traffic surfaces without adding runtime dependencies: card typography and spacing tokens, paper-sheet theme previews with centered mobile cards, a compact provider list and localized model provider/protocol metadata plus a CopyBundle dictionary covering every catalog pricing note (tested for cache-write, off-peak, long-context and deprecated notes) in the edit modal and picker, localized MCP placeholders and backup copy (no `.zip`/byte noise), unified empty states for Usage and Settings search (no-match replaces the stale pane title/`aria-label`, hides stale panels and removes the duplicate sidebar hint while announcing via `role="status"`), delivery cards without file sizes or repeated fallback copy (quiet placeholder bars) and full-width mobile delivery groups whose narrow-screen actions move below the bubble while staying keyboard-focusable, localized Search result types (including PDF, Office and CSV) with platform-specific shortcut hints and loading feedback, Collection cards/details (including citation subtitle and recycle bin) without byte/date noise, Onboarding submit spinners with `aria-busy`, `SoftScroll` update deduplication, safe-area padding for mobile companion/workspace/onboarding/dialog/composer surfaces, `100dvw`/`inset:0` preview dialog sizing, and computed `--chat-scroll-top` chat padding with a landscape rule. `audit-ui` covers 37 scenarios with every check passing except the honest W4 `buildBudget` gap (312KB gzip initial JS).
