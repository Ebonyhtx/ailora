# ADR-0100 · Dedicated No-Card Agent Email Channel & Cryptographic Owner Binding

- **Status**: Accepted and implemented (2026-12-27).
- **Scope**: Protocol / DB / Capabilities / Approval / Interaction / Backup & Reset / Web UI / Copy / Docs / Testing
- **Amends**: ADR-0083 Phase 2 (extends `email_accounts` from SMTP-only outbound sender to multi-provider bidirectional agent email channels with Resend, AgentMail, and SMTP, plus cryptographic inbound webhook verification and verified owner-email routing into `thread_main`). All ADR-0045/0083/0085/0089 security boundaries remain unchanged: outbound mail stays strict plain text, raw secrets live only in `vault/vault.enc`, external/forwarded email content always enters prompts inside `wrapUntrustedExternalContent`, and all state-mutating external actions, payments, hard deletes, and credential operations remain fail-closed behind authenticated out-of-band `approval/`.

---

## 1. Context & Problem

ADR-0083 Phase 2 introduced controlled plain-text outbound email via user-supplied SMTP credentials (`email_accounts`). While suitable for sending summaries from a personal mailbox, it left two core product gaps:

1. **No dedicated agent mailbox without foreign credit-card friction**: Many users want Ailora to have its own dedicated address (for example `ailora@mail.yourdomain.com` via **Resend Free** at \$0/month with no credit card required, or `@agentmail.to` via **AgentMail Free** at \$0/month with no credit card required) instead of handing out personal SMTP passwords, while keeping domestic/personal SMTP (163/QQ/Aliyun/Gmail/Outlook) available.
2. **No bidirectional owner email workflow**: Users want to message or forward items from their own bound daily email address (for example `owner@example.com`) to Ailora's dedicated mailbox and have Ailora process the request in the main Desk thread (`thread_main`), without allowing spoofed senders, forwarded third-party prompt injections, or strangers to trigger unauthorized actions.

Meanwhile, reading/organizing the user's personal mailbox (Gmail/163/Outlook) remains explicitly scoped to **Settings → Plugins → MCP 工具服务** rather than adding an IMAP sync engine to `权限与凭据`.

---

## 2. Architectural Decisions

### 2.1 Multi-Provider `email_accounts` & `inbound_emails` Ledger (`0003_agent_email_channel.sql`)

Pure-LF forward-only migration `apps/server/src/db/migrations/0003_agent_email_channel.sql` (`-- @verify-foreign-keys`):

- Extends `email_accounts` with:
  - `provider TEXT NOT NULL DEFAULT 'smtp' CHECK (provider IN ('smtp', 'resend', 'agentmail'))`
  - `inbound_enabled INTEGER NOT NULL DEFAULT 0 CHECK (inbound_enabled IN (0, 1))`
  - `webhook_secret_handle TEXT DEFAULT NULL CHECK (webhook_secret_handle IS NULL OR webhook_secret_handle GLOB 'cred://email_wh_*')`
  - `bound_owner_emails_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(bound_owner_emails_json))` (at most 5 normalized exact lowercase addresses; zero wildcards)
  - `owner_auto_route INTEGER NOT NULL DEFAULT 1 CHECK (owner_auto_route IN (0, 1))`
- For API providers, `smtp_host`/`smtp_port`/`secure` are derived deterministically on the server from the fixed official provider endpoint (`api.resend.com:443` for `resend`, `api.agentmail.to:443` for `agentmail`, `secure=1`) rather than accepting arbitrary user-supplied API URLs, eliminating SSRF/credential-redirect vectors at the root.
- Adds `inbound_emails` (`STRICT`, `ON DELETE CASCADE` to `email_accounts`) storing bounded non-sensitive metadata (`provider`, `provider_event_id`, `svix_id`, `from_address`, `to_addresses_json`, `subject`, secret-redacted `<= 240`-char `snippet`, `auth_spf`/`auth_dkim`/`auth_dmarc`, `sender_trust` in `'owner_verified' | 'owner_unverified' | 'external_untrusted'`, `disposition` in `'routed_main' | 'digest_only' | 'ignored'`, `routed_message_id`, `received_at`, `created_at`) with atomic `UNIQUE(account_id, provider_event_id)` and `UNIQUE(account_id, svix_id)` deduplication constraints.

