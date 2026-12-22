# ADR-0050: Human Checkpoints, Evidence Attachments, Spend Gate & Bounded Waiting UI

- **Status**: Accepted and implemented (2026-12-17)
- **Date**: 2026-12-17
- **Domains**: Protocol / Orchestrator / Worker / Approval / Interaction / Web UI / DB / Testing
- **Amends**: ADR-0026 (slip shell payload extension), ADR-0040 (runtime checkpoint card remains main's sole presentation exit), ADR-0041 (lifecycle/progress/handoff evidence)
- **Amended by**: ADR-0074 (opt-in local auto-pass exception for non-side-effect checkpoints; see §9)
- **Related**: ADR-0042, ADR-0047, ADR-0048, ADR-0049, ADR-0074

## Context

Some decisions cannot be made by a verifier: aesthetic direction, selecting between
directions, and willingness to spend. Workers also need a way to present evidence
(images, video, audio, documents, links, short text) to the user and wait for a durable
answer without abusing the 15-minute approval TTL. Approval cards previously lacked a
structured action summary and expired silently, while multiple waiting cards stacked in
the message stream and could hide a nearly-expiring approval behind a long-lived
checkpoint. The product rule remains: one Agent Core, main as the sole user-facing
presentation exit, no second task page or parallel confirmation UI, and payment/delete/
external-send red lines never weakened.

## Decision

1. **`awaiting_user` run state**: `RunStatusSchema` adds `awaiting_user` (`running →
   awaiting_user`; `awaiting_user → running | cancelled | interrupted`). Startup recovery
   marks `awaiting_user` runs `interrupted` while preserving pending `human_checkpoints`
   rows and cards; a pending checkpoint whose run is `awaiting_user` or an
   `interrupted` run recovered from `awaiting_user` remains decidable. All active,
   unfinished, watchdog, housekeeping-protection and steering status lists include
   `awaiting_user`; `ThreadProgressCoordinator` maps checkpoint waits to `awaiting_user`
   (`checkpoint_required`) and resume/cancel back to `working`/`idle`.

2. **Checkpoint protocol and persistence**: `packages/protocol/src/checkpoints.ts` defines
   closed `CheckpointKindSchema` (`plan|direction|aesthetic|spend|delivery|custom`),
   `CheckpointEvidenceRefSchema` (bounded kinds `file|image|video|audio|pdf|document|link|
   text`, `<=12` items, text `<=2000` chars), `CheckpointSpendSchema`,
   `HumanCheckpointRequestSchema`, `HumanCheckpointRecordSchema` and strict
   `CheckpointDecisionRequestSchema` (`approved|changes_requested|rejected`, comment
   `<=4000`). Migration `0024_runs_awaiting_user_and_route.sql` rebuilds `runs` FK-off
   with `awaiting_user`, the reserved `human_checkpoint` route/`R-HUMAN-01` and
   `2026-12-17.v1` route-mapping values, and `route_human_checkpoint_required` /
   `route_human_checkpoint_reasons_json` columns. Migration
   `0025_human_checkpoints.sql` adds `human_checkpoints` (id, run/thread/card-message
   links, optional `checkpoint_key`, kind/title/prompt/evidence/allow_comment, status,
   decision fields, `consumed_at`, `spend_json`, `spend_fingerprint`,
   `linked_approval_id`, `injected_at`, timestamps; no `expires_at`). Cards are stored as
   `messages` with `role='card'` and payload `kind='checkpoint'`; checkpoints do not use
   `interaction_cards` (closed card-kind CHECK unchanged).

3. **Evidence protocol**: the worker supplies `path_ref` only inside `tasks/<run-id>/` or
   short `text`/link/title data; the server validates and normalizes every reference,
   rejects path traversal, missing files, cross-run library ids and sensitive-looking
   text, publishes file/media evidence through the existing run-scoped desk bridge
   (`library_items.source_run_id=run.id`, idempotent by source path/content hash), and
   probes mime/bytes/dimensions/duration server-side instead of trusting worker metadata.
   Evidence is untrusted display data (never injected into system prompts). Media/doc
   previews reuse existing `/api/library/:id/raw|preview` endpoints through lazy web
   components; missing/moved evidence renders an explicit "证据已失效，无法预览" state.
   Housekeeping skips workspaces/library items of runs with pending checkpoints.

4. **Worker tool and suspension**: `request_human_checkpoint` is a worker-profile-only
   tool (profile counts stay server-authoritative in `TOOL_REGISTRY`). In a worker loop
   the tool validates input/evidence, records `state.pendingCheckpoint` and returns
   `{ok:false, awaiting_checkpoint:true}`; subsequent tool calls in that turn are skipped.
   When the loop ends with a pending checkpoint the runtime writes the `human_checkpoints`
   row, card message, structured blocked handoff (`status:'blocked_needs_user'`,
   `failure_class:'needs_user_decision'`) and `run_checkpoints` state
   (`awaiting:'checkpoint'`) inside one transaction, transitions the run to
   `awaiting_user`, emits `awaiting_user`/`checkpoint_required`, and never emits worker
   prose as user copy. Non-root workers or non-worker roles fail closed without creating
   cards (legacy/defensive compatibility).

5. **Out-of-band decision and resume**: a dedicated interaction module exposes
   `POST /api/checkpoints/:id/decide` (same session authentication as approvals; decisions
   are never parsed from chat text/tool output) plus checkpoint reads merged into
   `GET /api/requests` and `GET /api/runs/:id`. In one transaction it verifies a pending
   checkpoint whose run is `awaiting_user` (or recovered `interrupted`), rejects
   duplicates with `409`, updates row/message card/event/audit, and:
   - `approved`: records decision, resumes run to `running` with lease/recovery state,
     injects the decision as a per-turn suffix `<human_checkpoint_decision>` (and durable
     steer when useful), emits `working` progress;
   - `changes_requested`: same resume path, injecting the user's comment as an
     instruction/steer (`请按更高质量调整` when empty); the worker may request a new row
     with the same `checkpoint_key`;
   - `rejected`: marks rejected, transitions the run to `cancelled`, emits terminal idle
     progress, calls no model and emits no extra user bubble.
   `approved`/`changes_requested` decisions are injected once via `injected_at`;
   decisions are idempotent-safe (duplicate `409`) and audited. Run stop/cancel cancels
   pending checkpoints and hides cards. `steer_worker`/run control accepts
   `awaiting_user` for cancel visibility; `resume` does not replace checkpoint decisions.

6. **Runtime spend hard gate (D10)**: `ActionAuthorizer.authorize()` (and the browser
   broker payment path) recognizes detectable payment/purchase/checkout/spend actions by
   explicit metadata or the existing payment/purchase/checkout use-case patterns — never
   by guessing natural language or intercepting ordinary web access. A spend-checkpoint
   validator injected from the interaction/orchestrator layer checks for an approved,
   unconsumed spend checkpoint on the same run whose server-computed fingerprint matches
   amount, currency, target/merchant and quote reference. Missing/mismatched/unapproved
   checkpoints throw `ERR_HUMAN_CHECKPOINT_REQUIRED` with a structured checkpoint request
   before any action executes; the worker suspends through the same checkpoint path. On
   retry, a matching approved checkpoint is consumed once (`consumed_at`) only when the
   action proceeds. **The payment red line is unchanged**: even after a spend checkpoint
   approves, payment still requires an explicit high-risk `once` approval; standing,
   routine, capability and browser-session grants can never substitute for a payment
   approval or a spend checkpoint. Delete/send remain approval-only (no extra checkpoint).

7. **Merged spend + payment card (D12)**: when the same expense needs both a spend
   checkpoint and a payment approval and the runtime-known facts agree (same run, same
   target/merchant, amount and currency, and quote/limit when present), the runtime emits
   one merged card with checkpoint context/evidence/cap plus payment facts (target, amount,
   currency, high risk, `once`, 15-minute TTL) and buttons `确认并支付` / `改一下` /
   `先停下`. One authenticated decision transaction approves the spend checkpoint
   (binding `spend_fingerprint`), creates and approves a high-risk `once` payment approval
   bound via `checkpoints.linked_approval_id` / `approvals.checkpoint_id` and
   `approvals.spend_fingerprint`, with two audit rows sharing the same device id, and
   resumes the run. At retry the authorizer validates both records (same run/fingerprint,
   approved/unconsumed, payment `expires_at > now`, `scope='once'`, `risk_tier='high'`)
   and consumes the spend checkpoint plus payment approval atomically enough that an
   action runs once. Any amount/currency/target/quote change invalidates the old binding
   and requires a fresh merged card; a spend checkpoint without concrete amount/target or
   an unrelated pending payment approval does not merge (two separate gates still
   required). If the payment approval expires while the spend checkpoint remains approved
   and unconsumed, the endpoint returns a recognizable `ERR_PAYMENT_APPROVAL_EXPIRED` with
   checkpoint id/fingerprint and the runtime reissues only a fresh 15-minute payment
   confirmation bound to the same checkpoint/fingerprint (`approval.reissued` /
   `checkpoint.payment_reconfirmed` audit); if the run is terminal the card shows ended and
   reissue is disabled. Spend-only approval without payment approval and payment approval
   without spend checkpoint are both rejected.

8. **Approval expiry, reissue, dismiss & queueing (D4/D11)**:
   - approvals keep the 15-minute TTL; `expireStaleApprovals` marks them expired and syncs
     cards/events. Migration `0027_approvals_reissue_dismiss_and_bindings.sql` adds
     `approvals.checkpoint_id`, `spend_fingerprint`, `dismissed_at`,
     `dismissed_by_device_id`, `reissued_from_approval_id`.
   - `POST /api/approvals/:id/reissue` creates a fresh pending row/card/event with a new
     15-minute TTL for an expired approval whose run still waits (pending in
     `awaiting_approval`), updates run checkpoint state, preserves the old expired row in
     the ledger, and refuses terminal/finished runs. `POST /api/approvals/:id/dismiss`
     persists dismissed fields, emits `approval.dismissed` + audit, leaves the approval
     `expired` (never approved/denied, no grant consumed), leaves the run status
     untouched, and removes the card from the waiting queue persistently (idempotent);
     dismissed approvals stay visible in the ledger/footprint with reissue still
     available when the run still waits.
   - the message stream renders **one** waiting card at a time: expiry-first ordering
     (pending approvals with earliest `expires_at` first; no-expiry checkpoints by
     `created_at`), remaining count strip, and automatic next-card progression after a
     decision/expiry/dismiss (a card is not silently skipped while pending/expired-undecided).
     If a checkpoint card is open and an approval is within 2 minutes of expiry, the card
     is not stolen and the queue strip highlights a one-click switch; if it expires it
     becomes a quiet "已过期" card with reissue/dismiss offered. The same ordering helper
     is shared with the active-run board.

9. **Long-pending visibility (D2)**: checkpoints never expire or auto-approve. Amended by ADR-0074: when the user opts into `ui_prefs_v1.auto_approve_local_checkpoints` (default off), only local non-external-commitment `plan`/`aesthetic`/`delivery` checkpoints without a prior non-cancelled human decision may auto-pass with honest `audit_logs`; pure auto passes record `not_applicable` evidence while mixed manual + auto runs preserve real approved checkpoint refs and `passed` evidence. `spend`, `direction`, `custom`, external commitments, `approval/` actions, and choices still never auto-pass. The
   waiting card, request ledger and in-progress board show waiting duration; after 24
   hours they show a quiet "已等待 N 天" hint (non-modal, never auto-closes), pending rows
   survive restarts, and any future gentle reminder must use the existing main/Attention
   Gate exit with quiet-hours/daily-budget limits — no second persona, no new notification
   channel, no automatic pass/reject. Existing run stop/cancel remains the explicit way to
   abandon waiting.

10. **UI placement and presentation**: checkpoint cards reuse the fixed `.ephemeral-slip
    .slip-card` shell (header/scroll body/fixed footer) with evidence grid, preview modal
    (no autoplay), comment input for `改一下`, second confirmation for `先停下`, disabled
    in-flight buttons, optimistic removal only after server success and reload on failure.
    Approvals render a server-projected structured action summary/risk reason/TTL instead
    of frontend keyword classification (legacy cards keep a fallback). `请示` ledger merges
    checkpoint entries (`source_kind:'checkpoint'`) and `RequestDetailDialog` supports
    checkpoint evidence + direct decision; `FootprintDetailDialog` shows request
    checkpoints/history and direct decisions using the same API. All new copy enters
    `i18n.ts` (zh/en); large attachment/card/board components load as lazy chunks within
    the raised 300 KiB initial JS budget.

## Alternatives Considered

- **Reuse `awaiting_approval` with a flag**: pollutes approval TTL/semantics and the
  ledger; rejected in favor of explicit `awaiting_user`.
- **Auto-expire checkpoints**: "silence is not consent" is a hard rule; rejected.
- **Let the model/verifier judge aesthetics or spend**: subjective and non-machine-
  decidable; rejected (see ADR-0051). Only structured fields/artifact kinds route to
  human review.
- **Merge spend checkpoint and payment approval into one permission**: explicitly
  rejected; both gates stay required and auditable, merging only reduces the number of
  prompts for the same facts and does not weaken payment red lines.
- **Keep approval expiry silent**: rejected; expired approvals stay visible with reissue
  and dismiss semantics.

## Consequences

- Workers can pause indefinitely at human-judgment points, present evidence, and resume
  with comments while keeping main as the sole conversational voice.
- Spending actions are impossible without an approved matching human checkpoint and a
  separate fresh payment approval; every merged or reissued decision is auditable.
- Approval/checkpoint queues no longer hide expiring approvals or rot as zombie waits.
- Regression coverage is required across protocol/DB migrations, worker suspension and
  resume, spend gate and D12 merge/expiry paths, D2/D4/D11 UI queue semantics, evidence
  lifecycle, request/footprint sync, and the four frozen agent-boundary E2E invariants.
