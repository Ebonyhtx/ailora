# Ailora Design System Constitution

Portable design rules for UI and multi-platform preview work in this repository. The single authoritative source of truth for numeric color, typography, dimension, and motion values is [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json); do not duplicate raw numeric hex palettes into feature docs. For full UX flows and viewport ergonomics, see [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) and [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md).

---

## 1. Product Character (「素笺案头 · 开卷双翼」)

Ailora is an intimate, serene literary companion space—NOT an engineering debugger or dashboard.

- **Cotton Paper Restraint**: Tactile borderless tonal layering across four curated paper-and-ink themes + `system`.
- **Conversational Purity**: Main stream (`#chatScroll`) renders **zero** per-message avatars, **zero** persistent bubble copy buttons (quiet hover ghost actions appear outside the bubble on desktop fine pointers), and **zero** timestamps; interactive single-select, multi-select, theme, setup, and approval slips dissolve upon decision or expiry (the **`请示`** ledger archives approvals).
- **Brand Mark (`Character-as-Mark`) & Top-Center Living Companion (`ADR-0015`)**: Brand identity merges the app icon (`素墨伴侣徽章`, a high-contrast monochrome sumi-ink character lockup with a delicate vermilion touch) and Ailora's default companion persona. Quiet idle chrome displays crisp static ink-line art in the **Top-Center Living Companion** (`#topCompanionTrigger`: `132px` on desktop, `96px` at `<= 640px`; click 1 unfolds the bookmark ribbon, click 2 opens the overlay Left Companion Panel). There is no left-margin `#deskPortrait`.

---

## 2. Four Paper-and-Ink Themes (`+ system`)

All four themes obey WCAG AA (`>= 4.5:1` contrast) and are stored as canonical tokens under `color.themes` in [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json):

| Theme ID | Display Name | Surface Character | Primary Ink | Accent Role |
| :--- | :--- | :--- | :--- | :--- |
| `cotton-paper` *(default light)* | 素笺暖纸 | Warm cotton paper + ivory letter sheet | Warm sumi charcoal | Pine celadon + vermilion seal CTA |
| `celadon-mist` *(cool light)* | 青瓷雾纸 | Cool mineral mist paper + pale jade linen | Slate sumi | Pine celadon + muted cinnabar CTA |
| `midnight-study` *(default dark)* | 松烟墨夜 | Obsidian linen midnight paper | Soft warm ivory | Sage celadon + warm vermilion CTA |
| `ink-slate` *(cool dark)* | 寒潭玄墨 | Deep slate obsidian paper | Cool parchment ivory | Mist celadon + terracotta seal CTA |

- Selecting `system` resolves automatically to `cotton-paper` (light) or `midnight-study` (dark).
- **View Transitions**: Theme switching wraps DOM attribute updates inside `document.startViewTransition(...)` ONLY when supported and `!matchMedia('(prefers-reduced-motion: reduce)').matches`; otherwise switches instantaneously.
- **Single-Source Theme CSS**: `scripts/generate-theme-css.mjs` emits both `apps/web/src/styles/theme-tokens.generated.css` (`:root` default, `:root[data-theme='…']` overrides, and a `prefers-color-scheme: dark` fallback) and the synchronous `apps/web/public/theme-init.js` bootstrap (including a generated theme→surface map; Vite inlines it directly into `dist/index.html` at build time for 0-RTT first paint per ADR-0097) from `theme.tokens.json`, so first paint sets the resolved theme, background, `color-scheme`, and `theme-color` without a light flash or hand-maintained duplicate hex values.
- **No Raw Colors**: Components consume semantic tokens (`bg`, `chatBg`, `panel`, `panelSubtle`, `meBubble`, `ink`, `muted`, `faint`, `line`, `accent`, `accentSoft`, `coral`, `coralDeep`, `coralSoft`, `success`, `danger`)—never hardcoded one-off hex codes. All text-bearing tokens pass ≥4.5:1 on every surface via `auditThemeContrast`.
- **Theme-Tinted Depth (ADR-0073)**: `shadow.themes.<theme>.{soft,card,lifted,island,overlay}` define layered, hue-tinted diffusion shadows (warm umber cotton, mineral green-ink celadon, warm obsidian midnight, cool slate ink-slate) emitted as `--ailora-shadow-*` plus polarity-aware `--ailora-highlight-top` / `--ailora-sheen` (`rgba(255, 255, 255, 0.22)` on light themes, `rgba(255, 255, 255, 0.07)` on dark themes); components never invent neutral black shadows. `theme-init.js` also applies saved `data-motion` before first paint.

