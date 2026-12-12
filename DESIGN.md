# Ailora Design System Constitution

Portable design rules for UI and multi-platform preview work in this repository. The single authoritative source of truth for numeric color, typography, dimension, and motion values is [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json); do not duplicate raw numeric hex palettes into feature docs. For full UX flows and viewport ergonomics, see [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) and [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md).

---

## 1. Product Character (「素笺案头 · 开卷双翼」)

Ailora is an intimate, serene literary companion space—NOT an engineering debugger or dashboard.

- **Cotton Paper Restraint**: Tactile borderless tonal layering across four curated paper-and-ink themes + `system`.
- **Conversational Purity**: Main stream (`#chatScroll`) renders **zero** per-message avatars, **zero** bubble copy buttons, and **zero** timestamps; interactive single-select, multi-select, theme, and approval slips dissolve upon decision or expiry (`Ailora 的请求` archives approvals).
- **Brand Mark (`Character-as-Mark`) & Main-Screen Living Portrait (`ADR-0015`)**: Brand identity merges the app icon (`素墨伴侣徽章`, a high-contrast monochrome sumi-ink character lockup with a delicate vermilion touch) and Ailora's default companion persona. Quiet idle chrome displays crisp static ink-line art (`#deskPortrait`, `84×84px` wide margin; `36px` compact/Mobile anchor), with opt-in muted loop video inside the rounded gallery frame when working or conversing.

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
- **No Raw Colors**: Components consume semantic tokens (`bg`, `chatBg`, `panel`, `panelSubtle`, `meBubble`, `ink`, `muted`, `faint`, `line`, `accent`, `accentSoft`, `coral`, `coralDeep`, `coralSoft`, `success`, `danger`)—never hardcoded one-off hex codes.

---

## 3. Self-Hosted Variable Typography (3 Font Families)

Runtime Web/Desktop/PWA bundles package fonts via `@fontsource-variable/*` (zero external CDN calls, offline-first, OFL-1.1) declared under `font` in [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json):

| Token | Font Stack | Role |
| :--- | :--- | :--- |
| `--font-serif` | `Newsreader Variable`, `Noto Serif SC Variable`, platform serif fallbacks | Primary literary dialogue prose, brand signature (`Ailora`), seal chapter headings (`〇一 / 〇二`) |
| `--font-sans` | `Inter Variable`, platform CJK sans fallbacks | Compact chrome, tabs, settings, tooltips, thumb buttons |
| `--font-mono` | `JetBrains Mono Variable`, platform monospace, explicit CJK sans fallback | File paths, hashes, IDs, code blocks inside `文档` / `系统文件` (explicit CJK fallback prevents Windows SimSun fallback) |

---

## 4. Motion, Hit Targets & Craft Rules

- **GPU-Only Composited Motion**: Animate **strictly** `transform` and `opacity` (`150ms` micro, `300ms` transitions, `480ms` dual-wing drawer slides using `linear(...)` spring after `cubic-bezier` fallback). Never animate `width`, `height`, `top`, `left`, or `margin`.
- **Reduced Motion**: Wrap all ambient animations (Living Portrait gentle breathing, waiting seal halo pulse) inside `@media (prefers-reduced-motion: no-preference)`.
- **Touch & Click Comfort**: Interactive hit targets MUST be at least `44×44px` (`dimension.touchTargetMin`) with clear `:focus-visible` outlines and `aria-label` attributes.
- **Whisper-Seeded Guidance**: Prefer subtle, unobtrusive icons that prefill the composer (`"把虚拟形象改成 "`, `"帮我加一个画板，用来 "`) over instructional paragraphs or inline onboarding banners.
