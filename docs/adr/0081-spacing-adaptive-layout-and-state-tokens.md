# ADR-0081 · Spacing, Adaptive Layout, State Tokens & Disclosure/Copy Guardrails

- **Status**: Accepted and implemented (2026-12-24, frontend design-system foundations).
- **Scope**: Design Tokens / Web UI / Copy / Docs / Verification Gates / Testing.
- **Supersedes / amends**: Amends ADR-0044's token and breakpoint surface by adding `space`, `layout`, `type`, `state`, `icon`, `radiusXs`, `breakpoint.wide`; amends ADR-0073's elevation/radius rules by mapping every component elevation shadow to the theme-tinted `--ailora-shadow-*` tokens. Visual identity (four themes, font families, paper grain, seal red, icon family, DOM contracts) is unchanged.
- **Related**: ADR-0044 (W0–W4 design system), ADR-0073 (motion/material), ADR-0070 (receipt provenance fold), ADR-0061 (presentation voice), ADR-0080 (declarative light interactions), `DESIGN.md`, `docs/06-ui-ux-spec.md`, `docs/core/05-ui-ux.md`.

---

## 1. Context

The 2026-12-24 read-only audit found Ailora's design constitution was strong but not enforced at the stylesheet layer:

- 9 `desk-*.css` files held **909 spacing px tokens**, **58.6% off the 4px grid** (`5/7/9/11/13/14/18/22` hand-tuned values).
- Media queries used **12 widths** (`359/520/600/620/639/640/641/760/767/768/1023/1024`) while the `mobile/tablet/desktop` tokens had **0 CSS references**.
- `--ailora-chat-max-width` (660px) and `--ailora-touch-target-min` (44px) had **0 references**; `--ailora-radius-*` tokens were each referenced once; raw radii `7/9/11/12/13/15/16/18/22` and two neutral-black dialog/card shadows bypassed ADR-0073.
- Typography still carried raw `10/10.5/11px` declarations below the 12.5px token floor and `var(--ailora-text-*, …)` fallbacks; TSX used `text-[10px]`/`text-[11px]` arbitrary classes and non-ladder arbitrary radii.
- The six public systems referenced in the 2026-12-24 review (Apple HIG, Material 3, Fluent 2, IBM Carbon, Atlassian, Ant Design) converge on the same invisible foundations: a spacing unit and exception rule, window classes and canonical layouts, state/elevation ladders, and plain-language progressive disclosure. Their visual skins (Material tonal color/FAB/ripple, Fluent acrylic, Apple materials, Ant 24-column dashboard grid, Carbon enterprise density) conflict with Ailora's paper-and-ink character.

## 2. Decision

### 2.1 Spacing scale (borrow Fluent 2 / Carbon / Atlassian)

- Add a DTCG `space` group: `0, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80px` plus `neg2/neg4` geometry tokens and semantic aliases `inline.*`, `inset.*`, `stack.*`, `page.*`.
- **4px base**; `2` is an optical micro-unit; `2/6/10` half-steps are restricted to icon-label gaps and compact control interiors. Tiers: tight `0–10` (icons/badges), component `12–24` (cards/fields), layout `32–80` (page/sections/empty states). Negative spacing is limited to `-2/-4`; only two documented geometry overrides remain (`-190px` fan-deck centering, `-10px` voice-bar centering) and are allowlisted in the gate.
- Spacing tokens do **not** scale with `--ailora-ui-scale`; the 44px touch-target floor must never shrink.
- CSS migration maps legacy values contextually (`14px`: gap → 12, padding/margin → 16; `18px` → 20; `11/13px` → 12; `22/26px` → 24; etc.). 97% (775/795) of spacing declarations now consume `var(--ailora-space-*)`; remaining values are documented responsive `clamp()/env()/calc()` expressions or the two geometry exceptions.

### 2.2 Window classes & layout contract (borrow Material 3 / Fluent 2 / Apple)

