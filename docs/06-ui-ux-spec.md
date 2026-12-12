# 06 · Ailora Product UI/UX Design Constitution (v8.0 「素笺案头 · 开卷双翼」)

> **Document Status**: Authoritative v8.0 (2026-12-12)  
> **Design Identity**: **Quiet Folio & Open-Book Desk** (*Ailora 原创「素笺案头 · 开卷双翼」人文伴侣空间 × 案头小像 × 瞬态交互条子 × 移动端原生雕琢*)  
> **Interactive Multi-Platform Preview**: [`docs/prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) · **Cross-Platform Matrix**: [`12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md)

---

## 1. Core Design Philosophy (Immersive Literary Dialogue × Native Ergonomics)

1. **Immersive Zero-Clutter Dialogue & Ephemeral Slips (沉浸素笺流：去头像、去时间戳、卡片用完即隐)**  
   - `#chatScroll` renders **ONLY** Ailora messages, User messages, and currently active interactive slips (single-select `choice`, multi-select `multi`, pending `approval`, live `theme`).
   - **Zero** per-message avatars, **zero** bubble copy chips, and **zero** per-message timestamps clutter the conversation stream.
   - **Auto-Dismissing Slips**: Once a single-select option is picked, a multi-select checklist is confirmed, a theme switch is decided, or an approval is decided/expired, the slip dissolves smoothly (`opacity` + `translateY`) out of `#chatScroll`; approval history and expired items move cleanly into **`Ailora 的请求`** ledger (`Companion Folio → 请求`) so the main stream returns cleanly to pure Ailora & User bubbles.
2. **Rich Humanistic Serif Craft (通篇衬线与案头印记)**  
   Atop each conversation sits a delicate vermilion hairline chapter stamp (`<span class="seal-chop">笺</span>`, serif date, and seasonal marginalia). Both Ailora (ivory cotton paper + delicate pine marginalia tick) and the User (warm sumi charcoal) converse in calm serif prose (`var(--serif)`), complemented by subtle Chinese book numerals (`〇一 / 〇二`) across `惦记`, `Ailora 的家`, and `画板`.
3. **Character-as-Mark & Static-First + Optional Loop Video (`ADR-0015`)**  
   - **Unified Brand & Persona Mark**: Ailora's primary mark (`24px` header / `72px` landing / `512px` App Icon) and default companion portrait share one crisp high-contrast sumi-ink portrait inside a warm ivory rounded squircle.
   - **Dual-Layer Media Delivery**: Quiet idle chrome stays feather-light static (`poster_image`, zero wasted decode). Enabling **Live Video Companion** (or expanding Companion Folio / active states) smoothly plays short muted **loop videos** (`<= 4s` per state: `idle` / `listening` / `thinking` / `working` / `wait` / `quiet` / `done`) inside the rounded gallery matte—pausing automatically on hidden tabs or `prefers-reduced-motion: reduce`.
   - **Wide Web & Desktop (`>= 980px`, Home idle)**: A framed living squircle portrait (`84px × 84px`, `#deskPortrait`) rests in the quiet left desk margin—clearly visible while writing without entering message bubbles—complete with living state captions (`安生在侧` / `等你点个头` / `正在查着`) and hover edit-pen cue pre-filling `"把虚拟形象改成 "`. It fades gracefully whenever a Wing or sub-page opens.
   - **Compact Web (`<= 979px`), Mobile & Side-Panel**: The portrait docks cleanly as a `36px × 36px` framed thumbnail inside the top-left `Ailora` anchor.
4. **Borderless Top Margin, Dual Open-Book Wings & Custom「画板」(`千人千面`)**  
   Top Floating Studio Ribbon holds `对话/旁聊`, `惦记`, `Ailora 的家`, peer custom `画板`, and `＋` (`"帮我加一个画板，用来 "`). Clicking left portrait/signature opens **Left Companion Folio** (`足迹` live spinning steps + `Ailora 的请求` ledger + 3-file `IDENTITY/SOUL/MEMORY.md`); clicking `开卷对照` opens **Right Open-Book Spread** side-by-side. HTML Boards isolate in `<iframe sandbox="allow-scripts">` via Zod `BoardBridge`.
5. **Four Paper-and-Ink Themes (`DESIGN.md`), Self-Hosted Variable Fonts & GPU Motion**  
   Four WCAG-AA themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate`) + `system` live as DTCG canonical tokens inside [`packages/design-tokens/theme.tokens.json`](../packages/design-tokens/theme.tokens.json) (`>= 44×44px` hit targets, `2.6%–3.2%` grain, self-hosted `@fontsource-variable/*` typography, View Transitions only when `prefers-reduced-motion` is not set). Animate strictly `transform` and `opacity` (`150ms / 300ms / 480ms`, `linear(...)` spring with fallback); local-first Voice (`Silero VAD + Moonshine/Whisper.cpp + Kokoro-82M`).

---

## 2. Four-Platform Native Polish

- **Web (`网页版`)**: Full-bleed cotton-paper canvas; left-margin Living Desk Portrait + Top Floating Studio Ribbon + asymmetric Left Companion Folio & Right Reading Spread.
- **Desktop (`桌面版 · Tauri 2`)**: Frameless titlebar + OS Menu Bar portrait/status + `⌥Space` Quick-Whisper.
- **Mobile (`手机 App · Expo`)**: Bespoke thumb-first ergonomics — zero bottom tab bar on Home; translucent top bar with framed `36px` Living Portrait, `Ailora` + whisper status, and `翻找` / `书案目录` icons; full-width ephemeral slips with `46px` thumb buttons; compact horizontal Folio header + labeled segmented tabs (`足迹` / `请求` / `身份`); bottom-sheet scroll compensation in half-detent; grouped right-slide `书案目录` drawer; `1-tap ‹` back navigation on sub-pages; FaceID on high-risk approvals.
- **Browser Side-Panel (`伴随侧栏`)**: `390px` docked companion mirroring Mobile ergonomics + 1-click webpage snippet quoting (`带进 Ailora 聊聊`).
