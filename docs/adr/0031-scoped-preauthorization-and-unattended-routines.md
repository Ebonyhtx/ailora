# ADR-0031 · Scoped Preauthorization & Unattended Routine Permissions

- **Status**: Accepted (2026-12-15)
- **Amended by**: ADR-0083 (routine scopes now become typed `autonomy_grants` from server-generated `routine_setup`/approval offers; non-payment `approval_preapprovals` retired)
- **Domains**: Approval / Interaction / Orchestrator / Worker / Web UI / Protocol / DB
- **Related**: ADR-0005, ADR-0023, ADR-0029, ADR-0030
- **Schema changes**: Migration `0011_scoped_preapprovals.sql` adds `routine_id`, `max_actions`, `used_count` to `approval_preapprovals` and admits `routine_setup` cards in `interaction_cards`. Follow-up migration `0013_watch_routine_links.sql` adds `routines.goal_id` and `runs.routine_id` / `runs.goal_id` (FKs `ON DELETE SET NULL`) with backfill for legacy goal/config/idempotency links.

## Context

`RoutineConfig.permission_mode` (`auto` / `ask`) was stored, editable, and shown in the UI, but it had no runtime effect:

1. Creating a scheduled agent task always inserted the routine immediately; users had no out-of-band moment to choose whether an autonomous task may run quietly or ask first.
2. An unattended worker that hit an approval boundary (for example `web_fetch` under the `ask` policy, a browser action under connector policy `ask`, or a high-risk MCP tool) received an error-looking tool result and either failed or looped instead of suspending cleanly. `waiting_approval` runs had no durable resume path from the authenticated decision endpoint.
3. `approval_preapprovals` only supported short-lived payment range grants; there was no revocable, action-capped, routine-bound grant that could let a user-approved scheduled task proceed automatically for the same narrow scope on future runs.
4. Approval slips and the authenticated decision endpoint could not express “allow this scope from now on”, and the web client sent `approved`/`denied` without a device id while the protocol schema expected `approve`/`deny` plus `decided_by_device_id`, making the out-of-band route unusable from the UI.

## Decision

### 1. Creation-time consent slip for autonomous scheduled tasks

- `manage_commitment` creates reminders synchronously as before. When it is asked to create a `kind="agent"` task in `permission_mode="auto"`, it does not insert the routine yet. It persists a `routine_setup` card in the thread (including `track_in_watch`, `goal_title`, `goal_subtitle` draft fields) and returns `pending_authorization: true` with the card/message ids plus `will_create_goal` / `pending_goal` preview, so the model cannot truthfully claim the schedule or Watch goal exists until the user decides.
- The card is a fixed-frame ephemeral slip with three choices: **允许并创建** (`allow_auto`), **只创建，每次先问我** (`ask_first`), and **取消** (`cancel`). Decision is accepted only by the authenticated `POST /api/routines/setup/:cardId/decide` endpoint; chat text or model output is never parsed as consent. Inside one `BEGIN IMMEDIATE` transaction the endpoint re-checks the pending card, creates the routine (with `permission_mode` `auto` or `ask`), links an explicitly supplied Watch goal or materializes/reuses the drafted Watch goal for tracked recurring agent work, resolves the card/message, and emits event logs. Cancelling creates neither routine nor goal; calling it twice returns `ERR_CONFLICT`.
- Plain reminders and one-shot commitments never auto-create Watch goals; recurring `kind="agent"` commitments do not auto-create a Watch goal by default (`track_in_watch=false`; amended by ADR-0067), while an explicit `track_in_watch=true` creates or reuses a same-thread active goal and never duplicates an existing same-title goal.
- `permission_mode="ask"` creations remain synchronous and create an ask-first routine with no extra card; tracked recurring agent tasks create/link their Watch goal atomically in the same transaction.

### 2. Routine-bound scoped pre-approvals

