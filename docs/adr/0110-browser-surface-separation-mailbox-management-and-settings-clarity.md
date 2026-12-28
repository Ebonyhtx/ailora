# ADR-0110: Clean Cloud/Local Browser Separation, Mailbox Batch Management & Progressive-Disclosure Settings

- **Status**: Accepted (2026-12-29)
- **Scope**: Approval Store / Interaction Routes / Web API / Browser Workspace / Mailbox Workspace / Settings UI / Copy / Testing
- **Amends**: ADR-0095, ADR-0098, ADR-0100, ADR-0101, ADR-0104, ADR-0108, ADR-0109

## 1. Context

Real-world validation of ADR-0109 confirmed that Chrome CDP companion control works smoothly on live modern web apps, while highlighting four remaining UI/UX overlaps and progressive-disclosure violations across Browser, Mailbox, and Settings:

1. **Cloud Browser vs. Local Chrome surface overlap**: `BrowserWorkspace.tsx` included `provider === 'extension-tab'` sessions in the cloud **浏览会话** tab bar, and `BrowserLiveStage.tsx` fell back to rendering `last_screenshot_url` (`displaySrc`) for `extension-tab` sessions with a cloud `接管` button. When the user was already watching and operating their local Chrome tab live, the cloud Browser workspace duplicated the exact same page and encouraged cloud takeover for a local tab. Additionally, the top-capsule Browser pill badge counted local `extension-tab` sessions alongside cloud sessions.
2. **Cluttered Cloud Browser start page**: The idle **云端浏览器待命中** start page mixed **已授权的本机标签** (duplicating the dedicated **本机 Chrome** tab) and **最近浏览** history rows (including closed local tabs) below the URL bar, creating visual clutter and redundant chrome.
3. **Missing Mailbox management & duplicated Settings inbox**: `MailboxWorkspace.tsx` displayed received and sent emails cleanly but provided no single-email or batch deletion workflow, while Settings → **权限与凭据 → 发件邮箱** still embedded a duplicated **最近收到的邮件** collapsible mini-inbox that conflicted with the top-capsule **信箱** workspace.
4. **Settings progressive-disclosure violations**:
   - Settings → **权限与凭据 → Ailora 自己会做的事** rendered **最近自己做过的事** (`recent_activity`) directly inside Settings, duplicating activity/request review surfaces instead of focusing Settings strictly on standing long-term authorizations.
   - Settings → **模型 → 本地语音输入** exposed 8 separate controls and a 3-row model bundle breakdown on L1 (including internal proofreading, auto-context hotwords, built-in tech glossary switches, and idle-unload timing), violating L1/L2/L3 progressive disclosure instead of relying on sensible built-in defaults.

## 2. Decision

### 2.1 Strict Separation of Cloud Browser (`server-headless`) and Local Chrome (`extension-tab`)

- **Cloud Browser (`浏览会话`)**: `BrowserWorkspace.tsx` filters active session tabs strictly to managed cloud sessions (`s.state !== 'closed' && s.provider !== 'extension-tab'`). Top-capsule `browserActiveCount` and `browserNeedsTakeover` in `App.tsx` reflect managed cloud sessions only.
- **Zero local-screenshot echo**: `BrowserLiveStage.tsx` never renders `fallbackImgUrl` (`displaySrc`) or a cloud `接管` button for `provider === 'extension-tab'` sessions (`displaySrc = isManaged ? (frameSrc ?? fallbackImgUrl) : null`).
- **Local Chrome (`本机 Chrome`)**: Connected local tabs live exclusively under the **本机 Chrome** tab with a direct chat handoff action (`onUseExtensionTabInChat`), never opening duplicate cloud canvases.
- **Calm Cloud Start Page**: Remove both **已授权的本机标签** and **最近浏览** from the idle Cloud Browser start view, keeping a centered, uncluttered URL bar (plus saved cloud site login pills only when `siteStates.length > 0`) and replacing the redundant top-left `起始页` pill with a quiet cloud-browser header label when no cloud session is open.

### 2.2 Mailbox Single & Batch Deletion

