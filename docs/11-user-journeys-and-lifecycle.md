# 11 · User Journeys, Lifecycle & Graceful Degradation

> **Document Status**: Authoritative v4.1 (2026-12-29)  
> **Scope**: End-to-end human flows from Minute-0 setup through daily operation, offline handoffs, error recovery, and clean privacy exit.

---

## 1. Journey 1 · Day-0 Zero-Friction Onboarding (First 3 Minutes)

Every step ships with sensible defaults and a clear skip/continue path—users never edit JSON or YAML to start talking to Ailora.

1. **Meet Ailora (Identity, Avatar & Tone)**:
   - The first-open HERO explains the two-step start in plain language (`初次开启 · 第 1 步 / 共 2 步`): name your companion (default *Ailora*) and this device, then tap `开始同桌`. The portrait is the default monochrome sumi-ink **Character-as-Mark** with static rest + optional **subtle loop video** per [`ADR-0015`](adr/0015-character-as-mark-and-video-companion.md) — changeable anytime in chat (`请把虚拟形象改成 ...`), and the companion name can also be changed conversationally (`以后叫你 ...`); Settings exposes no name field.
   - Zero multi-page personality questionnaires; can be refined anytime in chat (*"说话再简洁一点"*).
2. **Connect First Model Key & Master Key Handling**:
   - Paste one LLM provider key (OpenAI, Anthropic, Gemini, OpenRouter, or custom OpenAI-compatible baseURL).
   - Brain runs an instant live validation check, encrypts the key into `vault/vault.enc` (AES-256-GCM + Argon2id), and registers a `cred://...` surrogate handle. The master key comes from `AILORA_MASTER_KEY` in production; local development uses an external per-user seal file (`AILORA_SEAL_KEY_PATH`, or `%APPDATA%\Ailora\seal.key` on Windows / `$XDG_CONFIG_HOME/ailora/seal.key` or `~/.config/ailora/seal.key` elsewhere), migrating and deleting any legacy `vault/.local-seal.key` out of the data directory on startup. There is **no 24-word mnemonic recovery kit yet**—operators must store `AILORA_MASTER_KEY` offline.
   - Raw secrets never enter `ailora.db`.
3. **Optional Device Pairing (QR / Link + 6-Digit SAS)**:
   - On the already-paired device, `设置 → 设备与备份 → 配对一台新设备` (or headless VPS CLI `ailora pair` printing a terminal ASCII QR code, ADR-0096) surfaces a single-use QR invite (`60s–300s` TTL) and a copyable `#fragment` pairing link (`${origin}/#pair=<invite>&secret=<one-time-secret>` plus `ailora://pair#origin=...`), plus a collapsible `查看配对编号与口令` section for manual entry; the same page lists connected devices with platform, current-device badge, last-seen time and two-step removal (`refresh` re-reads `/api/devices`).
   - Opening the link on a new phone or computer lands directly on the paired-device HERO: the app reads `pair`/`pair_id` and `secret`/`pair_secret` from query or hash, shows `已从链接读取配对编号与口令` with a masked pairing ID and one-tap `确认接入`, keeps a `修改` path and manual paste/manual code fallback, and clears the URL after redemption. Returning visitors can also reach pairing from the first-open HERO via `已有 Ailora 在别的设备上？用配对链接或配对码接入`. Cleanly skippable for later via `设置 → 设备与备份`.
4. **First Calm Conversation**:
   - Lands straight on the clean Home stream (`idle` Ailora Avatar).
   - Zero forced modal walkthroughs or tooltip tours—just one optional clickable starter offer (*"要不要先建一个早晚报或记住你的作息偏好？"*).

---

## 2. Journey 2 · The Daily Attention Loop

### 2.1 Morning Digest (Pull, Not Push)
- While the user slept, scheduled built-in routine/heartbeat work ran in the background; `steward/`'s heartbeat judge evaluated bounded recent context and returned `notify` / `digest` / `silent`, and the Attention Gate applied eligibility, dedupe, cooldown and expiry before anything was filed for `main` to deliver (Focus Mode scoring was removed by ADR-0060).
- Opening any device reveals a calm morning note inside the conversation stream while Ailora's top-center companion stays understated (`安生在侧` / `等你点个头`).
- Tapping any reference opens it inside **`收藏`** (documents / media / apps). Any item can be cited back into chat.

### 2.2 Mid-Work Jump-Thought (Ordinary Chat Message)
- Ailora does not interrupt with routine updates while work is in progress; non-urgent updates wait for the next fixed digest window, while approval requests still surface immediately.
- Mid-coding, a random thought strikes (*"记一下周末买猫砂"*). The user types it in the main conversation; it is handled as ordinary chat input—nothing is silently stored in a separate Spark table or returned as an inline capture chip (retired in the Phase 2 cleanup, migration `0036`).
- The message stays in conversation history and can be recalled or turned into a task in a later turn.

### 2.3 Async Delegation & Cross-Device Approval
- On desktop, user asks Ailora to book Saturday's train ticket (`G7031`). `interaction/` hands off a Durable Run (`orchestrator/`) and immediately confirms receipt while keeping chat non-blocking.
- At the payment/external action boundary, `approval/` suspends the Run (`awaiting_approval`) and emits a high-risk `ApprovalCard` + `Attention Capsule` beacon.
- Later on phone (native App / mobile PWA), the user sees the **Attention Ember** dot, taps the Capsule, reads the plain-language summary (*What · Impact · Cost*, script collapsed behind `查看脚本`), authorizes from their authenticated paired device session (future high-risk step-up uses server-verified WebAuthn passkeys over HTTPS; client biometric booleans are never trusted per ADR-0069), and taps `本次允许`.
- Execution finishes safely via Host Egress (`idempotency_key` guarded); the ephemeral `ApprovalCard` **dissolves cleanly out of the chat stream** (archiving into the **`请示`** ledger) as Ailora replies in pure prose.

