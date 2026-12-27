# ADR-0103: Chat-First Conversational Setup Cards (`email_setup` & `external_agent_setup`)

- **Status**: Accepted and implemented (2026-12-27)
- **Area**: Protocol / DB / Interaction Tools & Routes / Web UI / Copy / Testing
- **Depends on**: [ADR-0099](0099-external-agent-onboarding-and-routine-runtime-selection.md), [ADR-0100](0100-dedicated-agent-email-channel-and-owner-binding.md), [ADR-0101](0101-mailbox-workspace-and-per-email-branch-threads.md), [ADR-0102](0102-same-host-acp-in-app-onboarding-and-access-bypass.md)

## Context

Even after dedicated agent email (ADR-0100/0101) and zero-terminal same-host ACP onboarding (ADR-0102) exist inside Settings, asking a user to navigate multiple Settings tabs and fill multi-field forms manually feels mechanical compared to telling Ailora directly in conversation ("帮我配一个 Resend 专属邮箱，地址是 assistant@example.com，绑定我的邮箱 me@example.com" or "帮我把 Codex / Claude Code 装好并启用本机代理").

At the same time, Ailora's security invariants (`docs/core/03-security-privacy.md`) strictly forbid collecting API keys, app passwords, or webhook signing secrets in chat prose or LLM tool arguments, and strictly forbid untrusted inbound emails from triggering credential/installation setup surfaces.

## Decision

1. **Migration `0005_setup_interaction_cards.sql`**:
   - Rebuilds `interaction_cards` (`-- @verify-foreign-keys`, `STRICT`, preserving all existing rows and indexes) to extend `card_kind` with `'email_setup'` and `'external_agent_setup'`.
2. **Protocol & Main-Only Tool (`present_setup_card`)**:
   - Extends `InteractionCardKindSchema` in `@ailora/protocol` with `'email_setup'` and `'external_agent_setup'`.
   - Defines strict, non-secret prefill schemas (`EmailSetupPrefillSchema`, `SetupExternalAgentIdSchema`, `PresentSetupCardInputSchema`). Secret fields (`auth_code`, `api_key`, `webhook_secret`, `password`) are structurally absent and rejected by `.strict()` validation; mismatched prefill combinations and `smtp` + `inbound_enabled: true` are rejected by `.superRefine()`.
   - Registers `present_setup_card` in `TOOL_REGISTRY` exclusively under the `main` conversation profile (`execution: 'inline'`, `side_effect_scope: 'none'`). Workers and verifiers never receive it.
3. **Untrusted Inbound Email Isolation & Resolution Hardening**:
   - `present_setup_card` is completely omitted from the `main` toolset and fails closed with `ERR_POLICY_DENIED` on `originChannel === 'inbound_email'` turns.
   - `POST /api/cards/:id/resolve` sets `Cache-Control: no-store` before validation on `email_setup` / `external_agent_setup` cards, structurally rejects any `answers` payload with `400 ERR_VALIDATION`, restricts `selected_value` to `'configured' | 'dismissed'`, and enforces an atomic `pending` + non-expired guard inside `withImmediateTx` (`409 ERR_CONFLICT` on stale/replayed/expired resolves).
4. **Chat-First Cotton Paper `SlipShell` Cards (`SetupSlipCards.tsx`)**:
   - **`EmailSetupSlipCard` (`email_setup`)**: Prefills provider (`resend` / `agentmail` / `smtp`), address, display name, bound owner emails, and inbound toggle from conversation (users may still switch to SMTP inside the card). Masked write-only API key / password and optional Webhook Signing Secret post directly to authenticated `POST /api/email-accounts` (encrypted in Vault `email` namespace, bypassing LLM context and transcripts completely). Upon save, displays the generated Webhook URL with 1-click Copy, 1-click `Test Connection` (`POST /api/email-accounts/test` by `account_id`), and 1-click Done (`POST /api/cards/:id/resolve`).
   - **`ExternalAgentSetupSlipCard` (`external_agent_setup`)**: Focuses the requested host coding CLI (`claude-code` / `codex` / `gemini` / `agy` / `opencode`) using live `GET /api/runner/host-agents` and `GET /api/runner/devices`, embedding approval-gated 1-click Install, In-App Headless Login (device code / OAuth code paste / loopback callback replay / Vault API key via ADR-0102 routes), and 1-click Same-Host Enable (`POST /api/runner/local-host/enable`) directly inside chat.

## Consequences

- Users configure Ailora's dedicated mailbox or same-host coding CLIs directly inside conversation in seconds while secrets stay isolated from LLM prompts, transcripts, and `interaction_cards`.
- Settings → `权限与凭据` and Settings → `设备与备份` remain full management surfaces synchronized via live refresh and `settings.updated` WS events.