- Canonical window classes: **Compact ≤639px**, **Medium 640–767px**, **Expanded 768–1023px**, **Large 1024–1439px**, **Wide ≥1440px** (new `breakpoint.wide`). CSS media queries may only use `max-width: 639/767/1023` (documented micro exception `359` for the collection toolbar) and `min-width: 640/768/1024/1440`; `520/600/620/640-max/641/760` are retired. Component-local narrow behavior uses existing `minmax`/layout flow rather than new global breakpoints.
- Add DTCG `layout` tokens and consume them in CSS: `chatColumn=720px`, `bubbleMax=590px`, `deliveryMax=560px`, `companionDesktop=132px`, `companionCompact=96px`, `panelWidth=312px`, `panelInset=16px`, `panelMobileMaxHeight=86dvh`, `settingsMax=1060px`, `settingsHeight=840px`, `settingsRail=238px`, `dialogCompactMax=560px`, `cardMin=230px`, `splitLeftMin=340px`, `splitRightMin=360px`.
- Existing `dimension.chatMaxWidth=660px` is consumed as the `.chat-scroll` measure ceiling inside the 720px dialogue column; `dimension.touchTargetMin=44px` is consumed by `.icon-btn` and `.ailora-btn`.
- Delete the stale `desk-panels.css` 920×740 Settings dialog override (Settings owns 1060×840 in `desk-settings.css`; Compact uses `min(96vw, 560px)`).
- Four layout templates: **Feed** (dialogue), **List-Detail** (Collection/Goals/Apps/device files), **Two-pane Dialog** (Settings/search/detail), **Panel** (overlay companion/panel sheets). No global 24-column or 16-column dashboard grid.

### 2.3 Typography, radius & elevation ladders

- Add `type` tokens: `minVisible=12px`, line heights (`brand 1.15`, `title 1.25`, `heading 1.35`, `bodyReading 1.8`, `bodyUi 1.55`, `small 1.45`, `label/caption 1.35`, `eyebrow 1.3`), weights (`400/500/600`) and tracking (`0` body, `0.03em` Latin eyebrow).
- Replace every raw CSS `font-size` below 12px and every stale `var(--ailora-text-*, px)` fallback with `--ailora-text-*` scale tokens; raw TSX `text-[Npx]` arbitrary classes are migrated to `text-xs/sm/base/md/lg/xl`. Only the responsive display `clamp(21px, 3.2vw, 28px)` remains, with a floor above 12px.
- Radius ladder: `radiusXs=6px`, `radiusSmall=10px`, `radiusMedium=14px`, `radiusCard=20px`, `radiusPill=999px`. Components migrate to tokens; `>=24px` values are reserved for companion/portrait/panel shape geometry. Tailwind radius variables (`--radius`, `--radius-sm/md/lg/xl/2xl/3xl`) are bridged to the same ladder so utility classes and custom CSS agree.
- Elevation is restricted to the existing ADR-0073 `shadow.themes` tokens (`soft/card/lifted/island/overlay`); raw neutral outer `box-shadow` values in component CSS were migrated to the nearest elevation token. `inset`, `color-mix` focus rings and accent-colored highlight shadows remain allowed. Tailwind `--shadow-*` theme vars are bridged to the same tokens.

### 2.4 State, focus & motion rules

- Add `state` tokens: `disabledOpacity=0.45`, `hoverAlpha=0.05`, `pressAlpha=0.09`, `focusWidth=2px`, `focusOffset=2px`; `toCssVariables` emits polarity-aware `--ailora-state-hover-layer`/`press-layer`, `--ailora-state-disabled-opacity`, `--ailora-focus-width`, `--ailora-focus-offset`; `--ailora-focus-color` resolves to `--ailora-text-primary`.
- All component `:focus-visible` outlines use `var(--ailora-focus-width) solid var(--ailora-focus-color)` with `var(--ailora-focus-offset)`; a low-specificity `@layer base` fallback covers generic links/buttons/inputs/summaries/tabindex targets. No ripple, no translucent Material state layers, no acrylic/mica/vibrancy.
- Existing ADR-0073 durations/easings/GPU-only rules stay authoritative; the review's named motion recipes (press, hover lift, enter, exit, overlay, panel, confirm, stagger ≤5) are documentation-only and add no durations.
- Add `icon` size tokens (`16/18/20/24px`, default stroke `1.5`); the vendored MIT `lucide-animated` family remains the sole native icon source.