### 2.2 Vault Secret Binding, Backup & Reset Hygiene

- Outbound credentials (SMTP auth code or Resend/AgentMail API key) remain bound to `cred://email_*` in `vault/vault.enc`. Changing `provider`, `address`, or SMTP connection identity continues to require re-entering the credential (`ERR_EMAIL_AUTH_REQUIRED`).
- Inbound Svix webhook signing secrets (`whsec_...`) are stored exclusively in `vault/vault.enc` under `cred://email_wh_*` handles (namespace `'email'`).
- On `PATCH /api/email-accounts/:id`, rotating either the outbound credential or the webhook signing secret allocates a fresh handle (`cred://email_*` / `cred://email_wh_*`), writes the new secret before the SQLite transaction, cleans up the newly written handle on rollback, and deletes the abandoned handle strictly inside `onImmediateTxCommit`. Any `connectionChanged` update (`provider`, `address`, or SMTP identity) clears the previous `webhook_secret_handle` unless a new `webhook_secret` is explicitly provided in the same request.
- Deleting an account or running `POST /api/system/reset` deletes both `vault_handle` and `webhook_secret_handle` (and cascades `inbound_emails` while revoking active `email_recipient` grants).
- Backup export includes non-sensitive `email_accounts` fields (`provider`, `inbound_enabled`, `bound_owner_emails_json`, `owner_auto_route`, handle names only — never raw secrets or `inbound_emails` bodies). Backup restore keeps a local `vault_handle` / `webhook_secret_handle` only when the existing target row has the identical connection identity (`provider`, `address`, `smtp_host`, `smtp_port`, `secure`, `username`) and no conflicting shared references; otherwise it assigns a fresh unconfigured outbound handle and clears `webhook_secret_handle` to `NULL`, deleting abandoned `cred://email_*` and `cred://email_wh_*` vault handles only after transaction commit (with locked-vault failures audited as `backup.vault_cleanup_failed`).

### 2.3 Guarded Multi-Provider Outbound Delivery (Zero New Top-Level Dependencies)

- `EmailConnector` (`apps/server/src/capabilities/email-connector.ts`) dispatches by `account.provider`:
  - `smtp`: existing DNS-pinned `NodemailerEmailTransport` (unchanged).
  - `resend`: HTTPS over `OutboundHttpGuard` (DNS-pinned, no redirects, `Authorization: Bearer <secret>` injected from `cred://`, mandatory `User-Agent: Ailora/0.2`) to `POST https://api.resend.com/emails` (plain-text `text` only, zero HTML/attachments) and `GET https://api.resend.com/domains?limit=1` for connection test.
  - `agentmail`: HTTPS over `OutboundHttpGuard` to `POST https://api.agentmail.to/v0/inboxes/<address>/messages/send` (plain-text `text` only) and `GET https://api.agentmail.to/v0/inboxes/<address>` for connection test.
- `OutboundHttpGuard` (`apps/server/src/capabilities/outbound-guard.ts`) permits safe `user-agent` alongside `accept`/`content-type` and accepts an optional `resolveSecret` resolver alongside `vault` while maintaining full handle validation, secret redaction, DNS pinning, and redirect rejection.
- `assertOutboundContentSafe`, `PermissionEngine`, `ApprovalGate`, and deferred consumption apply identically across all three providers.

### 2.4 Cryptographic Inbound Webhook & Owner-Email Trust Boundary

