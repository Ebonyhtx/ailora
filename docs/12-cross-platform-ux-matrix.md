# 12 · Cross-Platform UX Matrix, Shortcuts & Localization

> **Document Status**: Authoritative v9.1 (2026-12-29)  
> **Shipped Today**: `apps/web` (responsive Web/PWA incl. `390×844` mobile viewport, top-capsule `信箱` and Cloud Browser `浏览` workspaces with live binary `ALBF` screencast & takeover) plus the unpacked Chrome/Edge MV3 Side-Panel CDP companion extension v2.0.0 (`extensions/ailora-browser/`) are live. `apps/desktop` (Tauri 2) and `apps/mobile` (Expo) are **v1.1 planned**; their matrix cells define required behavior, not current code.  
> **Core Rule**: **One literary companion soul (素笺案头 · 开卷双翼), four bespoke platform forms**—pure zero-avatar / zero-copy / zero-timestamp serif dialogue, a top-center companion, ephemeral auto-dismissing slips, and native-grade mobile ergonomics.

---

## 1. Invariant Cross-Platform Brand DNA

Every Ailora surface shares:

1. **Four Paper-and-Ink Themes** (`packages/design-tokens/theme.tokens.json`): `cotton-paper` (`素笺暖纸`), `celadon-mist` (`青瓷雾纸`), `midnight-study` (`松烟墨夜`), `ink-slate` (`寒潭玄墨`) + `system`, with self-hosted `@fontsource-variable/*` typography and vermilion accents reserved for the Send CTA, seal chops, and primary approvals.
2. **Character-as-Mark & Zero Bubble Avatars (`ADR-0015`, `ADR-0027`, `ADR-0028`, `ADR-0029`)**: zero avatars, zero persistent copy chips, zero timestamps inside `#chatScroll`. Desktop fine-pointer bubbles reveal two borderless muted ghost hover icons (`复制` / `回复`, no pill/background/shadow) outside the bubble—right of Ailora's bubble, left of the user's bubble—never overlapping text; reveal is scoped to the bubble itself after a 180ms settle delay (blank row hover does not trigger), hides immediately on leave or during text selection, and never hijacks native right-click; touch/pen keep the long-press menu. Clicking confirms quietly: `复制` becomes a sage check for 1.3s and `回复` flashes a seal-tinted pressed state for 0.65s. The companion portrait is the **Top-Center Living Companion** (`#topCompanionTrigger`: `116px` desktop, `82px` at `<= 640px`; static at rest, opt-in muted loop video while active). There is no left-margin `#deskPortrait`.
3. **Ephemeral Interactive Slips**: choices, multi-selects, theme picks, and approvals dissolve on decision or TTL expiry, leaving only a durable record in the **`请示`** ledger; every entry opens a clean detail view.
4. **Humanistic Lexicon & Whisper Seeds**: `.chapter-block` seal chop; `对话` (branch popover), `关注`, `收藏`, `信箱`, `浏览`, `应用`, `翻找`, `设置`; Left Companion Panel tabs `足迹` / `请示` / `性格` (`自述` / `心性` / `关于你` / `记忆`); Settings tabs `外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `插件` / `设备与备份`; seeds `"请把虚拟形象改成 "` and `"我要创建一个应用关于 "`; synchronized via monotonic `event_log` + local Outbox.
5. **Cloud Browser vs. Local Chrome Separation (ADR-0104–0110)**: managed cloud (`server-headless`) browser tasks post a `browser_session` card in Dialogue and stream live inside the top-capsule `浏览` workspace across both desktop and mobile (the legacy narrow-screen `CompanionPanel` `浏览` tab is retired). Local Chrome `extension-tab` sessions never post Dialogue cards and never echo into the cloud canvas — users collaborate directly in their Chrome window and v2.0.0 Side Panel.
6. **Deliverable-First Replies**: every finished run surfaces its prose note in one bubble and one `delivery_group` block in a **separate delivery bubble** bounded to `min(100%, 560px)` and adapted by count (1 card max 390px / 2 equal columns / 3 compact columns / 4+ first three + auto-fit `还有 N 份 · 查看全部` overlay; single-column on mobile; newest copy per title/worker) with clickable `.deliverable-doc-card` items, table/slides previews, live sandboxed app previews labelled `应用`, and media (ADR-0027/ADR-0033). Failed interactive-app runs attach no delivery/preview bubbles.

7. **Adaptive layout & disclosure (ADR-0081)**: web uses canonical window classes Compact ≤639px / Medium 640–767px / Expanded 768–1023px / Large 1024–1439px / Wide ≥1440px with named layout tokens (chat column 720 / measure 660 / bubble 590 / delivery 560 / companion 132–96 / panel 312 / Settings 1060×840 / rail 238 / split minimums 340–360). Spacing uses the 4px `--ailora-space-*` scale; visible text never drops below 12px; component elevation uses theme-tinted `--ailora-shadow-*`; progressive disclosure follows L1 now / L2 on demand / L3 provenance and user-facing copy stays effect-first without engineering terms.
---

## 2. Platform Ergonomics Matrix

| Dimension | 1. Web Browser / PWA (`网页版`, shipped) | 2. Desktop App (`桌面版 · Tauri 2`, v1.1) | 3. Mobile Native (`手机 App · Expo`, v1.1) | 4. Browser Side-Panel (`伴随侧栏`, unpacked MV3 extension v2.0.0 shipped; store packaging v1.1) |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Chrome** | Cotton-paper canvas; **top-center** Living Companion + 5-pill pure-icon bookmark ribbon (`对话`/`关注`/`收藏`/`信箱`/`浏览` + apps + `＋`); top-right exactly `翻找` + `设置` | Frameless titlebar + OS tray portrait/status + the same web ribbon/panel | Zero bottom tab bar on Home; translucent header with `82px` framed portrait + `Ailora`/status; `翻找` + `设置` | Cotton Paper Chrome Side Panel (`Alt+Shift+A`) with live Ailora chat, 1-click `extension.zip` auto-pairing (`server-defaults.json`), and `协同浏览` / `仅对话` toggle |
| **Companion Panel** | Overlay `.companion-panel` (never pushes dialogue); always 3 tabs `足迹` / `请示` / `性格` on desktop and mobile | Identical overlay + persistent window bounds | Half/tall frosted bottom sheet (`86dvh`), horizontal header + labeled tabs, full bottom scroll clearance | Inline Side Panel chat + `#approvals` deep-link to Web Desk |
| **Workspaces** | `关注` / `收藏` (30-day `回收站`, multi-select bulk actions, `改动记录`, `设备文件`, `并排对照`) / `信箱` (Inbox+Sent, per-email branches, batch delete) / `浏览` (Cloud Browser live `ALBF` screencast & takeover + `本机 Chrome` pairing) / `应用` | Same + native file drop | Full-screen sub-pages with `‹` back navigation | Direct local Chrome tab control via `chrome.debugger` (CDP 1.3, 30s idle detach) + `Ailora` `tabGroups` |
| **Bubbles & Slips** | Serif bubbles (**no avatars/copy chrome/timestamps**); desktop hover copy/reply bar outside the bubble on the matching side with copy-check/reply-press feedback + native right-click; fixed-frame `.slip-card` slips (incl. chat-first `email_setup`/`external_agent_setup` cards); at `<= 639px` delivery groups span the available width with actions moved below the bubble for keyboard/fine-pointer access | Same as web | Thumb-spaced serif bubbles + long-press copy/reply menu; full-width fixed slip cards with `46px` buttons | Compact Cotton Paper chat bubbles + 1-click Stop |
| **Voice & Quick Entry** | Shipped local-first `sherpa-onnx` voice dictation (`/ws/voice`) + attach + `/run`/`/stop`/`/pause`/`/resume`/`/redo`/`/steer` | OS-wide Quick-Whisper (`⌥Space` / `Alt+Space`) | Local-first push/tap voice + haptics | Direct live chat + active tab context |
| **High-Risk Approvals** | Plain-language paper slip + explicit confirm | Same | Full-width `48px` buttons + authenticated session (server-verified WebAuthn passkey step-up planned; `expo-local-authentication` for local unlock only per ADR-0069) | Red lines (payments, deletes, sends, credentials) link to Web Desk `#approvals` |
| **Auth & Storage** | `HttpOnly; Secure; SameSite=Strict` cookie + Origin/CSRF check + IndexedDB Outbox | OS Keychain + signed auto-updater | `expo-secure-store` + `expo-sqlite` Outbox | Same authenticated session |
| **Motion** | `@tanstack/react-virtual` + `rAF` streaming, GPU-only transforms | Same bundle | `@legendapp/list` (`alignItemsAtEnd` + maintain visible position) | `100dvh` / `@container` |

