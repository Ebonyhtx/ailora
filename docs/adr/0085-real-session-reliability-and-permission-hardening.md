# ADR-0085: Real-Session Reliability & Permission Hardening

- **Status**: Accepted and implemented (2026-12-25); **amended by ADR-0087 (2026-12-25)** — §2 response-header timeout default raised from 90,000 ms to 300,000 ms (60,000 ms for embeddings) with a 300,000 ms stream-idle chunk timeout, optional provider/model overrides, and secret-free stage telemetry
- **Date**: 2026-12-25
- **Domains**: Protocol / LLM / Approval / Capabilities / Orchestrator / Interaction / Web UI / Copy / Backup / Docs / Testing
- **Amends**: ADR-0061 (direct-turn structured response and voice), ADR-0083 (scoped autonomy grants, PermissionEngine, browser/email/backup boundaries), ADR-0084 (external runtime denials and autonomy)
- **Related**: ADR-0041, ADR-0046, ADR-0050, ADR-0081

## Context

A real long conversation exposed several coupled reliability and safety gaps:

1. **Promised cards with no card.** A direct turn failed strict `MainTurnResponse` validation and entered the one correction retry. The retry ran with no tools (`maxSteps: 1`), so the model could only write prose and falsely said it had handed over a question slip. The slip only appeared on a later user message.
2. **Minutes of silence on article writing.** A provider request hung before response headers; Node/undici's default 300s headers timeout kept the worker run silent. Progress rows are only written after tool results, so the UI showed "no new progress" for minutes. The earlier hardening commit was never deployed to the live 8080 process, so this was not caused by it, but the product still lacked a bounded header wait.
3. **One app's style leaked into sibling apps.** `delegate_worker project_apps[]` appended the model-authored top-level `goal` as `Overall project request` to every app brief. A top-level summary mentioning the first app's dark palette therefore biased the other two apps toward dark designs.
4. **Meaningless recent-activity rows.** Settings `最近自己做过的事` surfaced `own_workspace_reversible`/`project` local steps as "自己在项目里处理了一步", although local preparation/checks belong only in the run footprint, not in outward autonomous actions.
5. **Smaller permission and contract residuals.** Browser click/type pre-authorization consumed a site grant/once approval even when the structured-effect guard blocked the action; `present_media` reported every duplicate `library_item_ids` entry as `conflicting`; backup restore left abandoned local `cred://email_*` secrets in the vault after rebinding; the deployed built-in-skills packaging test only inspected source strings; payment amount extraction could pick an ambiguous or smaller USD number as if it were a guarantee; and the checkpoint eyebrow duplicated "请你确认 · 请你确认".

## Decision

### 1. Direct-turn correction retry and card contract

- The single correction retry keeps main tools (`tools` + `maxSteps: 6`, same step hooks) **only when** no receipts, deferred cards, emitted blocks and no side-effect action turn exist yet. If anything already ran or was emitted, the retry stays tool-less and its instruction forbids claiming any new tool action/card, referencing only same-turn receipts.
- The direct-turn system contract and `present_question` tool description require calling the tool whenever structured choices/input should be shown (the `present_media` description retains its existing always-call contract); prose must never promise a card/slip/file/options that was not emitted by a successful same-turn tool receipt.
- Receipt invariants remain structural: no regex/sentence guessing, and a tool-backed card is still persisted only from the deferred-card callback after validation.

### 2. Provider response-header timeout *(amended by ADR-0087)*

- Provider model fetches use a response-header timeout wrapper (originally 90,000 ms; raised by ADR-0087 to default 300,000 ms for chat/reasoning and 60,000 ms for embeddings, plus a 300,000 ms stream-idle chunk timeout; optional `AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS` / `AILORA_LLM_STREAM_IDLE_TIMEOUT_MS` clamped 1,000–600,000 ms; optional provider/model config fields and runtime overrides). The header timer is cleared as soon as headers arrive and the stream-idle timer resets on every chunk so active streaming bodies are never cut off; the caller's abort signal remains linked for stream cancellation. Timeout aborts classify as retryable `ERR_LLM_TIMEOUT` (`TimeoutError`).
- Applied to OpenAI Responses/Chat, OpenAI-compatible, Anthropic, Google generative models and embedding models.

### 3. Isolated `project_apps[]` briefs

- Each `project_apps[].goal` is the app's own self-contained brief plus the raw original user message as shared context (when not already contained); the model-authored top-level `goal` is never appended to app briefs.
- `ProjectAppSpecSchema.goal`, `DelegateWorkerInputSchema.goal` and the `delegate_worker` registry/runtime descriptions state this contract so shared project direction must be repeated per app that needs it and sibling content/style must not be copied.

### 4. Plain-language activity and slip presentation

