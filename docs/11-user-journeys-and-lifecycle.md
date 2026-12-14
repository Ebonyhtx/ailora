# 11 · User Journeys, Lifecycle & Graceful Degradation

> **Document Status**: Authoritative v4.0 (2026-12-11)  
> **Scope**: End-to-end human flows from Minute-0 setup through daily operation, offline handoffs, error recovery, and clean privacy exit.

---

## 1. Journey 1 · Day-0 Zero-Friction Onboarding (First 3 Minutes)

Every step ships with sensible defaults and a clear skip/continue path—users never edit JSON or YAML to start talking to Ailora.

1. **Meet Ailora (Identity, Avatar & Tone)**:
   - Choose display name (default: *Ailora*), customizable living companion portrait (default monochrome sumi-ink **Character-as-Mark** with static rest + optional **subtle loop video** per [`ADR-0015`](adr/0015-character-as-mark-and-video-companion.md) — changeable anytime in chat), and tone preset (*Calm Companion* / *Crisp Assistant* / *Playful*). Saved into `config/character.json`.
   - Zero multi-page personality questionnaires; can be refined anytime in chat (*"说话再简洁一点"*).
2. **Connect First Model Key & Master Key Handling**:
   - Paste one LLM provider key (OpenAI, Anthropic, Gemini, OpenRouter, or custom OpenAI-compatible baseURL).
   - Brain runs an instant live validation check, encrypts the key into `vault/vault.enc` (AES-256-GCM + Argon2id), and registers a `cred://...` surrogate handle. The master key comes from `AILORA_MASTER_KEY` in production; local development auto-generates `vault/.local-seal.key` (mode `0600`). There is **no 24-word mnemonic recovery kit yet**—operators must store `AILORA_MASTER_KEY` offline.
   - Raw secrets never enter `ailora.db`.
3. **Optional Device Pairing (QR + 6-Digit SAS)**:
   - Surfaces a single-use QR invite (60s–180s TTL) to link a phone browser/PWA or mobile app via 6-digit visual SAS confirmation—cleanly skippable for later via `设置 → 设备与备份`.
4. **First Calm Conversation**:
   - Lands straight on the clean Home stream (`idle` Ailora Avatar).
   - Zero forced modal walkthroughs or tooltip tours—just one optional clickable starter offer (*"要不要先建一个早晚报或记住你的作息偏好？"*).

---

## 2. Journey 2 · The Daily Attention Loop

### 2.1 Morning Digest (Pull, Not Push)
- While the user slept, `orchestrator/` ran `sop.digest.daily` on schedule; `steward/` scored the result under active **Focus Mode** and filed it into `attention_queue`.
- Opening any device reveals a calm morning note inside the conversation stream while Ailora's top-center companion stays understated (`安生在侧` / `等你点个头`).
- Tapping any reference opens it inside **`收藏`** (documents / media / apps). Any item can be cited back into chat.

### 2.2 Mid-Work Jump-Thought (`Deep Focus` + Sparks)
- User switches Focus Mode to `专注 Deep Focus`: Steward raises the interruption bar so routine updates batch quietly into the evening Digest.
- Mid-coding, a random thought strikes (*"记一下周末买猫砂"*). User taps `✦` (or types `/spark` / `"记一下..."`, or triggers `Alt/Opt+Space` on Desktop HUD).
- Ailora absorbs it as a **1-line inline Spark chip** (`✦ 已收进灵感 · 不打断当前话题`), saving to `sparks` without shifting context or spawning a Run.

### 2.3 Async Delegation & Cross-Device Approval
- On desktop, user asks Ailora to book Saturday's train ticket (`G7031`). `interaction/` hands off a Durable Run (`orchestrator/`) and immediately confirms receipt while keeping chat non-blocking.
- At the payment/external action boundary, `approval/` suspends the Run (`awaiting_approval`) and emits a high-risk `ApprovalCard` + `Attention Capsule` beacon.
- Later on phone (native App / mobile PWA), the user sees the **Attention Ember** dot, taps the Capsule, reads the plain-language summary (*What · Impact · Cost*, script collapsed behind `查看脚本`), completes **OS Biometric step-up (`FaceID / TouchID` on Mobile App)** for `risk_tier = 'high'`, and taps `本次允许`.
- Execution finishes safely via Host Egress (`idempotency_key` guarded); the ephemeral `ApprovalCard` **dissolves cleanly out of the chat stream** (archiving into the **`请示`** ledger) as Ailora replies in pure prose.

