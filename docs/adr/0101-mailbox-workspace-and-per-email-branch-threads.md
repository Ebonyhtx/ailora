# ADR-0101 · Top-Capsule Mailbox Workspace & Per-Email-Chain Branch Threads

- **Status**: Accepted and implementing (2026-12-27)
- **Scope**: Protocol / DB / Capabilities / Approval / Interaction / Web UI / Copy / Docs / Testing
- **Amends**: ADR-0100 (routing destination for verified owner inbound emails), `docs/core/05-ui-ux.md`, `docs/06-ui-ux-spec.md`

---

## 1. Problem & Context

ADR-0100 introduced bidirectional no-card agent email channels (Resend, AgentMail) with cryptographic webhook + SPF/DKIM/DMARC owner verification and end-to-end `inbound_email` untrusted isolation, routing verified owner mail directly into `thread_main`.

In real use, routing every incoming email into `thread_main` causes two UX flaws observed in comparison with mature agent-mail systems (e.g., Manus Mail, OpenClaw):

1. **Main-chat context pollution**: Frequent forwarded threads and back-and-forth email chains crowd `thread_main`, competing with the user's primary Desk conversation budget even when wrapped as untrusted content.
2. **Missing dedicated mailbox surface**: Users expect the assistant to have a clean, inspectable Mailbox (Inbox + Sent) where both verified and unverified/external mail can be reviewed at a glance, replies stay grouped per email chain, and any unrouted email can be explicitly handed off to the assistant in a fresh isolated branch thread.

---

## 2. Architecture & Design

### 2.1 Per-Email-Chain Isolated Branch Threads (Zero `thread_main` Pollution)

- Migration `0004_mailbox_threads_and_outbound.sql` extends `inbound_emails` with normalized RFC 5322 threading headers (`email_message_id`, `in_reply_to`, `references_json`), bounded redacted readable content (`body_text`, `forwarded_excerpt`, `attachments_json`), `routed_thread_id REFERENCES threads(id) ON DELETE SET NULL`, and disposition `'routed_branch'` (retaining `'routed_main'` for historical rows). It also adds `outbound_emails` (`STRICT`) recording non-secret sent-mail metadata (`provider_message_id`, recipients, subject, redacted preview, `thread_id`, `run_id`, `in_reply_to`).
- Verified owner inbound emails (`sender_trust = 'owner_verified'` with `owner_auto_route = true` and under the 20/hr rolling cap) are **no longer routed into `thread_main`**:
  1. The server looks up an existing active (non-archived) `kind = 'branch'` thread matching `in_reply_to` or `references` against prior `inbound_emails.email_message_id` or `outbound_emails.provider_message_id` for the same `account_id` (never matching `thread_main` or `workspace` threads).
  2. If matched, the new turn appends to that email chain's branch thread; otherwise, a fresh `kind = 'branch'` thread (`thr_mail_<id>`, titled `邮件 · <subject>`) is created and linked via `routed_thread_id`.
  3. All ADR-0100 security invariants remain 100% intact and monotonic: `<external_data trust="untrusted">` wrapping across live turns, history replay, quotes, and recall; `origin_channel: 'inbound_email'` taint forcing explicit in-app `once` confirmation for every external, shell, browser, or MCP action; zero memory/skill/git mutations.
- Outbound sends through `EmailConnector.send()` persist non-secret metadata into `outbound_emails` and attach `In-Reply-To` / `References` when replying inside an email branch thread so external mail clients thread replies back into the exact same branch.
- Users can also explicitly click **"开一条支线让助手处理"** on any `digest_only` (stranger or unverified) email in the Mailbox (`POST /api/mailbox/inbound/:id/open-branch`); the endpoint idempotently creates or opens a dedicated `kind = 'branch'` thread with full untrusted `inbound_email` isolation.

### 2.2 Dedicated Top-Capsule `信箱` (Mailbox) Workspace

- Adds a 4th pure-icon navigation button **`信箱`** (open-source Lucide `Mail` icon, shared circular `ribbon-nav-indicator` pill, zero hand-drawn SVG) to `nav.bookmark-ribbon` alongside `对话`, `关注`, and `收藏`.
- Clicking `信箱` opens `MailboxWorkspace` (`GET /api/mailbox`), a calm Cotton Paper List-Detail workspace with:
  - Assistant mailbox header (active address + 1-click copy, channel status, Settings link, refresh) and a zero-config onboarding hero with a direct **"在对话里帮我配好邮箱"** action.
  - Segmented **收件箱 (Inbox)** and **已发送 (Sent)** views with readable redacted previews, sender trust & auth verdict disclosure, and 1-click jump into or creation of the linked email branch thread.
- Day-0 reset (`POST /api/system/reset`) clears `outbound_emails` alongside `inbound_emails` and `email_accounts`.

---

## 3. Verification Plan

- Migration `0004` idempotency, foreign-key integrity, and `db.test.ts` assertions (`schema_version = '0004'`).
- Server integration tests (`adr0100-agent-email-channel.test.ts`): verified owner mail routes to an isolated `branch` thread (`thread_main` remains untouched), `In-Reply-To`/`References` chains resume the same branch across both inbound and outbound replies, `POST /api/mailbox/inbound/:id/open-branch` is idempotent and enforces full `inbound_email` taint, `GET /api/mailbox` returns inbound + outbound items, and reset cleans `outbound_emails`.
- Web UI tests + desktop/mobile Playwright Visual QA + fresh independent blind code review.