- `approval_preapprovals` gains `routine_id`, `max_actions`, `used_count` (migration 0011). A routine-bound pre-approval is bound to one routine id plus the exact existing tuple `{connector, destination, use_case}`; wildcard destinations remain rejected.
- Non-payment grants last at most 30 days, default to 200 actions when bound to a routine, and may be revoked at any time. Consumption happens inside `BEGIN IMMEDIATE`: the matching row is re-checked for revocation, expiry, and remaining action count, incremented atomically, and audited as `preapproval.consumed`.
- **Non-delegable safety red lines**: pre-approvals bound to a routine are rejected for payments/purchases, irreversible deletes/destroys/truncation, and external sends/messages/email/publish actions. Payments keep the existing `<=15 min` range pre-approval plus a fresh per-action `once` confirmation. Connector `deny` policies still block before any grant is considered.
- A runtime slip on a routine approval offers **这一次准行** (once), **以后同范围都准许** (approve + `remember_for_routine: true`), and **先不了** (deny). `remember_for_routine` is accepted only from the authenticated decision endpoint for an approved non-high-risk routine run, creates (or reuses) the exact routine-scoped pre-approval, and is rejected for non-routine runs, high-risk approvals, and non-delegable use cases. (Amended by ADR-0037: only explicit read-only allowlisted capability scopes can become standing grants or routine pre-approvals.)

### 3. Central fail-closed authorization & worker suspend/resume

- `approval/authorize.ts` adds `ActionAuthorizer`, used by host HTTP connector, browser session manager (`BrowserSessionManager`), MCP manager, and worker web/approval paths. Resolution order:
  1. explicit `approval_id` → `verifyAndConsumeGrant` (single-use consumption for `once`);
  2. an already-approved grant for the exact run tuple → consumed automatically when a suspended worker resumes;
  3. only for a run carrying `routine_id` with `permission_mode="auto"`, a matching routine pre-approval is consumed atomically;
  4. otherwise fail closed with `ERR_APPROVAL_REQUIRED` carrying a structured `approval_request` (connector, destination, use_case, impact summary, risk tier, allowed scopes).
- `permission_mode="ask"` routines never consume pre-approvals; they always suspend for a fresh decision.
- Built-in worker tools catch `ERR_APPROVAL_REQUIRED`, record a pending approval request in session state, and block subsequent tool executions in the same model step. The built-in agent returns `status: "interrupted"` with the approval request; `BuiltInRunWorker` creates a pending `approvals` row, emits an inline approval card message (`kind: "approval"`), saves a checkpoint, and transitions the run to `awaiting_approval`.
- `POST /api/approvals/:id/decide` (authenticated, body accepts `approve`/`deny` or legacy `approved`/`denied`, injects the session device id when omitted) transitions an `awaiting_approval` run back to `running` with `lease_owner = 'resume_pending'` on approval (or `cancelled` on denial), optionally creates the remembered pre-approval, updates the card message status, flushes events, and invokes the resume drain hook. Approval/expiry/revocation paths sync the inline card status so stale slips do not reappear. Resumed workers receive an `<approval_note>` listing approved tuples.
- `approval_policy_v1` remains `{ web_fetch: auto|ask, external_message: always_ask, payment_and_delete: always_once }`; the two red-line fields remain fixed and non-togglable.

### 4. Settings ledger (view/revoke only)

- Settings → `权限与凭据` shows an `自动执行授权` card only when active routine-scoped pre-approvals exist. Each row shows the human-readable action/destination, used/total action count, expiry date, and a single `收回` action. Ordinary runs without pre-approvals see no new card or entry; no new Settings tab or permission editor is introduced.
- Creation and runtime cards use the existing `.ephemeral-slip` shell and calm copy; chat remains the place where a user grants or denies, while Settings is only the ledger for viewing and revoking remembered grants.

## Consequences

- Unattended scheduled tasks can be created with explicit creation-time consent, pause safely for any new out-of-scope action, and once approved for a scope continue automatically within a bounded, revocable 30-day/200-action grant.
- Approval decisions remain out-of-band; a model cannot self-authorize by text, and payments, deletes, and external sends cannot be delegated to a routine grant.
- Runs interrupted for approval resume durably from the saved loop/step state and tool transcript; idempotency keys still guard repeated side effects.
- New tests cover creation-card deferral and endpoint decisions, atomic pre-approval consumption/caps/revocation/non-delegable rejection, worker suspension + inline approval card emission + resume, automatic reuse on the next scheduled run, and card/ledger UI wiring.