### 2.4 Evening Correction & Receipt Mode (API shipped; no dedicated UI page yet)
- User notices a slight mistake in a reply's assumption and corrects it in chat (“不是周六，是周日，改过来”); Steward writes a new version linked via `supersedes_claim_id` + `claim_versions` (`actor = 'user'`).
- **Shipped backend**: replies persist `messages.cited_claim_ids_json` from actually recalled claims; `GET /api/messages/:id/receipt` returns cited claims (`source_quote`, `source_uri`, status/version) plus provenance (run, steps, sources, attachments, approval ids). The UI does not render a per-message receipt chip or drawer yet; add one only with product approval, keeping the literary bubble surface clean.

---

## 3. Journey 3 · Offline, Poor-Network & Multi-Device Handoff

1. **Optimistic Capture (`0ms`)**: Entering a message, Spark, or card choice offline commits immediately to client persistent Outbox (`IndexedDB` on Web/PWA, `expo-sqlite` on Mobile) with a UUID `client_mutation_id` and displays a subtle `待同步` indicator.
2. **Reconnect Convergence**: When connectivity returns, Outbox flushes FIFO; server deduplicates via `client_mutation_id` unique constraint while WebSocket replays missed `event_log` rows from `?since_seq=N`.
3. **Device Switch Continuity**: Starting a chat on phone and opening Web/Desktop seconds later loads identical `event_log` sequence, Capsule items, folded receipts, and Focus Mode.

---

## 4. Journey 4 · Graceful Degradation, Expiry & Disaster Recovery

| Failure Condition | What Keeps Working | What Suspends Safely & UX Shown |
| :--- | :--- | :--- |
| **Client Offline** | Reading cached history/Library, composing messages/Sparks, queuing card actions into Outbox | Remote runs wait on Brain; subtle header pill (`离线 · 已存入待发队列`), zero blocking modals |
| **All LLM Providers Down / Quota Hit** | Fast search, Memory Topic browsing/editing, Spark capture, Library, deterministic Cron rules | LLM turns & agentic steps queue cleanly; Ailora reports which provider failed (`ERR_LLM_AUTH` vs transient `429/5xx`) with calm Settings shortcut |
| **Sandbox / Browser Sidecar Down** | Companion chat, Memory, Host Connectors (Email/RSS/GitHub), file tools, SOPs not needing container/CDP | `shell` reports `{ok:false, unavailable:true}` immediately without a failed step or approval card (no host shell fallback); browser steps mark `retryable` or ask user if fallback to lightweight fetch is desired |

- **Overnight Expired Approval**: An unapproved card past TTL expires cleanly out of the active main stream and archives inside **`请示`** (`已过期`); clicking that expired ledger entry triggers `card.expired_interaction` to wake Ailora and issue a fresh `approval_id` card—never silently executing stale grants.
- **Full Disaster Recovery**: Restore from the selective `.zip` backup or an `ailora-enc-v1` encrypted envelope (`format:"encrypted"`, scrypt + AES-256-GCM; passphrase never stored), or from `litestream restore`, then run `PRAGMA integrity_check`; the orchestrator resumes active `running` Runs from the latest `run_checkpoints`. A 24-word recovery kit and `ailora-archive-v1.tar.zst.enc` remain planned (`docs/09` P2-8). Use `POST /internal/admin/drain` (or authenticated `/api/system/drain`) before snapshots when available.

---

## 5. Journey 5 · Privacy Exit & Clean Uninstall

- **Open Data Exit**: Export human-readable Markdown (`memory/`), structured JSON history, and `library/` ZIP anytime via `设置 → 设备与备份` (never locked inside proprietary blobs).
- **Selective Forget & Revoke**: Revoke individual paired devices (`DELETE /api/devices/:id`), pause memory capture (`memory_paused = 1`), or atomically forget claims (`忘掉这条` across SQLite, FTS5, `sqlite-vec`, and Markdown).
- **Clean Wipe**: Stop `deploy/compose.yaml`, delete `$AILORA_DATA_DIR`, and optionally purge remote S3 Litestream replicas—zero vendor cloud residue.