- `listPermissionActivity` omits local internal `permission.auto_allowed` entries (`kind=project` or `reason_code=own_workspace_reversible`); run footprints keep their honest audit trail. External reads, autonomous browser actions, emails, package installs and auto-passed local deliveries remain visible.
- Checkpoint eyebrow copy renders one label per kind (including `checkpointCardKindDelivery`, Chinese `请你确认交付` / English `Delivery checkpoint`) with no duplicated confirmation prefix.
- The Requests panel separates thread alerts/reminders from request records with section spacing and a subtle divider when leading groups exist. Merged browser payment amounts without a balance note are labelled as copied from page text for reference only.

### 5. Deferred site grant/approval consumption

- `PermissionEngine.evaluate` supports `defer_consumption` as a caller contract independent of capability classification: email, site and unclassified extension-tab approvals all defer; grant matching uses `findMatch` without consuming, explicit/active once approvals return `deferred: true`, and matching-approval retirement is skipped until success.
- Deferred explicit approval pre-checks reuse the approval gate's shared validation/expiry routine (`validateOnceApproval`), so not-found/pending/mismatch/expired/denied error codes, expired-status updates/card sync/audit and runner-permission binding checks match eager consumption exactly.
- `BrowserSessionManager` pre-authorizes click/type interactions, navigate/snapshot/scroll/screenshot and extension-tab interactions (including read-only ones) with deferred consumption, finalizes only after the guarded action succeeds (grant or once approval), and consumes nothing when the host guard blocks the attempt, navigation fails/is redirected to a blocked origin, the engine throws, or extension dispatch fails. `finalizeDeferredAuthorization` recomputes the capability from the request and fails closed if a grant source's capability is not grant-backed, and grant finalization retires matching active once approvals like the eager path.

### 6. `present_media`, backup restore and deployment proof

- `library_item_ids[]` presentation validation tracks block types across explicit blocks and earlier auto blocks; same type (including repeated ids or file block + same HTML item) reports `duplicate_library_presentation:<id>`, different types report `conflicting_library_presentation:<id>`, atomically.
- Backup restore plans email handles against final shared references: a same-connection row keeps its local handle/secret when every other final row referencing that handle has the same connection identity (rows rebound in this restore no longer count), while changed/new/ambiguous shared rows receive fresh handles. Post-commit deletion of pre-existing unreferenced `cred://email_*` handles goes through `options.deleteSecret`; dry-run/rollback never delete, and cleanup failures (for example `ERR_VAULT_LOCKED`) are recorded as `backup.vault_cleanup_failed` audits.
- The deployment config test transpiles `builtin-skills.ts` into a simulated deployed `dist/config` layout, copies real `docs/skills` beside `dist`, and executes `scanSystemSkillSlugs`/`readSystemSkillFile`/`SYSTEM_SKILL_SCOPES` in a child Node process with a cwd that has no `docs/skills`.

### 7. Payment hint boundary

- `extractPaymentAmountUsd` is explicitly a page-text display hint, never an authorization guarantee: it accepts only explicit USD markers (`$` not preceded by a letter, `US$`, `USD`, `美元`), prefers nearest strong total/amount-due context over subtotal when both appear, rejects negative adjustment amounts, and returns `undefined` on ambiguous USD values or whenever any non-USD currency amount appears on the page (symbol, prefix/suffix code, mixed-currency conversion) so pre-approval amount checks fail closed instead of guessing. Structured effects, payment pre-approval and a fresh high-risk once spend/payment confirmation remain the enforcement boundary.

### 8. One structured card per turn and real-E2E harness fixes

- `manage_commitment` deduplicates a second `routine_setup` slip in the same turn (not only one following a question card) and returns an explicit note that the existing card is already visible to the user; `present_question` dedupe notes use the same wording. `manage_commitment`'s contract states the routine setup slip itself is the permission-choice card, so `present_question` must not be called for that choice. Regression coverage in `interaction.test.ts` verifies repeated same-turn calls create one card, zero duplicate receipts/goals, and that a fresh turn can still create its own card.
- The real-model acceptance script passes the options argument in the correct Playwright `waitForFunction(fn, arg, options)` position, waits for runtime progress using the scenario timeout (a provider header timeout can legitimately delay run start up to ~90s), and asserts the completed-archive toggle by pattern rather than pinning a global count that unrelated scenarios can change.

## Consequences

- Real-session hangs are bounded and retryable; card promises are backed by tool execution or rejected by validation.
- Multi-app Tasks no longer inherit another app's model-written project summary; local workspace steps no longer masquerade as outward autonomous actions.
- Blocked browser attempts and failed extension dispatches can no longer burn a site scope or once approval.
- Vault handles abandoned by backup rebinding are removed only after commit and only when unreferenced.
- Payment amount display carries an explicit page-text caveat and ambiguous/non-USD amounts fail closed rather than understating the charge.
- Regression coverage lives in `agent-core.test.ts`, `llm.test.ts`, `authorizations.test.ts`, `phase2-site-effects.test.ts`, `live-workflows.test.ts`, `phase2-email.test.ts`, `deployment-config.test.ts`, `browser-hardening.test.ts`, and `checkpoints.test.tsx`.