### 2.4 Evening Correction & Receipt Mode (receipt drawer shipped, ADR-0070)
- User notices a slight mistake in a reply's assumption and corrects it in chat (“不是周六，是周日，改过来”); Steward writes a new version linked via `supersedes_claim_id` + `claim_versions` (`actor = 'user'`).
- **Shipped backend**: replies persist `messages.cited_claim_ids_json` from actually recalled claims; `GET /api/messages/:id/receipt` returns cited claims (`source_quote`, `source_uri`, status/version) plus provenance (run, steps, sources, attachments, approval ids).
- **Shipped UI**: a lazy `ReceiptDrawer` opens from the Ailora-message ghost-action bar (`出处`), the touch long-press menu, or the Companion `性格` receipt entry, all hidden by default until `设置 → 外观` → `显示回复出处入口` (`ui_prefs.show_receipt_entry`) is enabled. Its default view shows cited claims with original quotes, localized topics/statuses, compact source links, and a local privacy note; raw `msg_*`/`run_*`/approval identifiers and raw status strings live inside a collapsed details disclosure — with no top-level Receipt page, no persistent chip, and no `[1][2]` inline markers, keeping the literary bubble surface clean.

---

## 3. Journey 3 · Offline, Poor-Network & Multi-Device Handoff

1. **Optimistic Capture (`0ms`)**: Entering a message or card choice offline commits immediately to client persistent Outbox (`IndexedDB` on Web/PWA, `expo-sqlite` on Mobile) with a UUID `client_mutation_id` and displays a subtle `待同步` indicator.
2. **Reconnect Convergence**: When connectivity returns, Outbox flushes FIFO; server deduplicates via `client_mutation_id` unique constraint while WebSocket replays missed `event_log` rows from `?since_seq=N`.
3. **Device Switch Continuity**: Starting a chat on phone and opening Web/Desktop seconds later loads identical `event_log` sequence, Capsule items, folded receipts, and identity/memory state (no Focus Mode; ADR-0060).

---

## 4. Journey 4 · Graceful Degradation, Expiry & Disaster Recovery

| Failure Condition | What Keeps Working | What Suspends Safely & UX Shown |
| :--- | :--- | :--- |
| **Client Offline** | Reading cached history/Library, composing messages, queuing card actions into Outbox | Remote runs wait on Brain; subtle header pill (`离线 · 已存入待发队列`), zero blocking modals |
| **All LLM Providers Down / Quota Hit** | Fast search, Memory Topic browsing/editing, Library, deterministic Cron rules | LLM turns & agentic steps queue cleanly; Ailora reports which provider failed (`ERR_LLM_AUTH` vs transient `429/5xx`) with calm Settings shortcut |
| **Sandbox / Browser Unavailable** | Companion chat, Memory, Host Connectors (Email/RSS/GitHub), file tools, built-in routine flows not needing shell/browser | In zero-Docker mode, `LocalWorkspaceExecClient` (`local_process`) and `LocalPlaywrightBrowserDriver` (native Chrome + Xvfb) run without Docker sidecars (ADR-0092/0096); when both Docker broker and local exec are unavailable/disabled, `shell` reports `{ok:false, unavailable:true}` immediately without a failed step or approval card, and browser steps degrade honestly |

- **Overnight Expired Approval**: An unapproved card past TTL expires cleanly out of the active main stream and archives inside **`请示`** (`已过期`); clicking that expired ledger entry triggers `card.expired_interaction` to wake Ailora and issue a fresh `approval_id` card—never silently executing stale grants.
- **Full Disaster Recovery**: Restore from the selective `.zip` backup or an `ailora-enc-v1` encrypted envelope (`format:"encrypted"`, scrypt + AES-256-GCM; passphrase never stored), or from `litestream restore`, then run `PRAGMA integrity_check`; startup `runStartupRecovery` marks unfinished/legacy Runs `interrupted` with state/artifacts/handoff preserved (no LLM/no auto-resume), and `main`/API can explicitly `resume` (checkpoint continuation, cascade descendants) or `redo` (fresh new-protocol Run, source cancelled). A 24-word recovery kit and `ailora-archive-v1.tar.zst.enc` remain planned (`docs/09` P2-8). Use `POST /internal/admin/drain` (or authenticated `/api/system/drain`) before snapshots when available.

---

## 5. Journey 5 · Privacy Exit & Clean Uninstall

- **Open Data Exit**: Export human-readable Markdown (`memory/`), structured JSON history, and `library/` ZIP anytime via `设置 → 设备与备份` (never locked inside proprietary blobs).
- **Selective Forget & Revoke**: Revoke individual paired devices (`DELETE /api/devices/:id`), pause memory capture (`memory_paused = 1`), or atomically forget claims (`忘掉这条` across SQLite, `claims_search_fts`, and Markdown; `sqlite-vec` joins once P2-4 lands).
- **Clean Wipe**: Stop `deploy/compose.yaml` (or `systemctl stop ailora.service` / local `ailora` process), delete `$AILORA_DATA_DIR` plus any external `seal.key`, and optionally purge remote S3 Litestream replicas—zero vendor cloud residue.