---

## 3. Self-Hosted Variable Typography (3 Font Families)

Runtime Web/Desktop/PWA bundles package fonts via `@fontsource-variable/*` (zero external CDN calls, offline-first, OFL-1.1) declared under `font` in [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json):

| Token | Font Stack | Role |
| :--- | :--- | :--- |
| `--font-serif` | `Newsreader Variable`, `Noto Serif SC Variable`, platform serif fallbacks | Primary literary dialogue prose, brand signature (`Ailora`), seal chapter headings (`〇一 / 〇二`) |
| `--font-sans` | `Inter Variable`, platform CJK sans fallbacks | Compact chrome, tabs, settings, tooltips, thumb buttons |
| `--font-mono` | `JetBrains Mono Variable`, platform monospace, explicit CJK sans fallback | File paths, hashes, IDs, code blocks inside `文档` / `系统文件` (explicit CJK fallback prevents Windows SimSun fallback) |

- **Markdown Typeset (`.ailora-md`)**: three local controls (`--md-size`, `--md-leading`, `--md-flow`) govern measure, leading, and vertical rhythm. Block spacing is expressed only through `* + * { margin-block-start }` (never `:first-child`/`:last-child`), so streaming appends never shift earlier blocks; `line-break: strict` and `word-break: normal` keep Chinese punctuation and mixed Latin/CJK lines stable while existing bubble DOM classes stay unchanged.

---

## 4. Motion, Hit Targets & Craft Rules

