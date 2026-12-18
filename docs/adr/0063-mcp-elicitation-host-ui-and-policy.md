# ADR-0063 · MCP Elicitation Host UI and Policy

- **Status**: Accepted (2026-12-18); implementation tracked in Phase 3
- **Scope**: Capabilities / Approval / Interaction / Orchestrator / Protocol / Web UI / Testing
- **Related**: ADR-0031 (approvals/resume), ADR-0046 (tiered approval), ADR-0062 (plugin MCP components)

## 1. Context

The MCP SDK elicitation handler exists and rejects fail-closed by default, but the production host does not inject a real handler; the client discards `requestedSchema` and mode, `callTool` does not pass run/thread context, approval cards/API have no elicitation content field, and the settings form has no elicitation policy. MCP elicitation is the server asking the user for structured input mid-tool-call (for example confirmation or a missing parameter).

A retry-after-approval design risks duplicate side effects when a server has already performed part of the work before eliciting. A non-blocking persistent design is required so approval survives restarts and runs suspend durably.

## 2. Decision

### 2.1 Protocol and data

- `McpElicitationDecision` keeps action/content; `mcp-client.ts` preserves a redacted/bounded projection of `requestedSchema`, mode and URL for the manager/host; `mcp_call` passes `runId`/`threadId`/`routineId` context to the manager.
- Extend approval cards or add an elicitation card type carrying component key/server name/endpoint/message/requestedSchema/approval_id/expires_at. `POST /api/approvals/:id/decide` accepts optional `elicitation_content` only for `mcp_elicitation`, validates against the requested schema, stores no plaintext in logs, and is submitted only through the authenticated out-of-band endpoint. Reuse the existing approval lifecycle rather than adding a parallel state machine.

### 2.2 Suspend–approve–retry with non-idempotent rejection

- The SDK handler does not block in-process waiting for a user. On elicitation it creates a pending approval + card/event and aborts the current `callTool` with a structured result/error; `mcp_call`/run-worker catches it and calls `suspendForApproval` so the run becomes `awaiting_user/awaiting_approval` under existing TTL/resume semantics.
- After approval with content, the resumed run issues `mcp_call` again; the manager consumes a one-time approval context bound to plugin component, server id, tool name and elicitation fingerprint, responds `accept` with the content, and immediately marks it consumed. A different elicitation question requires fresh approval; decline/cancel ends the call.
- **Non-idempotent tools are rejected first**: only tools proven read-only/idempotent-safe (declared and verified) may enter suspend–approve–retry. If any other tool triggers elicitation, the manager refuses fail-closed with a structured "elicitation retry unsupported for this MCP tool" result, without creating a retry approval or replaying the call. Tool `idempotency_key` is auxiliary, not a substitute for this classification.
- `stdio_sandbox` does not support elicitation; this is stated in component details/docs. In-process promise waiting is not used (non-persistent, lost on restart).

### 2.3 Policy and UI

- MCP component configuration includes elicitation policy: `deny` (default fail-closed on elicitation) or `approval_gated` (pending user approval; default for supported clients as configured). Policy is edited in the Settings Plugins page MCP component detail/editor, validated by the plugin/component route and audited.
- The ephemeral slip/ChatStream and RequestDetailDialog render elicitation cards: server attribution, message, schema-driven fields, approve/decline/cancel actions. External text/fields follow untrusted-content escaping; approved values are not echoed to logs or conversation history.
- `main.ts` injects the real `elicitationDecision` with run/thread context; run-worker resume path and approval decision route connect end to end.

## 3. Consequences

- Elicitation is durable across restarts and never blocks a worker process waiting for a human.
- Non-idempotent MCP tools fail closed instead of risking duplicate side effects; users see an explicit unsupported-retry result.
- Secrets/field content stay out of logs/model prompts; the approval card is the only input surface.

## 4. Tests

- Manager callbacks: accept/decline/cancel, deny policy, missing handler fail-closed, schema projection/redaction, policy validation/audit.
- Approval flow: card generation, decide with content, suspend/resume, one-time consumption, changed question re-approval, restart recovery.
- Non-idempotent tool rejection (no retry, no approval replay); `stdio_sandbox` explicit unsupported path.
- UI tests for ephemeral slip + ledger detail, schema field rendering, approve/decline/cancel, i18n/accessibility and desktop/mobile screenshots.
