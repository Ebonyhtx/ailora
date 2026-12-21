# Ailora Design System Constitution

Portable design rules for UI and multi-platform preview work in this repository. The single authoritative source of truth for numeric color, typography, dimension, and motion values is [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json); do not duplicate raw numeric hex palettes into feature docs. For full UX flows and viewport ergonomics, see [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) and [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md).

---

## 1. Product Character (「素笺案头 · 开卷双翼」)

Ailora is an intimate, serene literary companion space—NOT an engineering debugger or dashboard.

- **Cotton Paper Restraint**: Tactile borderless tonal layering across four curated paper-and-ink themes + `system`.
- **Conversational Purity**: Main stream (`#chatScroll`) renders **zero** per-message avatars, **zero** bubble copy buttons, and **zero** timestamps; interactive single-select, multi-select, theme, and approval slips dissolve upon decision or expiry (the **`请示`** ledger archives approvals).
- **Brand Mark (`Character-as-Mark`) & Top-Center Living Companion (`ADR-0015`)**: Brand identity merges the app icon (`素墨伴侣徽章`, a high-contrast monochrome sumi-ink character lockup with a delicate vermilion touch) and Ailora's default companion persona. Quiet idle chrome displays crisp static ink-line art in the **Top-Center Living Companion** (`#topCompanionTrigger`: `104px` on desktop, `74px` at `<= 640px`; click 1 unfolds the bookmark ribbon, click 2 opens the overlay Left Companion Panel). There is no left-margin `#deskPortrait`.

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
- **Single-Source Theme CSS**: `scripts/generate-theme-css.mjs` emits both `apps/web/src/styles/theme-tokens.generated.css` (`:root` default, `:root[data-theme='…']` overrides, and a `prefers-color-scheme: dark` fallback) and the synchronous `apps/web/public/theme-init.js` bootstrap (including a generated theme→surface map) from `theme.tokens.json`, so first paint sets the resolved theme, background, `color-scheme`, and `theme-color` without a light flash or hand-maintained duplicate hex values.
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
- **Single Icon Family & Signature Motion**: Icons come only from `@phosphor-icons/react` at optical sizes `16 / 18 / 20 / 24` (visible rendered icons never drop below 16px); decorative SVGs are `aria-hidden="true"` and icon-only buttons carry accessible labels. High-intent touchpoints (send, copy→check, bookmark, search, settings gear, create/close, trash, mic, refresh, lock/eye, sparkle) layer a selective one-shot `.ailora-sig` CSS motion recipe (spring overshoot, stamp, part twinkle) triggered only by hover/focus-visible/active or confirmed state — never auto-played.
- **Reduced Motion**: Wrap all ambient animations (Living Portrait gentle breathing, waiting seal halo pulse) inside `@media (prefers-reduced-motion: no-preference)`; under `prefers-reduced-motion: reduce`, spinners stop (`motion-reduce:animate-none`), smooth scrolling becomes instant, and signature icon transforms/animations are disabled (verified by `audit-ui`).
- **Media & Touch Comfort**: Interactive hit targets MUST be at least `44×44px` (`dimension.touchTargetMin`) with clear `:focus-visible` outlines and `aria-label` attributes. Below-the-fold images lazy-load with async decoding and intrinsic dimensions where known; videos use `preload="metadata"` except the visibility/reduced-motion-gated living portrait buffers.
- **Squircle Material & Flowing Ribbon (ADR-0073)**: floating chrome, Collection/app cards, delivery cards, settings cards, segmented controls, and dialogs share continuous rounded geometry via progressive `@supports (corner-shape: squircle)` with border-radius fallbacks, a top inner highlight, theme-tinted shadow tokens, transform-only hover lift/press compression, and a restrained one-shot sheen sweep (no grid backgrounds, neon/blue-purple gradients, or nested gray boxes). A pure inline SVG `SoundRibbon` morphs across `idle/listening/thinking/working/checking/wait/done` in the composer dock and active Top Companion caption; top ribbon navigation and Settings tabs use spring `layoutId` indicators; long Collection/Watch surfaces add a 2px `scaleX` reading-progress hairline; message rows rise softly; Watch detail lists stay borderless hairlines with `tabular-nums`. Motion 15 runs through `AiloraMotionProvider` (`LazyMotion` + lazy `domLayout` chunk, `m`, `AnimatePresence`).
- **App Icons, Part-Level Icon Motion & Micro-Interactions (ADR-0073 §2.7–2.8)**: `AppIconSpec` (48 glyphs × 8 restrained pigments × 3 finishes + optional validated local `asset_id`) persists in `boards.config_json.app_icon` with deterministic fallback derivation; `AppSquircleIcon` renders Panel A matte porcelain (`chalk`) and anodized charcoal (`obsidian`) `viewBox="0 0 64 64"` architectural vector SVGs with hairline rules and single pigment touches across ribbon (30px), Collection grid/list (56/36px), detail header (34px) and delivery/app preview cards (48px), with `AppIconPicker` optimistic save/rollback (`collisionPadding={20}`). Most selection chrome (`--ailora-selection-bg`), active Settings tabs/segments, focus rings, and primary CTAs unify under `accent` (pine/celadon/sage/teal), while active Collection filter chips use `surface-user-bubble` and the `笺` seal, pin dot, and a few legacy destructive/selection/focus indicators retain `accentSeal`. High-frequency functional icons use Phosphor `duotone`/`fill` and 14 calmed part-animated 256-grid motion icons with press compression and zero motion under `off`/reduced motion.
- **Motion Intensity & Reduced Motion**: `设置 → 外观 → 动效强度` (`饱满/柔和/关闭`, EN `Full/Soft/Off`) persists `ui_prefs.motion_intensity` (`full|soft|off`, default `full`) in `ui_prefs_v1` and settings backups, with optimistic save + failure rollback. `soft` shortens duration/amplitude; `off` and system `prefers-reduced-motion: reduce` disable animations/transitions globally and pause portrait videos to posters.
- **Primitives & Performance**: local `Empty`, `Field`, `Spinner`, `DeskSkeleton`, `AppSquircleIcon` and `AppIconPicker` primitives use Phosphor icons and Ailora tokens (no second component library or icon family). Heavy workspaces, dialogs, onboarding, settings tabs, and `qrcode` are interaction-level lazy chunks with quiet `SurfaceFallback` status (inline SVG arc spinner <=20px, no Shadow DOM); Motion layout/animation features stay in lazy chunks. For Batch 2.2/3 (Panel A hardware squircle icons, part-level icon motion, curated micro-interactions, warm-paper skeletons, 4-theme atelier polish) the initial JS budget is temporarily raised to `480KB` (491,520 bytes) gzip (measured `348 KB` gzip in Batch 3; ADR-0073 §2.7–2.8), to converge via lazy-loading after the visual pass; all other `audit:ui --strict` gates remain unchanged (raised from 250KB on 2026-12-17, 300KB → 332KB by ADR-0073, 332KB → 480KB for Batch 2.2).
- **Whisper-Seeded Guidance**: Prefer subtle, unobtrusive icons that prefill the composer (`"请把虚拟形象改成 "`, `"我要创建一个应用关于 "`) over instructional paragraphs or inline onboarding banners.

---

## 5. Rendered-DOM Authority & Retired Labels

When a design document conflicts with the shipped UI, the DOM guarded by `apps/web/src/__tests__/web.test.tsx` and `scripts/e2e-live.mjs` wins; update the document—never relax the test.

**Never render these retired labels**: `端侧语音`, `书案目录`, `开卷对照`, `旁聊`, `深专注`, `Ailora 要做的事`, `行迹记录`, `Ailora 的家`, `惦记`, `Ailora 的请求`, `本地加密保险箱（Vault）`, `身份`, `画板`.

**Current vocabulary**: `对话`（支线 popover）/ `关注` / `收藏` / `应用` / `翻找` / `设置`; Left Companion Panel tabs `足迹` / `请示` / `性格`（`自述` / `心性` / `记忆`）; Settings tabs `外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `插件` / `设备与备份` (quiet two-column editorial layout, effect-first copy, second confirmation for behavior switches, ADR-0029/ADR-0062). Desktop bubble hover actions confirm clicks quietly (copy → sage check 1.3s, reply → seal press 0.65s).