- **GPU-Only Composited Motion**: Animate **strictly** `transform` and `opacity` with the unified `duration` tokens (`100ms` micro, `160ms` fast, `240ms` base, `360ms` gentle, `480ms` panel dual-wing drawer slides using `linear(...)` spring after `cubic-bezier` fallback). Never animate `width`, `height`, `top`, `left`, `margin`, colors, borders, or shadows in transitions; state color changes apply instantly while only transform/opacity move. `scripts/audit-ui.mjs` fails on any visible non-GPU transition.
- **Action Button Family**: Buttons use four semantic variants on `.ailora-btn` — `seal` for primary CTAs (send, approve, onboarding), `pine` for primary actions (save, add, create), `paper` for secondary actions, and `ghost` / `.icon-btn` for icon controls. Compact `.ailora-btn-sm` keeps a 44px vertical hit area via a non-overlapping pseudo-element extension.
- **Single Icon Family & Open-Source Motion**: Native UI icons come solely from open-source icon libraries (vendored MIT `lucide-animated` under `components/icons/lucide-animated/`, bridged by `components/motion/icons/index.tsx`, plus `lucide-react`, with zero hand-drawn `<svg>` UI icons), staying calm monochrome without rainbow fills or solid-filled active icon boxes. Visible rendered icons stay crisp and accessible (`aria-hidden="true"` on decorative icons, accessible labels on icon-only buttons).
- **Reduced Motion**: Wrap all ambient animations (Living Portrait gentle breathing, waiting seal halo pulse) inside `@media (prefers-reduced-motion: no-preference)`; under `prefers-reduced-motion: reduce`, spinners stop (`motion-reduce:animate-none`), smooth scrolling becomes instant, and animated icon transforms/loops are disabled (verified by `audit-ui`).
- **Media & Touch Comfort**: Interactive hit targets MUST be at least `44×44px` (`dimension.touchTargetMin`) with clear `:focus-visible` outlines and `aria-label` attributes. Below-the-fold images lazy-load with async decoding and intrinsic dimensions where known; videos use `preload="metadata"` except visibility/reduced-motion-gated buffers.
- **Native Round Material, Opaque Controls & Flowing Waveform (ADR-0073)**: Floating chrome, Collection/app cards, delivery cards, settings cards, segmented controls, and dialogs use crisp native `border-radius` (`corner-shape: squircle` retired to prevent corner clipping), top inner highlights, theme-tinted diffusion shadows, and transform-only hover/press depth. Interactive switches, primary buttons, and active tabs render fully opaque theme fills (`--ailora-accent-seal` + `--ailora-accent-seal-ink`, `--ailora-surface-subtle` + `--ailora-border-strong` for unchecked tracks) scoped cleanly via `[data-theme]` CSS in `desk-system.css` without competing Tailwind `bg-*`/`dark:` utilities. Active dark status pills keep opaque high-contrast shimmer troughs. The composer dock embeds `/` quick commands, `@` context mentions, and a 24-bar vertical streaming waveform ribbon (hidden when idle). Long detail dialogs pin footers (`删除` and primary CTAs) via flex-column `dialog[open]` + single `max-height` + `flex-1 min-h-0 overflow-hidden` inner wrappers.
- **App Icons (Ribbon-Only) & Native Ink Media Pack (ADR-0073 §2.10)**: `APP_ICON_GLYPHS` (192 semantic glyphs in `packages/protocol/src/manifests.ts`, single-source across server prompts, `AppSquircleIcon`, and localized labels) renders local `256×256` WebP ceramic/clay icons (`/assets/app-icons/<glyph>.webp`, `475.3 KB` total, subtle micro-rim, no glossy dome) **strictly on the top bookmark ribbon** (never overlaid on chat previews or Collection cards; manual icon-picker entry removed from Collection). The circular `.ribbon-nav-indicator` (`border-radius: 999px`) applies only to the five monochrome core nav buttons (`对话`/`关注`/`收藏`/`信箱`/`浏览`), while active pinned ribbon apps show a centered `4px` `.ribbon-app-active-dot`. Companion, brand wordmark, and editorial plates live separately under `apps/web/public/assets/{brand,companion,editorial}/` in monochrome sumi-ink style (zero clay style mixed into companion portraits); `OnboardingHero` plays `ailora-splash-morph-wide.mp4` light-only via `mix-blend-mode: multiply` with static themed wordmark fallback on dark themes or reduced motion.
- **Motion Intensity & Reduced Motion**: `设置 → 外观 → 动效强度` (`饱满/柔和/关闭`, EN `Full/Soft/Off`) persists `ui_prefs.motion_intensity` (`full|soft|off`, default `full`) in `ui_prefs_v1` and settings backups, with optimistic save + failure rollback. `soft` shortens duration/amplitude; `off` and system `prefers-reduced-motion: reduce` disable animations/transitions globally and pause portrait videos to posters.
- **Primitives, Collection Gallery & Performance**: Interactive UI reuses shared Base UI + Motion primitives (`components/ui/*`, `FlipCard`, `RefineFrame` viewport-queued lazy previews with hidden iframe scrollbars, `SourceStack` floating receipt menu, `TimeWheel` spinbuttons with localized labels, `SwipeToast` 5s undo bar for trash permanent deletes, and `ShredderButton` immediate reminder dismissal with visual strips). Heavy workspaces, dialogs, onboarding, settings tabs, and `qrcode` are interaction-level lazy chunks with quiet `SurfaceFallback` status (inline SVG arc spinner <=20px, no Shadow DOM); Motion layout/animation features stay in lazy chunks. Initial JS budget is temporarily raised to `480KB` (491,520 bytes) gzip (ADR-0073 §2.7–2.10) to converge via lazy-loading later; all other `audit:ui --strict` gates remain unchanged.
- **Whisper-Seeded Guidance**: Prefer subtle, unobtrusive icons that prefill the composer (`"请把虚拟形象改成 "`, `"我要创建一个应用关于 "`) over instructional paragraphs or inline onboarding banners.

---

## 5. Layout, Spacing, Disclosure & Copy (ADR-0081)

