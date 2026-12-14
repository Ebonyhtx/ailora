# 06 · Ailora Product UI/UX Design Constitution (v9.0 「素笺案头 · 开卷双翼」)

> **Document Status**: Authoritative v9.0 (2026-12-14)  
> **Design Identity**: **Quiet Folio & Top-Center Companion** (*素笺案头 × 顶部同居小像 × 瞬态交互条子 × 原生移动端*)  
> **DOM Authority**: The rendered DOM guarded by [`apps/web/src/__tests__/web.test.tsx`](../apps/web/src/__tests__/web.test.tsx) and [`scripts/e2e-live.mjs`](../scripts/e2e-live.mjs) is the final source of truth. This document describes it; it never overrides it.  
> **Cross-Platform Matrix**: [`12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md) · **Craft Tokens**: [`../DESIGN.md`](../DESIGN.md) · **Historical Explorer**: [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) (labels superseded; style reference only)

---

## 1. Core Design Philosophy

1. **Immersive Zero-Clutter Dialogue & Ephemeral Slips (沉浸素笺流)**  
   - `#chatScroll` renders **ONLY** Ailora bubbles, user bubbles, the seal-chop chapter block, and currently active interactive slips.
   - **Zero** per-message avatars, **zero** persistent copy chips, **zero** per-message timestamps. Desktop fine-pointer bubbles reveal a faint ghost hover action pair (`复制` / `回复`, no pill/background/shadow) that sits outside the bubble—right of Ailora's bubble, left of the user's bubble—never overlapping text; reveal is scoped to the bubble itself after a 180ms settle delay (blank row hover does not trigger); it hides immediately on leave or while text selection is active and never intercepts native right-click; touch/pen keep the long-press menu. Clicking gives quiet confirmation: `复制` swaps to a sage `Check` for 1300ms (`data-feedback="confirmed"`), `回复` shows a seal-tinted pressed state for 650ms (`data-feedback="pressed"`), and both compress on `:active` (ADR-0029).
   - Once a single-select choice, a multi-select confirmation, a theme pick, or an approval is resolved or expires, the slip dissolves (`opacity` + `translateY`) and leaves only its durable record in the **`请示`** ledger inside the Left Companion Panel. Every ledger entry—approval, card, or pending personality proposal—opens a fixed-height, cleanly scrollable detail view (ADR-0027): one plain timeline sentence (`… 递出 · … 前都可以回应` / `… 有了着落` / `… 过了期限`), chosen answers shown first with options folded underneath, legacy answer objects rendered as readable text (`名字：小萝`, never raw JSON), plain approval route chips with folded exact action, readable add/remove diff lines, and linked task. Native scrollbars stay hidden behind a wordless soft edge cue.
   - **Live browser session card** (`kind = browser_session`): a quiet card in the message stream showing site, state (`正在浏览` / `等你接手` / `已暂停`), and `查看` / `接管` or `交回` / `停止` / `收起`. Dismissing it only hides the slip locally; the session keeps running until explicit `停止`. When the session ends the card collapses to `已结束` and its evidence stays in `足迹`. It is a live-session surface, not an approval/question card.
2. **Rich Humanistic Serif Craft**  
   A vermilion `笺` seal, a serif date line, and seasonal marginalia crown the conversation. Both voices speak in calm serif prose (`var(--font-serif)`) on cotton paper; Chinese book numerals (`〇一 / 〇二`) appear across `足迹` and `收藏`.
3. **Character-as-Mark & Static-First + Optional Loop Video (`ADR-0015`)**  
   - One monochrome sumi-ink portrait is at once app icon, brand mark, and default companion face.
   - Idle chrome stays static (`poster_image`, zero decode cost). Active companionship (or an opened panel) may play short muted loop video (`<= 4s` per state: `idle` / `listening` / `working` / `wait` / `quiet` / `done`), pausing on hidden tabs or `prefers-reduced-motion: reduce`.
   - The portrait lives at the **top center** (`#topCompanionTrigger`, `116px`; `82px` at `<= 640px`)—never in the left column.
4. **Top-Center Companion, Unfolding Ribbon & Overlay Panel**  
   - **Click 1** unfolds the pure-icon bookmark ribbon `nav.bookmark-ribbon`.
   - **Click 2** opens the floating **Left Companion Panel** as an overlay that never squeezes or pushes the dialogue pane.
   - The panel and workspaces are mutually exclusive; only one reading surface is visible at a time.
5. **Deliverable Cards, Not Bare Text**  
   - When a run produces documents, boards, tables, or media artifacts, the prose reply and deliverable cards live in **separate assistant bubbles**: the closing note in its own serif bubble, then a delivery bubble carrying a single **`delivery_group`** block (or the sole bubble when there is no prose). **1** item renders as one full card; **2–3** items as independent cards in a two-column desktop grid (single-column on mobile); **4+** items show the first three cards plus a `还有 N 份 · 查看全部` button opening a scrollable overlay with every deliverable. Multiple contributing workers are grouped under their `worker_label`. Legacy `attachments` mirror the same items for older clients and are never rendered twice. Reopened attempts show only the newest copy per title/worker; failed runs show a natural failure note without deliverable cards (ADR-0027).
   - Each card is the clickable **`.deliverable-doc-card`** (title, excerpt, format badge, size, `查看` / `预览` action) in addition to the prose summary.
   - The composer keeps long passages and Collection citations as compact tokens **inside** the input frame, never as a floating strip above it. Plain URLs stay plain text and become clickable only in the message stream.
6. **Four Paper-and-Ink Themes, Self-Hosted Fonts & GPU Motion**  
   Four WCAG-AA themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate`) + `system` live as DTCG tokens in [`packages/design-tokens/theme.tokens.json`](../packages/design-tokens/theme.tokens.json). `>= 44×44px` hit targets, `2.6%–3.2%` paper grain, self-hosted `@fontsource-variable/*` typography, `transform`/`opacity`-only motion (`150ms / 300ms / 480ms`), and View Transitions only when reduced motion is not requested.

---

## 2. Information Architecture (Shipped)

### 2.1 Top-Center Living Companion
- Centered floating portrait trigger `#topCompanionTrigger` (`116px`; `82px` at `<= 640px`), with a soft paper halo and the companion name beneath it.
- **Click 1 — Bookmark Ribbon (`nav.bookmark-ribbon`)**: pure icons for `对话`, `关注`, `收藏`, pinned custom apps, and `＋`; the `对话` icon opens an `.anchored-popover` branch switcher (`主线`, existing branches, `开启新支线`, `已归档支线`); a fold chevron collapses the ribbon.
- **Click 2 — Left Companion Panel (`.companion-panel`)**: non-pushing overlay (`86dvh` bottom sheet at `<= 767px`) holding:
  - a `192px` portrait (`152px` on mobile) with `.companion-edit-pen` whispering `"请把虚拟形象改成 "`;
  - **`足迹`**: `约定` (active scheduled tasks with cadence/next-run; a fired one-shot leaves immediately) on top + dated run tracks below. Runs with a plan show progress (`已做好 done/total 步 · current step`). The detail dialog renders the **living plan checklist** (`run_plan_steps`, up to 100 steps that may be revised, added to, reordered, or reopened as work changes) as a connected todo rail with status labels `待开始 / 正在做 / 已做好 / 等你点头 / 没做成 / 略过`, a gently breathing current-step node, expandable evidence records, and per-worker groups (`worker_label`); internal bookkeeping screens (`RESULT.md`, worker start/finish/complete) are hidden from the user view, approval-gated tool attempts read as amber “等你点头”, and old runs without a plan fall back to **`执行记录`** (ADR-0027/0028).
  - **`请示`**: the durable request ledger (approvals, answered/expired cards, pending personality proposals); every row is clickable and opens the detail dialog. Pending proposals can be approved or kept as-is from the detail view through the authenticated decision endpoint; deciding from the ledger syncs the inline stream slip;
  - **`性格`**: four literary cards `自述` / `心性` / `关于你` / `记忆` backed by `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`; user edits show “已留存” with an undo action, and Ailora’s changes to these docs arrive as diffed proposals—shown both as a **`proposal` slip** in the message stream (`关于「…」的一处修改`, expandable `看看改动` diff preview, `写进去吧` / `先不改`) and as a durable `请示` entry. The slip dissolves on decision or expiry. When 「让 Ailora 慢慢熟悉你」 is on (the default), `USER.md`/`SOUL.md`/`IDENTITY.md` edits are accepted silently with no slip; switching it off restores confirmation slips.
  - **`浏览`** (narrow viewport `<= 640px` only): a fourth tab beside `足迹` / `请示` / `性格` listing active/history browser sessions; selecting one opens the clean session dialog (status, screenshot, 接管 / 交回 / 停止). Desktop keeps the three tabs and adds no persistent browser entry; the browser extension Side Panel is the desktop companion for extension-tab sessions.
- **Top-Right Corner**: exactly **two** icons—`翻找` (search) and `设置` (settings).

### 2.2 Workspaces
- **`关注`** (`WatchWorkspace`): borderless list of `追踪` items and long-term goals; creating one starts from a preset that opens a new branch conversation—there is no inline top-level title field. Each item's detail shows its own `约定`, enable switch, permission mode, and run history.
- **`收藏`** (`CollectionWorkspace`): media and document library, filters, desktop `并排对照` / `展开全屏`, `设备文件` tree, and a **30-day `回收站`** (restore / permanent delete / empty). Deleting a file or app is always soft-delete into the trash.
- **`应用`** (`应用` / custom HTML): saved custom apps and HTML boards. They run strictly in a null-origin `<iframe sandbox="allow-scripts">`; the `BoardBridge` contract is Zod-validated and origin-checked.
- **Settings** (`dialog.ailora-dialog-settings`): a quiet two-column editorial dialog (238px sidebar with title seal `笺`, search, icon tabs and captions; paper cards in a soft-scroll main pane), fixed geometry across tabs with responsive type scaled by the global `--ailora-ui-scale`. Six pages: `外观` (称呼、纸墨主题、界面语言、五档界面与阅读字号 `小号/紧凑/舒展/宽大/特大` + live sample、动态桌面肖像) / `模型` (providers & 3-tier auto-saving studio: `日常与主谈` / `深度与创作` / `轻快与后台`, thinking intensity per tier, masked write-only secrets `已加密保存（不可查看明文）`, per-model official reference/custom price line; the edit dialog shows an official reference price card with optional custom input/output per-1M USD overrides and a compact filtered model-ID combobox capped at eight suggestions) / `分寸` (记忆与熟悉、记忆暂缓、静谧时段 with Base UI hour/minute popover picker、每日主动提醒 `0..999` committing on step/blur/Enter、轻整理) / `权限与凭据` (`自动读网页`, read-only `隔离运行` status `已接入`/`未接入`, always-visible `自动执行授权` card with calm empty state or active-grant rows, `安全存储` personal credentials, `外部工具` MCP) / `用量` (tokens & estimated cost) / `设备与备份` (pairing, backup/restore, Day-0 reset). Copy is short, effect-first and literary, never backend jargon. Settings changes persist through serialized optimistic requests; saving failures roll the optimistic UI back with an error notice and never drop rapid consecutive edits (ADR-0032). Behavior-changing switches—`自动读网页` (`web_fetch`), 「让 Ailora 慢慢熟悉你」(`auto_approve_personality_edits`, default on), and 「暂缓记下新的日常细节」(`memory_paused`)—never toggle on click: each opens the compact `<dialog class="ailora-dialog ailora-dialog-switch-confirm">` explaining in plain language what changes when turned on or off, and only the second confirmation (`确认开启` / `确认关闭`) persists immediately. The familiarity switch governs `关于你` / `心性` / `自述` and does not affect `MEMORY.md` or ordinary memory capture. Only runtime-backed controls are shown (ADR-0029): there is no `workspace_write` or `sandbox_exec` switch; shell availability is reported read-only.

### 2.3 Composer
- `#ailoraComposer` is a serif textarea inside `.composer-pill`, with attach / expand / voice / send controls.
- A **reply quote** opened from a message's hover action bar (desktop) or long-press menu (touch/pen) appears as one compact quote block at the top of the pill (label + excerpt + dismiss), never as a floating strip above the input.
- Long pastes (`>= 600` chars or `>= 10` lines) and long Collection citations become compact one-line tokens **inside the pill**; only the opening words are shown, clicking opens an in-place editor, and removing the token removes the whole passage.
- Attachments and images are thumbnails inside the pill; clicking an image opens a large preview. Plain links are never converted into chips—they auto-link in the message stream.
- **Desktop pointer (`@media (hover: hover) and (pointer: fine)`)**: hovering or keyboard-focusing the bubble itself reveals two borderless muted ghost icons (`.bubble-actions`, `复制` / `回复`, no pill/background/shadow) outside the bubble—**right of Ailora's bubble, left of the user's bubble**—vertically centered without covering text after a 180ms settle delay; the bubble leaves quiet side room, and each 26px icon keeps an invisible 44px hit area. Blank row space never triggers the icons; leaving hides them immediately. They hide whenever a text selection is active so cross-bubble selection stays clean, and right-click is never hijacked—the native browser menu remains available for copy. Clicks confirm visibly: `复制` becomes a sage `Check` for 1300ms, `回复` flashes a seal-tinted pressed state for 650ms as the quote enters the composer. **Touch/pen**: long-press opens `.message-menu` anchored to the bubble (mouse long-press never opens it); it highlights the target bubble, closes on scroll, and stays inside the viewport. There is no persistent per-bubble copy button.
- **Zero per-bubble timestamps**: timestamps stay out of the dialogue surface, and message history carries no timestamp prefixes either. The model looks up time only through read-only `recall_messages` when the user asks; a date-only `turn_context` lives in the cache-safe volatile suffix and is never echoed in replies (leaked bracketed timestamps are stripped deterministically). “Back to latest” follows the measured `--ailora-composer-height`, never a hard-coded offset.
- **Unified slip card shell**: every interactive stream card (`question` / `form` / `choice` / `multi` / `theme` / `approval` / `proposal` / `browser_session` / reminder) renders in one fixed-frame `.ephemeral-slip.slip-card`: consistent eyebrow + serif title header, a scrollable body using the shared `SoftScrollArea` (invisible scrollbar + wordless gentle edge chevron only when more content exists above/below, hidden under reduced motion), and a pinned action footer with shared `.slip-btn` / `.slip-option-btn` styles. Card size and layout never jump with content; long forms scroll inside the fixed body.
- Mobile keeps `>= 44px` targets, safe-area padding, and zero tab bar.

---

## 3. Motion, Voice & Accessibility

- Animate strictly `transform` and `opacity`; ambient loops and View Transitions require `@media (prefers-reduced-motion: no-preference)`.
- Voice is local-first and explicit opt-in; no silent cloud audio fallback, and no `端侧语音` badge copy on screen.
- All icons carry `aria-label`; focus rings use `2px solid var(--ailora-accent-seal)`; dialogs are real `<dialog>` elements with `closedby="any"`.

---

## 4. Retired Labels (Never Render)

`端侧语音`, `书案目录`, `开卷对照`, `旁聊`, `深专注`, `Ailora 要做的事`, `行迹记录`, `Ailora 的家`, `惦记`, `Ailora 的请求`, `本地加密保险箱（Vault）`, `身份`, `画板`.

If a future feature needs one of these concepts, give it a new literary name and add it to this section and to the `web.test.tsx` banned-label assertion in the same PR.
