# ADR-0030 · Design System v2 — Complete Theme Tokens, Typography, Icons, Base UI Primitives & Motion

- **Status**: Accepted (2026-12-15)
- **Domains**: Web UI / Design Tokens / Testing / Dependencies
- **Related**: ADR-0004, ADR-0009, ADR-0029
- **Schema changes**: None (no migration required)

## Context

The six-tab Settings dialog inherited a visually inconsistent surface layer:

1. Theme switching only applied part of the palette. `theme.ts` overwrote selected CSS variables from a hand-maintained `SURFACE_OVERRIDES` table, left `--ailora-accent-sage/amber/danger` static across themes, and theme cards rendered a single hard-coded `dotColor` rather than a real palette preview. Selection styles (`settings-tab-icon`, primary buttons, segmented controls, usage range pills) filled with `--ailora-accent-ink`, which collapses to a near-black block on light themes and made theme switching hard to perceive.
2. Typography used ad-hoc sizes between 10.5px and 13px for most settings labels, mixed serif card headings with sans controls, and fell back to Microsoft YaHei on Windows for UI sans text because only Noto Serif SC was self-hosted.
3. Icons came from Lucide with a single stroke weight and inconsistent optical sizing, with no wrapper or state contract.
4. Modal and sidebar scroll regions exposed native Windows scrollbars; `Models`, `Security`, `MemoryRhythm`, and `DeviceData` still rendered native `<select>`, `<input type="checkbox">`, `<input type="time">`, and `<input type="number">` controls with no shared focus/press/motion states.
5. Motion was ad-hoc and some hover transitions animated background-color/border/box-shadow instead of GPU-only transform/opacity.

## Decision

### 1. One complete semantic palette per theme

- `packages/design-tokens/theme.tokens.json` remains the sole source of truth for the four paper-and-ink themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate`). Each theme carries every semantic token consumed by the web app: canvas/panel/elevated/subtle surfaces, primary/secondary/muted text, ink, line, accent, seal/coral, success/sage, amber, danger, action/selection states, and chart series.
- `toCssVariables(themeId)` emits the complete web CSS variable set (`--ailora-surface-*`, `--ailora-text-*`, `--ailora-accent-*`, `--ailora-border-*`, `--ailora-chart-*`, `--ailora-font-*`, `--ailora-duration-*`, `--ailora-easing-*`). `apps/web/src/lib/theme.ts` applies that bundle verbatim; the duplicated `SURFACE_OVERRIDES` table is removed. `theme-init.js` mirrors the real canvas colors to prevent a first-paint flash.
- Selected/active controls use theme accent tints and accent ink (never a near-black fill); primary actions use the pine accent with a surface-paper ink so every theme has readable contrast. `Appearance` cards render a miniature of each theme's actual canvas, panel, ink, seal, accent, and status colors; `system` shows a light/dark split preview.
- Hard-coded colors in Settings (including the Usage chart `#b87638`) are replaced by semantic tokens. Token tests assert every theme defines the complete semantic key set and passes contrast checks.

### 2. Typography system

- `@fontsource-variable/noto-sans-sc` is self-hosted alongside Inter/Newsreader/Noto Serif SC/JetBrains Mono. UI controls and body copy use Noto Sans SC (with Inter for Latin); literary headings and conversation prose keep the serif stack; numeric data uses tabular numerals and mono where appropriate.
- Settings adopt a fixed token scale (`12 / 13 / 14 / 16 / 20 / 24 / 32px`, line-heights `1.25–1.6`, weights `400/500/600`). Controls/body copy no longer drop below 12px, section labels avoid uppercase tracking on CJK, and card headings use the serif only where the editorial register helps; form labels and values remain sans.

### 3. Icons and interactive primitives

- Icons migrate to **Phosphor** (`@phosphor-icons/react`, MIT) as the single Ailora icon family with optical sizes `16 / 18 / 20 / 24` and weight states (`regular` rest, `fill` selected/active). Ailora-brand glyphs (seal, companion, bookmark ribbon) remain custom SVG on the same 24 grid, and `lucide-react` is removed. No mixed-family imports are allowed.
- Headless behavior comes from **Base UI** (`@base-ui/react`, MIT): `Select`, `Checkbox`, `Switch`, `Dialog`/`Popover`/`Tooltip`/`Tabs` as needed. Ailora owns the styling tokens; no stock visual theme is shipped. Native `<select>`, `<input type="checkbox">`, `<input type="time">`, and `<input type="number">` in Settings are replaced by Ailora components with identical labels, options, values, and keyboard behavior.
- Scrollable surfaces inside Settings and the shared modal surfaces use an Ailora `ScrollArea` with hidden native scrollbar and a low-contrast overlay thumb that appears only while scrolling/hovering, leaving wheel, touch, and keyboard scrolling intact.

### 4. Motion and state contract

- **Motion** (`motion`, MIT, `motion/react`, `LazyMotion` + `domAnimation`) is the single motion runtime for presence/layout/enter-exit and chart transitions; simple hover/press states stay in CSS. Motion uses only `transform`/`opacity` (and SVG path/length transitions where needed); hover tint overlays use pseudo-element opacity rather than animating layout/color continuously.
- Shared state contract: rest → hover → active/pressed → focus-visible → selected → disabled → after-feedback. Durations are tokenized (`100ms` micro, `160ms` fast, `240ms` base, `360ms` gentle) with calm easing; all non-essential motion is disabled under `prefers-reduced-motion: reduce`.
- The Settings dialog keeps its existing geometry (960×760, 224px sidebar, six tabs), information hierarchy, labels, click paths, and tone. No new tabs, cards, entries, explainers, or ambient animations are introduced by this ADR.

### 5. Bundle and verification guardrails

- Web initial JS stays within the existing release budget (`<= 250 KB` gzip) and no second icon/motion/chart library is added. Charts remain bespoke SVG rather than adding a charting dependency.
- Tests verify: complete theme variables for all four themes and `system`, distinct theme previews, no near-black fill token on selected Settings controls, all Settings native controls replaced, reduced-motion behavior, and Settings tab/section/entry DOM invariants.

## Consequences

- Every theme visibly changes paper, ink, accents, chart colors, and selection states; the Appearance page previews the real theme rather than a single dot.
- Settings typography and controls become readable and consistent on Windows and macOS without external font/CDN calls or network dependency.
- `@base-ui/react`, `@phosphor-icons/react`, `motion`, and `@fontsource-variable/noto-sans-sc` become explicit top-level web dependencies recorded here; `lucide-react` is removed once the migration is complete.
- Native controls and exposed scrollbars disappear from Settings; keyboard and screen-reader behavior remain equivalent or better.
- Icon/motion changes are rolled out with before/after checks; no unrelated feature surface, copy, or entry point is added.