- **Spacing scale**: 4px base with `--ailora-space-*` tokens (0/2/4/6/8/10/12/16/20/24/32/40/48/64/80 + neg-2/neg-4); 2px is an optical micro-unit and 2/6/10 half-steps are limited to icon-label gaps and compact control interiors. Tight (0–10) = icons/badges, component (12–24) = cards/fields, layout (32–80) = page/sections/empty states. Spacing tokens stay fixed across all five font scales; the 44px touch-target floor never shrinks.
- **Window classes & layout tokens**: Compact ≤639px / Medium 640–767px / Expanded 768–1023px / Large 1024–1439px / Wide ≥1440px (`breakpoint.wide`). CSS media queries only use canonical boundaries (max 639/767/1023 + documented 359 micro-exception; min 640/768/1024/1440); component-width behavior uses CSS grid/minmax instead of new global breakpoints. Named `layout.*` tokens own chat column 720 / chat measure 660 / bubble 590 / delivery 560 / companion 132–96 / panel 312 / settings 1060×840 / rail 238 / card min 230 / split min 340–360 / dialog compact 560 / touch 44.
- **Typography, radius, elevation & state**: visible text never drops below 12px (`type.minVisible`); every font-size consumes `--ailora-text-*` (line-height/weight/tracking tokens: bodyReading 1.8, bodyUi 1.55, headings 1.25–1.35). Radius ladder is xs 6 / small 10 / medium 14 / card 20 / pill 999 (values ≥24px are reserved for companion/portrait/panel geometry). Component elevation uses only ADR-0073 `--ailora-shadow-{soft,card,lifted,island,overlay}`; raw neutral outer shadows are forbidden. `:focus-visible` uses `2px` width and `2px` offset tokens with `--ailora-focus-color`; hover/press/disabled state tokens exist without Material ripple or translucent layers.
- **Progressive disclosure**: three layers — **L1 now** (result, decision, primary action, honest error/blocking state, always visible), **L2 on demand** (low-frequency `高级配置`/`查看全部`/`改动记录` with explicit labelled triggers, `aria-expanded`, keyboard/focus return and 44px hit area), **L3 provenance** (`run_*`/`msg_*`, raw statuses, logs/JSON/citations folded by default in `ReceiptDrawer` details or copyable detail views). Errors, blocking states and empty states are never folded away; slips still dissolve into the durable `请示`/`足迹`/`出处` records.
- **Copy**: effect-first, second-person, one thought per sentence, verb+object actions, honest status, no invented concepts. L1/L2 never show backend/architecture terms (`Fast Path`, `Outbox`, `Prompt Cache`, `Durable Run`, `SQLite`, `FTS5`, `CAS`, `embedding`, `sidecar`, `BoardBridge`, `model_usage`, `event_log`, `llm_providers`) or raw identifiers/status enums; required technical inputs (`API Key`, `HTTPS`, `sha256`, `origin`) keep a plain explanation. `scripts/check-design-tokens.mjs` and `scripts/check-user-copy.mjs` enforce the stylesheet and copy boundaries in `pnpm verify`.

---

## 6. Rendered-DOM Authority & Retired Labels

When a design document conflicts with the shipped UI, the DOM guarded by `apps/web/src/__tests__/web.test.tsx` and `scripts/e2e-live.mjs` wins; update the document—never relax the test.

**Never render these retired labels**: `端侧语音`, `书案目录`, `开卷对照`, `旁聊`, `深专注`, `Ailora 要做的事`, `行迹记录`, `Ailora 的家`, `惦记`, `Ailora 的请求`, `本地加密保险箱（Vault）`, `身份`, `画板`.

**Current vocabulary**: `对话`（支线 popover）/ `关注` / `收藏` / `信箱` / `浏览` / `应用` / `翻找` / `设置`; Left Companion Panel tabs `足迹` / `请示` / `性格`（`自述` / `心性` / `关于你` / `记忆`）; Settings tabs `外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `插件` / `设备与备份` (quiet two-column editorial layout, effect-first copy, second confirmation for behavior switches, ADR-0029/ADR-0062/ADR-0110). Desktop bubble hover actions confirm clicks quietly (copy → sage check 1.3s, reply → seal press 0.65s).