- Public webhook endpoint `POST /api/webhooks/email/:accountId` is registered before session auth in `apps/server/src/interaction/app.ts` and excluded from API compression.
- **Fail-closed Svix HMAC-SHA256 verification** (`apps/server/src/capabilities/email-inbound.ts`):
  1. Verifies `accountId` format and an active `resend` or `agentmail` row with `inbound_enabled = 1` **before** reading the request body (returning `404` with zero `audit_log` writes for unknown/disabled accounts), then streams raw wire bytes via a bounded reader that cancels immediately with HTTP `413` above `INBOUND_EMAIL_MAX_WEBHOOK_BYTES` (`1 MiB`) and rate-limits `email.inbound.rejected` audits per account to prevent unauthenticated DB write amplification.
  2. Requires a configured `webhook_secret_handle` in an unlocked vault (`401` fail-closed otherwise).
  3. Validates non-conflicting `svix-id`/`webhook-id`, `svix-timestamp`/`webhook-timestamp` (`±300 s` replay window), and `svix-signature`/`webhook-signature` (supporting multi-header comma-joined values and computing `v1,<base64>` HMAC-SHA256 over exact raw wire bytes `${id}.${timestamp}.<rawBytes>` using base64-decoded `whsec_` key and `crypto.timingSafeEqual`).
  4. For Resend `email.received`, validates `email_id` (`^[A-Za-z0-9_-]{8,128}$`), fetches full email metadata, plain/HTML body, headers, and authentication verdicts via `OutboundHttpGuard` (`GET https://api.resend.com/emails/receiving/:id`), cross-checks `headers['from']` against `detail['from']` without failing open to webhook summary fields, and enforces recipient binding against `account.address` (`received_for`, `to`, `cc`, `bcc`). For AgentMail `message.received`, parses structured `authentication_results` (bare strings or verdict objects), `received_timestamp`, and enforces `inbox_id`/recipient binding against `account.address` (never trusting `message.received.unauthenticated` as owner-verified).
- **Strict RFC 5322 `From:` + SPF + DKIM + DMARC verification**:
  - Extracts exactly one normalized address from `From:` (rejecting display-name spoofing, multi-address headers, and `headers['from']` mismatches).
  - Treats structured provider `authentication` / `authentication_results` as the sole `'pass'` authority when present (raw headers may only fail-closed downgrade). When structured verdicts are absent, parses RFC 8601 `Authentication-Results` with a strict comment- and quoted-string-sanitizing parser that fails closed on unclosed delimiters, splits flattened comma-joined headers so only the topmost segment of the topmost header bearing a trusted provider `authserv-id` (`resend.com`/`amazonses.com` for Resend; `agentmail.to`/`agentmail.eu`/`amazonses.com` for AgentMail) may produce `'pass'`, and matches only leading `spf|dkim|dmarc=<verdict>` tokens per `;` clause.
  - Only when `from` matches `account.bound_owner_emails` **AND** `spf === 'pass'` **AND** `dkim === 'pass'` **AND** `dmarc === 'pass'` is the message classified as `owner_verified`.
  - Matching `bound_owner_emails` with any non-`pass` verdict is classified `owner_unverified` (audited as `email.inbound.owner_auth_failed`, never routed to `thread_main`, recorded as untrusted `digest_only`).
  - Non-bound senders are classified `external_untrusted` (never routed to `thread_main`, recorded as `digest_only`).
