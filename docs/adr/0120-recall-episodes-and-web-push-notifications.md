# ADR-0120: Historical Episode Recall (`recall_episodes`) & PWA Web Push Notifications

- **Status**: Accepted (2026-12-31)
- **Domains**: Protocol / DB / Vault / Capabilities / Steward / Interaction / Web UI / Docs / Testing
- **Amends**: ADR-0001 / ADR-0091 (adds forward-only pure-LF migration `0008_web_push_subscriptions.sql` and top-level server dependency `web-push`), ADR-0080 / ADR-0103 (extends `main` tool profile from 17 to 18 tools with read-only `recall_episodes` while preserving the ADR-0089 `sysTok + toolsTok <= 5,000` ceiling)

## 1. Context & Problem Statement

Two complementary gaps remained in Ailora's long-running personal assistant experience:

1. **Bounded historical episode recall (`recall_episodes`)**: `thread_episodes` stores immutable compacted dialogue episodes, while the active turn window injects only the most recent `MAX_CONTEXT_EPISODES = 3` episodes. When a user asks about older decisions, entities, or work in long threads (or across threads), the `main` model had `recall_messages` and `recall_run_logs`, but no read-only tool to page or search older compacted `thread_episodes` without leaking hidden `workspace` threads or exceeding the ADR-0089 `<= 5,000` prompt/tool token budget.
2. **Lock-screen PWA notifications (Web Push / VAPID)**: When a background run finishes or requests approval/checkpoint confirmation while the user's phone or browser tab is backgrounded or locked, WebSocket events and in-app capsules cannot wake the device. Ailora needs standards-compliant RFC 8291/8292 Web Push notifications that work across installed PWAs (including iOS Home Screen Web Apps and desktop/mobile browsers) without introducing third-party notification accounts, exposing VAPID private keys, leaking private message/approval content onto lock screens, or opening outbound SSRF vectors.

## 2. Decision

### 2.1 Main-Only Read-Only `recall_episodes` Tool (18th Main Tool)

1. **Protocol & Tool Registry (`packages/protocol`)**:
   - Add `packages/protocol/src/recall.ts` defining bounded constants (`RECALL_EPISODES_DEFAULT_LIMIT = 4`, `RECALL_EPISODES_MAX_LIMIT = 6`, `RECALL_EPISODES_MAX_QUERY_CHARS = 200`, `RECALL_EPISODES_MAX_OUTPUT_BYTES = 16_000`) and strict `RecallEpisodesInputSchema` (`query?`, `before_seq?`, `limit`, `scope: 'thread' | 'all'`).
   - Register `recall_episodes` in `TOOL_REGISTRY` strictly for `main` (`read_only: true`, `mutating: false`, `requires_approval: false`, `risk_tier: 'low'`, `side_effect_scope: 'none'`, `max_output_bytes: 16_000`). Tool profile counts become **`main` 18 / `worker` 32 / `verifier` 11** (`worker` and `verifier` remain unchanged).
   - Tighten verbose wording across existing `main` tool descriptions without removing contract phrases so `sysTok + toolsTok <= 5,000` (ADR-0089) passes strictly with zero budget relaxation.
2. **Steward Query & Interaction Tool (`apps/server`)**:
   - Add read-only `queryThreadEpisodes()` in `apps/server/src/steward/episodes.ts` joining `threads t ON t.id = e.thread_id WHERE t.kind <> 'workspace'` so hidden Goal/App `workspace` threads are excluded in both `scope: 'thread'` and `scope: 'all'`, supporting `before_seq` (`e.seq < ?`), LIKE-wildcard-escaped multi-term/Chinese matching over `summary_md` and `entities_json`, deterministic reverse-chronological ordering, and `hasMore` / `nextBeforeSeq`.
   - Wire `recall_episodes` in `apps/server/src/interaction/tools/memory-goal-tools.ts` and `apps/server/src/interaction/tools.ts` with `redactRunLogText` redaction, per-item truncation, `wrapUntrustedToolResult` delimiter wrapping, strict `<= 16,000` UTF-8 byte output cap with synchronized pagination cursor, and non-leaking validation/error responses.

### 2.2 PWA Web Push / VAPID Server, Vault Isolation & Frontend Integration

1. **Dependency & Schema (`web-push` + Migration `0008`)**:
   - Add MPL-2.0-licensed `web-push` (and dev-only `@types/web-push`) to `apps/server/package.json` for RFC 8291 (`aes128gcm`) payload encryption and RFC 8292 VAPID JWT signing.
   - Add forward-only pure-LF migration `apps/server/src/db/migrations/0008_web_push_subscriptions.sql` creating the `STRICT` table `push_subscriptions` (`device_id REFERENCES devices(id) ON DELETE CASCADE`, `endpoint UNIQUE`, `p256dh`, `auth`, `user_agent`, `enabled CHECK (enabled IN (0, 1))`, `last_error_at`, timestamps, and `idx_push_subscriptions_device`).
   - Add `SYSTEM_META_KEYS.webPushVapidPublicKey = 'web_push_vapid_public_key'` in `apps/server/src/config/system-meta.ts` and `PushSubscriptionStore` in `apps/server/src/db/push-store.ts`.