### 2.5 Progressive disclosure & engineering-copy guardrails

- Three-layer information model:
  - **L1 now**: result, decision, primary action, honest error/blocking state — always visible; never hidden inside disclosure.
  - **L2 on demand**: low-frequency configuration (`高级配置`, `查看全部`, `改动记录`, `详细说明`) — explicit labelled triggers with `aria-expanded`, keyboard support, focus return and 44px hit area; no nested modal chains; errors and empty states are never folded away.
  - **L3 provenance**: `run_*`/`msg_*` identifiers, raw statuses, logs, JSON and source citations — folded by default in `ReceiptDrawer` details, request details, or copyable log/detail views (ADR-0070 contract unchanged).
- Settings order stays effect-first; switches and first-time opt-ins explain both enabling and disabling consequences before the second confirmation; slips dissolve but durable decisions remain recoverable in `请示`/`足迹`/`出处`.
- User-facing copy stays **effect-first, second-person, one thought per sentence, verb+object actions, honest status, no invented concepts**. L1/L2 must not contain backend/architecture terms (`Fast Path`, `Outbox`, `Prompt Cache`, `Durable Run`, `SQLite`, `FTS5`, `CAS`, `embedding`, `sidecar`, `sandbox-broker`, `BoardBridge`, `model_usage`, `event_log`, `llm_providers`) or raw internal identifiers/status enums (`run_*`, `msg_*`, `verified_pass`, `env_unavailable`, etc.). Required technical inputs (`API Key`, `HTTPS`, `sha256`, `origin`) stay with a plain-language explanation. Existing copy is not rewritten silently; any violation found is listed for review.
- `scripts/check-user-copy.mjs` (AST scan, self-test) enforces the copy boundary for typed copy dictionaries and JSX text/user-facing attributes. `containsInternalFailureLeak` remains the server-side last-resort fail-closed guard; its vocabulary is not expanded.

### 2.6 Verification gates

- `scripts/check-design-tokens.mjs` (wired into `pnpm verify`, with `--self-test`) fails on raw spacing, non-canonical breakpoints, raw/sub-12px font sizes, off-ladder radii, raw outer elevation shadows, and required tokens that are not consumed by CSS.
- `scripts/check-user-copy.mjs` (wired into `pnpm verify`, with `--self-test`) fails on banned engineering copy in typed copy dictionaries and JSX text/user attributes.
- `scripts/check-ui-primitives.mjs` continues to enforce the circular ribbon indicator, accepting either literal `999px` or `var(--ailora-radius-pill)`; the tokens test pins `--ailora-radius-pill` to `999px`.

## 3. Migration & Consequences

- Phase 0–5 executed on branch `feat/design-system-foundations`: token schema/generator/tests → breakpoint and layout contract → CSS spacing/radius/font/shadow migration → TSX arbitrary text/radius/shadow migration → state/focus and copy gates → docs and ADR.
- Existing DOM contracts, all four themes, font families, paper grain, brand media, icon family, copy strings, routes, APIs, migrations, and JS budgets are unchanged; no runtime dependency was added.
- Expected measurable outcome: spacing token coverage ≥95% (measured 97%, 775/795 declarations; remaining are responsive clamp/env/calc expressions or documented geometry/optical/viewport exceptions), canonical breakpoint set only, zero visible text below 12px, zero off-ladder component radii, zero raw neutral elevation shadows, and zero engineering-copy leaks in scanned user surfaces.
- Rejected: adopting Material 3 dynamic color/FAB/ripple, Fluent acrylic/mica/Segoe, Apple materials/SF fonts, Ant 24-column dashboard grid, Carbon enterprise density, or any new user-visible density/layout setting. Ailora remains a quiet paper-and-ink reading companion, not a control console.