- **Loop, Rate, Queue, Memory & Structural Outbound Isolation**:
  - Self-sent emails (matching any configured `email_accounts.address`) and `Auto-Submitted` auto-replies are recorded as `ignored` and never routed.
  - Auto-routed owner turns are capped at 20 per account per rolling 60 minutes (excess verified mail falls back cleanly to `digest_only`) and queue behind `threadTurnLocks` without cancelling an in-flight interactive reply stream or dismissing pending Desk slips.
  - Verified owner emails routed into `thread_main` keep `messages.content_json.text` as a clean Desk display bubble while persisting structured `email_source` (including full `body_text`, `forwarded_excerpt`, and redacted `attachment_names`/`content_type`). Across live turns (`main-turn-router.ts`), unmasked and observation-masked history replay (`agent-core.ts`), quoted replies on both live turns and history replay (`buildQuotedMessageBlock` / `loadTurnAgentContext`), and `recall_messages` (`message-recall.ts`), email content is 100% enclosed inside `wrapUntrustedExternalContent('email://inbound/<id>', ...)`. Inbound email turns skip `steward.processTurnAsync`, exclude `email_source` rows from `historyTextLines`, `ThreadCompactor`, `projector.ts`, `voice-context-hotwords.ts`, `heartbeat.ts`, `latestUserMessageText`, and `delegate_worker(project_apps)` shared context, and structurally omit `createInlineMemoryTools`, `manage_watch`, and worker `save_skill`, `git`, and `mcp_list_tools` (plus fail-closed guards in `inline-memory-tools.ts`, `skill-tools.ts`, `vcs-tools.ts`, `mcp-tools.ts`, `manage_plugin`, `manage_collection_trash`, and `manage_commitment` for reminders/pause/resume) so untrusted email text can never poison `SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md`/Watch goals/custom skills/pinned facts or invoke unsandboxed host tools.
  - Structural taint propagation (`originChannel: 'inbound_email'` -> `task_meta.origin_channel`, monotonic across caller and DB everywhere in `PermissionEngine`, `buildApprovalAutonomyOffers`, `McpRuntimeManager`, `BrowserSessionManager`, and worker tools; plus `RoutineConfig.origin_channel`, `read_webpage`, `WorkerMcpBridge`, and `BrowserSessionPort`) forces `permissionMode: 'ask'` and `buildProfileAvailable: false` on `inbound_email` runs, restricts `inbound_email` delegations/commitments to the sandboxed `builtin` worker (rejecting external `a2a`/`acp` runtimes at both `tools.ts` and `A2aWorkerBackend`/`AcpWorkerBackend`), blocks `.git` reads/writes across worker file tools (`resolveWorkerFile`) and hardens `execGit` config/env (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `--no-ext-diff --no-textconv`, `commit.gpgSign=false`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, offline proxy env), enforces `network_profile: 'none'` at both `sandbox-tools.ts` and `LocalWorkspaceExecClient`/`SandboxBrokerClient`, disables the `readOnlyHint` low-risk MCP approval bypass and requires pre-connect/pre-spawn high-risk once confirmation BEFORE connecting or decrypting vault env secrets across ALL MCP transports (`stdio`, `stdio_sandbox`, `streamable_http`, `sse`), suppresses `expected_recipients`/`expected_sites`, blocks `steer_worker`, `delegate_worker(retry_of_run_id)`, and `BrowserSessionManager` from hijacking untainted interactive Desk runs or browser sessions, blocks `manage_commitment` from resuming paused routines or silently creating reminders/unconfirmed agent routines, blocks `own_workspace` shell/build auto-allow (Step 2), ALL standing `autonomy_grants` (Step 3), AND default-on `allow_default_read` outbound web fetches (Step 4) in `PermissionEngine`, marks all email recipients as external, and suppresses both `buildApprovalAutonomyOffers` and `buildLegacyRememberGrant`, forcing explicit in-app `once` approval inside Ailora for every external/mutating/shell/MCP action triggered by an inbound email.

### 2.5 Settings UI Within Existing `权限与凭据` Tab

- Keeps the canonical 7-tab Settings layout (`权限与凭据 → 发件邮箱` card, `data-testid="settings-email-card"`), plain human-friendly copy (zero raw protocol acronyms like `SMTP`/`TLS` in primary copy), and backward compatibility with existing SMTP workflows.
- Adds a 3-way provider selector (Traditional email / Resend dedicated domain / AgentMail instant inbox), inbound receiving toggle, one-click copyable Webhook URL (`${publicOrigin}/api/webhooks/email/${id}`), encrypted signing secret field, bound owner email list (up to 5), auto-route toggle, recent inbound activity disclosure (`GET /api/email-accounts/inbound`), and a clear pointer to **设置 → 插件 → MCP 工具服务** for personal mailbox organization.

---

## 3. Verification Plan

- Unit & integration tests (`apps/server/src/__tests__/adr0100-agent-email-channel.test.ts` + `phase2-email.test.ts`):
  - Migration `0003` apply & foreign-key integrity; multi-provider CRUD, connection-identity secret rotation, delete & reset cleanup of both `vault_handle` and `webhook_secret_handle`; backup export/restore handle preservation vs rebind cleanup.
  - Resend & AgentMail outbound plain-text delivery and connection tests over mocked `OutboundHttpGuard` (asserting `User-Agent`, `Bearer`, SSRF pinning, zero HTML/attachments, secret-blocking).
  - Svix signature verification (valid, bad signature, expired timestamp, missing secret, locked vault, oversized body `413`, replay deduplication).
  - Sender trust matrix (`owner_verified` with SPF+DKIM+DMARC pass routes to `thread_main` with forwarded content wrapped in `<external_data trust="untrusted">` on both live turn and history replay; `owner_unverified` with spoofed/failing DMARC or `From:` display-name spoofing fails closed to `digest_only` + audit; `external_untrusted` never routes to `thread_main`; self-loop & `Auto-Submitted` ignored; rate-limit fallback to `digest_only`).
- Web UI tests (`apps/web/src/__tests__/phase2-ui.test.tsx` + new ADR-0100 cases) and real desktop/mobile Playwright Visual QA screenshots + fresh independent blind code review before commit and deploy.