2. **Vault `'push'` Namespace Isolation (`apps/server/src/vault/crypto.ts`, `llm/gateway.ts`)**:
   - Extend `CredentialNamespaceSchema` with `'push'` and infer `'push'` for `cred://web_push_*` handles (`cred://web_push_vapid_private`).
   - Isolate `'push'` identically to `'browser'`: unscoped `setSecret`/`getSecret`/`deleteSecret`, model/connector/personal/email lookups, and `ModelGateway.getVaultStatus().configured_handles` (`/api/models/config`) never read, write, or list `'push'` handles. The VAPID private key never enters SQLite, logs (registered with `SecretRedactor`), or model context.
3. **SSRF-Protected Delivery & Redacted Lock-Screen Payloads (`apps/server/src/capabilities/web-push.ts`)**:
   - Keep `server-capabilities` boundary clean (`PushStorePort` interface; zero `server-db` imports).
   - Validate every push endpoint on both subscribe and delivery via `validatePushEndpoint()`: require `https:`, forbid embedded credentials, reject IP literals/localhost/private suffixes via `isEgressEligibleHostname`, resolve DNS via `validateOutboundUrl` with zero private-host exceptions, and dispatch over a per-request DNS-pinned `https.Agent` (`timeout: 10_000`, `contentEncoding: 'aes128gcm'`, no redirect following).
   - Send strictly static redacted lock-screen payloads (`buildRedactedPushPayload`) containing zero chat messages, email subjects/senders, approval arguments, titles, or internal IDs:
     - `approval` / `checkpoint`: `{ title: 'Ailora · 有事等你确认', body: '有一项请求等待你确认', url: '/#approvals', tag: 'ailora-approval' }`
     - `run_alert`: `{ title: 'Ailora · 托付的事做好了', body: '后台任务有了新进展', url: '/', tag: 'ailora-update' }`
     - `test`: `{ title: 'Ailora · 锁屏提醒已就绪', body: '这是一条测试通知', url: '/', tag: 'ailora-test' }`
   - Automatically prune stale endpoints on HTTP `404` / `410` responses; record `last_error_at` on transient errors without deleting the subscription.
4. **Non-Blocking AttentionGate Post-Commit Hook (`apps/server/src/steward/attention-gate.ts`)**:
   - Keep `server-steward` boundary clean (`onCapsuleEnqueued` callback wired in `main.ts`; zero `server-capabilities` imports).
   - Emit redacted `AttentionCapsulePushEvent` strictly after `withImmediateTxIfNeeded` commits when a new `capsule` row is persisted (skipping expired, deduplicated, cooldown-suppressed, digest, or coalesced-in-window rows).
   - Dispatch push asynchronously via `queueMicrotask` so SQLite transactions and chat streaming are never blocked. `approval`/`checkpoint` always push regardless of `proactive_reminders_enabled`; `run_alert` obeys `proactive_reminders_enabled` (or explicit `userRequested`); `digest` never pushes.
5. **Authenticated Routes, Device Revocation, Day-0 Reset & Backup Exclusion**:
   - Add `apps/server/src/interaction/routes/push-routes.ts` (`WebPushServicePort`, zero `server-capabilities`/`server-vault` imports) mounted under authenticated `/api/*` and excluded from `/api/*` compression (`Cache-Control: no-store, no-transform`):
     - `GET /api/push/status` (`?endpoint=...`) -> `{ supported, public_key, subscribed, subscription_count }`
     - `POST /api/push/subscribe` -> `{ ok: true, subscribed: true, subscription_count }`
     - `DELETE /api/push/subscribe` -> `{ ok: true, subscribed: false, subscription_count }`
     - `POST /api/push/test` -> `{ ok: true, sent, failed, removed }`
   - Clean up device push subscriptions on `DELETE /api/devices/:id` (`auth-routes.ts`, since device revocation soft-marks `revoked_at`).
   - Clear `push_subscriptions`, `web_push_vapid_public_key`, and Vault `cred://web_push_vapid_private` during Day-0 reset (`POST /api/system/reset`).
   - Exclude `push_subscriptions` and `web_push_vapid_public_key` from JSON backup snapshots, restore plans, and `exportBackupZip`'s binary `VACUUM INTO` SQLite snapshot (`backup.ts`).
6. **PWA Service Worker & Settings UI (`apps/web`)**:
   - Handle `push` and `notificationclick` in `apps/web/public/sw.js` (focusing an existing same-origin client window or opening `/#approvals` / `/`).
   - Surface a minimal L1 **手机锁屏提醒 / Lock-screen alerts** toggle + honest iOS Home Screen guidance and test button inside the `已连接的设备` card in the existing Settings → `设备与备份` tab (`apps/web/src/components/settings/DeviceDataSection.tsx` + `apps/web/src/lib/web-push.ts`), preserving the 7-tab Settings model and Cotton Paper design system.

## 3. Consequences

- **Positive**: `main` can accurately recall older compacted dialogue episodes without blowing up the active context window or leaking hidden workspace threads; paired PWA devices receive timely, privacy-preserving lock-screen alerts for approvals, checkpoints, and completed background work with zero third-party cloud accounts.
- **Security & Privacy**: VAPID private keys stay strictly confined to Vault namespace `'push'`, push endpoints are SSRF-locked and DNS-pinned on both registration and delivery, lock-screen notifications carry zero sensitive user data, and revoked/reset/backed-up states never leak device push credentials.
- **Compatibility**: Forward-only additive migration `0008`; older clients and deployments without push permission or unlocked vault degrade gracefully (`supported: false`) with zero disruption to WebSocket or in-app attention capsules.