---

## 3. Global Keyboard Shortcuts (Web & Desktop)

| Shortcut | Action | Scope |
| :--- | :--- | :--- |
| `Cmd/Ctrl + K` | Open `翻找` global search | Web & Desktop |
| `Cmd/Ctrl + ,` | Open `设置` Settings | Web & Desktop |
| `Cmd/Ctrl + Shift + P` | Open Collection `设备文件` quick file view | Web & Desktop |
| `Alt + Shift + A` | Toggle Ailora Chrome Side Panel | Chrome / Edge Extension v2.0.0 |
| `Alt / Opt + Space` | Summon Quick-Whisper | Desktop (v1.1) |
| `Enter` / `Shift + Enter` | Send message / insert newline (slash controls: `/run`, `/stop`, `/pause`, `/resume`, `/redo`, `/steer`) | Web & Desktop |
| `Esc` | Dismiss active `<dialog>`, popover, panel, or stop the active reply stream when no dialog is open | Web & Desktop |

Shortcuts are ignored while focus is inside editable controls (`input`, `textarea`, `select`, `contenteditable`), except native dialog cancellation.

---

## 4. Internationalization & Timezone

- **Locale Keys (`zh-CN` primary, `en-US` ready)**: `apps/web/src/lib/i18n.ts` aggregates shared copy modules under `apps/web/src/lib/copy/` (`common`, `errors`, `chat`, `collection`, `watch`, `footprint`); the larger `settings`/`models` domains are composed lazily by `copy/settings-bundle.ts` (`getSettingsCopy`) with the SettingsDialog chunk, and settings search data lives in `copy/settings-search.ts`. ZH is the key source and EN is typed against the same interface so missing/extra keys fail typecheck; never hardcode UI strings or inline locale branches in components. `node scripts/check-i18n.mjs` (wired into `pnpm verify`) enforces zero inline `isEn`/`locale === 'en-US'` branches and zero hardcoded CJK/English UI prose across string/template literals, JSX text/expression containers, user-facing attributes, and UI-labelled object properties in production UI modules (typed copy dictionaries, `i18n.ts`, and tests excluded; narrow technical exclusions plus a count-verified shrink-only `scripts/i18n-allowlist.json`), and the initial JS gzip budget is `491,520 B` (`480 KiB`, ADR-0073 §2.7).
- **Timezone & DST**: the database stores UTC ISO-8601; commitments, cron routines, and human dates evaluate against IANA `user_state.timezone`.
- **Retired labels**: see `docs/06` §4. Never reintroduce `端侧语音`, `书案目录`, `开卷对照`, `旁聊`, `深专注`, `Ailora 要做的事`, `行迹记录`, `Ailora 的家`, `惦记`, `Ailora 的请求`, `身份`, `画板`.