- **Migration & Store (`apps/server/src/db/migrations/0007_mailbox_soft_delete.sql`, `apps/server/src/approval/inbound-emails.ts`, `apps/server/src/steward/attention-gate.ts`)**:
  - Adds pure-LF migration `0007_mailbox_soft_delete.sql` (`inbound_emails.deleted_at` + partial active index) so deleting inbound emails immediately scrubs user-visible content/PII (`subject`, `snippet`, `body_text`, `forwarded_excerpt`, `attachments_json`, `email_message_id`, `in_reply_to`, `references_json`, `routed_thread_id`, `routed_message_id`) while retaining immutable replay-deduplication tombstones (`account_id`, `provider_event_id`, `svix_id`) and hourly rolling auto-route counts so Svix retries/replays within or after the 300 s window can never resurrect deleted mail or trigger duplicate turns.
  - Adds transactional `deleteByIds(ids, nowMs)` (deduplicated, capped at 200 per request) to `InboundEmailStore` and `OutboundEmailStore` plus batch `AttentionGate.resolveAttentionByDedupeKeys`, emitting `settings.updated` events (`inbound_email` / `outbound_email`) so multi-tab clients stay in sync. Deleting mailbox rows preserves existing user conversation branch threads unless the user explicitly archives/deletes those threads.
- **Authenticated REST API (`apps/server/src/interaction/routes/email-accounts-routes.ts`)**:
  - `DELETE /api/mailbox/inbound/:id` and `POST /api/mailbox/inbound/batch-delete` (`{ ids: string[] }`, 1..200 non-empty IDs)
  - `DELETE /api/mailbox/outbound/:id` and `POST /api/mailbox/outbound/batch-delete` (`{ ids: string[] }`, 1..200 non-empty IDs)
  - All endpoints require authentication, return `Cache-Control: no-store`, execute deletion + batch attention dismissal + structured audit logging (`mailbox.inbound.deleted`, `mailbox.outbound.deleted`) inside a single atomic `withImmediateTx`, and flush WebSocket events on commit.
- **UI (`apps/web/src/components/MailboxWorkspace.tsx`)**:
  - Keep normal reading mode serene (zero permanent checkboxes on every row) with a quiet delete action + two-step inline confirmation in the reading pane header.
  - Add a progressive-disclosure **批量管理 / Manage** toggle when messages exist: reveals accessible row selection checkboxes, select-all/clear-all, selected count, two-step inline confirmed **删除所选 / Delete selected**, and **完成 / Done**, cleanly resetting on tab switches or empty lists.

### 2.3 Progressive-Disclosure Settings Cleanup

- **Settings → `权限与凭据` (`SecuritySection.tsx`)**:
  - Remove **最近自己做过的事** (`recent_activity` foldout) so **Ailora 自己会做的事** strictly displays standing long-term authorizations (`authorizations`), per-grant revoke, and permission reset. (Backend `/api/authorizations` keeps its existing contract unchanged.)
  - Remove the duplicated **最近收到的邮件** mini-inbox (`email-inbound-history`) from **发件邮箱** (along with redundant Settings-only `inboundEmails` fetching in `App.tsx` / `SettingsDialog.tsx`), keeping Settings focused on account setup/testing and updating the footnote to point accurately to **插件 → MCP 工具服务** and the top-capsule **信箱**.
- **Settings → `模型 → 本地语音输入` (`VoiceInputCard.tsx`)**:
  - Keep L1 minimal: single master enable switch, honest status badge, concise privacy copy, and conditional runtime warning or model download/progress controls (only shown when models are missing or downloading).
  - Rely on built-in smart defaults under the hood (`post_correction_enabled: true`, `use_builtin_hotwords: true`, `auto_context_hotwords: true`, `idle_unload_minutes: 10`), removing those four technical knobs from the UI while retaining backward-compatible schema fields in `@ailora/protocol`.
  - Tuck personal custom hotwords and model maintenance (`重新校验下载` / `释放内存` when running) into a single collapsed L2 `<Disclosure>` closed by default.

## 3. Consequences

- Cloud Browser and Local Chrome have clean, non-overlapping responsibilities with zero mirrored screenshots or cluttered start-page history.
- Users can manage and batch-delete both received and sent emails cleanly inside **信箱** without leaving Settings cluttered by a duplicate inbox.
- Settings adheres strictly to L1/L2/L3 progressive disclosure: users see only real decisions and standing controls, reducing visual noise across Models and Permissions & Credentials.
