# ADR-0061 · Direct-Turn and Acceptance Presentation Voice

- **Status**: Accepted (2026-12-18); implemented 2026-12-18 (Phase 3.1)
- **Scope**: Interaction / Orchestrator / Protocol / Web UI / Docs / Testing
- **Related**: ADR-0037 (no backend jargon/leaks), ADR-0039 (receipts/audience), ADR-0040/0041/0047 (main sole presentation exit), ADR-0042 (acceptance pipeline), ADR-0060

## 1. Context

The main agent is the sole user-facing conversational voice, but runtime-generated fixed sentences still enter the main message stream:

- `receipt-invariants.ts` renders `SAFE_SUMMARY_COPY` confirmations; `main-turn-router.ts` passes every receipt in the ledger to `formatFinalTurnReply`, so unreferenced failed actions are stitched into the reply and produce fixed failure/success pairs;
- invalid/empty structured replies fall back to `buildSafeTurnFallback` fixed prose;
- `acceptance-presentation.ts` and `acceptance-pipeline.ts` contain separate fixed fallbacks on model failure/invalid output;
- control branches (`/stop`, `/spark`, no-model paths) also emit runtime fixed prose.

These backend utterances are not the main model speaking and violate the sole-presentation-exit rule. The user also requires error states not appear as assistant bubbles while `/stop` is an explicit system-state exception.

## 2. Decision

### 2.1 Receipts are facts for the model, not prose for the user

- Keep `ActionReceipt` persistence, `action_claims` receipt-reference validation (cannot claim an unexecuted/unowned/non-ok action), one structured retry and audit.
- Delete runtime rendering of `SAFE_SUMMARY_COPY` as message content, `formatFinalTurnReply` user-visible concatenation, and `buildSafeTurnFallback` fixed prose from the message path. Tool-error paths must return structured failure facts visible to the model (not merely record a receipt and re-throw an opaque error); never fabricate `ok`.
- Main model receives the tool outcome/receipt and writes the success/failure/awaiting-user wording naturally. If a tool failed, the model sees the failure and can explain/retry another way.
- Update `AILORA_DIRECT_TURN_RESPONSE_CONTRACT`, `self-handbook.ts` (version bump), and docs: reply truthfully from actual tool results; failed/awaiting actions must not be described as completed; no fabricated actions. Keep the known limitation that free-text claim checking is prompt-level plus structured `action_claims`, not a sentence-regex validator.

### 2.2 Error fallback = structured error state (no assistant bubble)

- After one structured correction retry, if output is still malformed/forged or the model call fails, **do not write any assistant message row**. Return a structured error state/retryable status to the frontend (defined in protocol/sync and rendered as a non-message error state with retry affordance). Preserve audit/trace.
- This is option A: no system-prose assistant bubble and no fixed fallback sentence.
- Acceptance presentation follows the same rule: when the main presentation model is unavailable/invalid/blocked by the leak guard, retry when appropriate, then record a structured failure state and enter `needs_attention` progress state without writing an Ailora bubble. Delete the duplicate fixed fallback prose in `acceptance-presentation.ts` and `acceptance-pipeline.ts`; `postRunReplyToThread` only receives real main-model text. The run result/error remains inspectable in footprint/status, and presentation can be retried when the model is available.

### 2.3 Allowed deterministic content and exceptions

- Cards and deterministic structured content remain allowed because they are not conversational bubbles: approval slips, checkpoint cards, question slips, `delivery_group` blocks, explicit reminders, and elicitation forms.
- `/stop` acknowledgement is a **system state** exception rendered outside the Ailora message bubble (control status/notice), documented in protocol/UI. `/spark` fixed acknowledgement is removed with the Phase 2 sparks cleanup; other control branches follow the same system-state vs model-speech split.
- Streaming behavior: pure chat may stream `reply_text` zero-buffer; action turns buffer structured output until tool results and receipt validation complete as before, except no runtime confirmation sentence is appended.

## 3. Consequences

- All conversational sentences in the main stream come from the main model; the runtime only persists receipts/audit and error states.
- Failures are still visible via error states/retry and inspectable run status; UX copy must be clear without masquerading as Ailora's voice.
- Removing duplicate fallback helpers deletes meaningful code paths; tests and fixtures asserting old fixed sentences are updated.

## 4. Tests

- `agent-core.test.ts`, `llm.test.ts`, `protocol.test.ts`, `interaction.test.ts`, `phase2-acceptance.test.ts`, `plan-delivery.test.ts`, `e2e-phase2-invariants.mjs`: receipt contract, failed tool fact visible to model, forged/unbacked claim retry, error state with no assistant row, acceptance failure state without fixed prose.
- `web.test.tsx`: error state/retry rendering outside bubbles; `/stop` system-state notice; no fixed confirmation sentence from runtime.
- `evals/local-harness.mjs` `action_receipt_contract` updated (no `runtime_confirmation` assertion).
- Real-agent E2E: success/failure paths express outcomes in model language; no fixed failure/success pair; A05 screenshot regression.
