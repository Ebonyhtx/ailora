# 12 · Cross-Platform UX Matrix, Shortcuts & Localization

> **Document Status**: Authoritative v8.0 (2026-12-12)  
> **Core Rule**: **One Literary Companion Soul (素笺案头 · 开卷双翼), Four Bespoke Platform Forms.** Pure zero-avatar/zero-copy/zero-timestamp serif dialogue bubbles, dedicated main-screen Living Portrait, ephemeral auto-dismissing slips, and native-grade Mobile adaptation.

---

## 1. Invariant Cross-Platform Brand DNA

Every Ailora surface shares:
1. **Four Paper-and-Ink Themes (`DESIGN.md`)** (`packages/design-tokens/theme.tokens.json`): `cotton-paper` (`素笺暖纸`), `celadon-mist` (`青瓷雾纸`), `midnight-study` (`松烟墨夜`), `ink-slate` (`寒潭玄墨`) + `system`, paired with self-hosted `@fontsource-variable/*` typography and vermilion seal accents reserved strictly for Send CTA, seal chops, and primary approval slips.
2. **Character-as-Mark Portrait & Zero Bubble Avatars (`ADR-0015`)**: Zero avatars, zero copy chips, and zero per-message timestamps inside `#chatScroll`. Ailora merges brand icon and default companion portrait via one monochrome sumi-ink Character-as-Mark inside a gallery squircle (`static_image` at rest + opt-in **subtle loop video** during active companionship). On wide Web/Desktop, Ailora displays an `84px` framed **Living Desk Portrait (`#deskPortrait`)** in the quiet left desk margin with edit-pen whisper seed (`"把虚拟形象改成 "`); on Mobile, Side-Panel, and narrow viewports, a framed `36px` Living Portrait integrates cleanly into the top-left `Ailora` header.
3. **Ephemeral Interactive Slips**: Single-select, multi-select, theme, and approval slips appear inline while active and smoothly dissolve out of chat the moment the user decides or the TTL expires—archiving approvals and expired items strictly into **`Ailora 的请求`** inside Left Companion Folio so `#chatScroll` preserves pure conversational immersion.
4. **Humanistic Lexicon, Whisper Seeds & Sync**: Editorial `.chapter-block` seal chop, `对话/旁聊`, `惦记` (`替你盯着` + `手头的事`), `Ailora 的家` (corner `系统文件`), peer custom `画板` + `＋` (`"帮我加一个画板，用来 "`), `足迹` (`Ailora 要做的事` + live `.step-spin` modal steps), and 3 serene Markdown files (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`), synchronized via monotonic `event_log` + local Outbox (`packages/core`).

---

## 2. Four-Platform Ergonomics Matrix

| Dimension | 1. Web Browser (`网页版`) | 2. Desktop App (`桌面版 · Tauri 2`) | 3. Mobile Native (`手机 App · Expo`) | 4. Browser Side-Panel (`伴随侧栏`) |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Chrome** | Cotton-paper canvas; left-margin **Living Desk Portrait** + borderless Top Margin (`Ailora` · Studio Ribbon · Spread/Search/Settings) | Translucent titlebar + OS Menu Bar portrait/status (`等你点个头`) + left-margin Living Desk Portrait | **Zero bottom tab bar on Home!** Translucent mobile header (`36px` framed Living Portrait + `Ailora`/status left; `翻找` & `书案目录` right) | `390px` docked companion sharing crisp Mobile header, typography & drawer polish |
| **Dual Wings & Navigation** | Left **Companion Folio** (`足迹` live steps / `Ailora 的请求` ledger / 3-file `身份`) & Right **Reading Spread** (`惦记`/`文档`/`画板` + `引用到对话`); center `旁聊` popover | Identical asymmetric Left Folio & Right Spread + persistent window bounds | Compact horizontal Folio inside **iOS Frosted Bottom Sheet** (`68% / 92%` detents, labeled `足迹/请求/身份` tabs, full bottom scroll clearance); right-sliding grouped **`书案目录`** + `‹` back buttons on sub-pages | Same half/tall Bottom Sheet + Studio Sheet + **1-click webpage quote (`带进 Ailora 聊聊`)** |
| **Bubbles & Ephemeral Slips** | Cohesive serif bubbles (**no avatars, no copy buttons, no timestamps**) + ephemeral vermilion-edged slips dissolving upon resolution/expiry | Same pure serif bubbles & ephemeral auto-dismissing slips | Thumb-spaced serif bubbles (`89% / 82%` width) + full-width ephemeral slips with balanced `46px` thumb buttons | Compact serif bubbles + auto-dismissing slips + webpage quote |
| **Voice & Quick Entry** | Empty-pill **Local-First Voice** morph (`端侧语音 · 不上传云端`) + `+` photo/avatar upload | OS-wide **Spotlight Quick-Whisper (`⌥Space` / `Alt+Space`)** text/voice + image attach | Thumb-zone **Local-First Voice** push/tap + haptics + photo/avatar upload | Natural chat + empty-pill **Local-First Voice** + webpage selection quote |
| **High-Risk Approvals** | Plain-language paper slip + `确认下单 / 先不了` | Plain-language paper slip + `确认下单 / 先不了` | Full-width `48px` pill buttons + **OS FaceID / TouchID Glass Confirmation** (`expo-local-authentication`) | Inline confirmation slip |
| **Auth & Storage** | **`HttpOnly; Secure; SameSite=Strict` cookie** + Origin/CSRF check + IndexedDB Outbox | OS Keychain + local cache + signed auto-updater | `expo-secure-store` Bearer token + `expo-sqlite` Outbox + `expo-local-authentication` | Same-origin browser extension / authenticated session |
| **Scroll & Motion** | `@tanstack/react-virtual` + `rAF` `streamdown` | Same Vite bundle + persistent window bounds | `@legendapp/list` (`alignItemsAtEnd` + `maintainVisibleContentPosition`) | `100dvh` / `@container` responsive layout + `overscroll-behavior: contain` |

---

## 3. Global Keyboard Shortcuts (Web & Desktop)

| Shortcut | Action | Scope |
| :--- | :--- | :--- |
| `Cmd/Ctrl + K` | Open Global Search (`<dialog closedby="any">`) | Web & Desktop |
| `Cmd/Ctrl + .` | Toggle Side Paper Canvas | Web & Desktop |
| `Alt / Opt + Space` | Summon Spotlight Frosted Quick-Whisper anywhere on OS | Desktop (Tauri 2) |
| `Enter` / `Shift + Enter` | Send message / Insert newline | Web & Desktop |
| `Esc` | Dismiss active `<dialog>`, popover, or Paper Canvas | Web & Desktop |

---

## 4. Internationalization (i18n) & Timezone Readiness

- **Locale Keys (`zh-CN` Primary, `en-US` Ready)**: All copy sits in warm, jargon-free locale dictionaries (`user_state.locale`).
- **Timezone & DST Correctness**: Database stores UTC ISO-8601; Digest timings, Cron routines, and human dates evaluate against IANA `user_state.timezone` (e.g. `Asia/Shanghai`).
