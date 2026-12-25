# ADR-0090: Phase 1B Chat Recovery, Run Controls, Approval Revision & Encrypted Backup UX

- **Status**: Accepted and implemented (2026-12-26)
- **Area**: Interaction Routes / Web UI / Outbox / Copy / Backup / Docs
- **Related**: ADR-0069, ADR-0070, ADR-0081, ADR-0083, ADR-0085, ADR-0089

## Context

Phase 1B addresses six core user-facing reliability and control defects across the chat desk, slips, footprint detail dialog, and Settings:

1. **Draft & attachment loss on send error**: `sendMessageText` cleared composer text, staged attachments, context refs, and quotes before `POST /api/threads/:id/messages` succeeded, discarding user input on non-network HTTP errors, and `.chat-system-error` offered no clickable Retry control.
2. **Offline queue payload loss & stuck `待送达` entries**: Offline queue persistence dropped attachments/refs/quotes, left permanent 4xx entries stuck in IndexedDB with no `retry()`/`remove()` actions, and never surfaced degraded/offline connection state cleanly.
3. **Destructive payment reconfirm `改一下` & desktop browser `收起` trap**: Clicking `改一下` on a payment reconfirm slip called `POST /api/approvals/:id/decide` with `decision: 'denied'`, cancelling the entire run instead of steering the worker to adjust. Dismissing a `browser_session` slip on desktop hid the session with no desktop recovery handle.
4. **Unreachable runtime run controls**: Server endpoints `/api/runs/:id/pause`, `/api/runs/:id/resume` (`resume` / `redo` / `additional_budget_usd`), and `/api/runs/:id/steer` existed but were unwired in the web UI, and `GET /api/runs` / `GET /api/runs/:id` did not expose `paused_reason` or `spent_cost_usd`.
5. **Dead `DecisionPortSection` in Settings → `模型`**: `createDecisionPort` has no production runtime caller (ADR-0070 §2.2), violating `docs/core/05-ui-ux.md` §5.3 ("only editable, runtime-backed controls are shown").
6. **Raw SQLite table names in restore precheck & unwired encrypted backups**: Restore dry-run rendered raw table names (`library_items`, `thread_episodes`, etc.), and existing server encrypted export/restore (`POST /api/backup/export` with `format: 'encrypted'`, `POST /api/backup/restore`) had no frontend UI.

## Decision

1. **`POST /api/approvals/:id/decide` (`decision: 'changes_requested'`)**:
   - Extend `ApprovalDecideRouteSchema` to accept `decision: 'changes_requested'` with optional `comment` (`max 4000`).
   - Reject `remember_offer_id` / legacy remember flags when `normalizedDecision !== 'approve'`, and reject `comment` on non-`changes_requested` decisions.
   - Persist `approvals.status = 'denied'` via `ApprovalGate.decideApproval(..., { decision: 'deny' })` so the superseded spend approval/fingerprint can never be consumed (zero DB schema change).
   - Record audit action `approval.changes_requested` (logging `has_comment`, never raw comment text).
   - When the linked run is `awaiting_approval` or `interrupted`, atomically transition it back to `running` (`reason: 'approval_changes_requested'`, `nextStep: 'resume_worker'`), enqueue a steer signal (`via: 'approval_changes_requested'`), increment `human_changes_requested`, emit `working` progress, and wake the worker drain.
2. **`GET /api/runs` and `GET /api/runs/:id` read-only projections**:
   - Expose `paused_reason` (`getTaskPausedReason(db, rootRunId)`) on both endpoints, and `spent_cost_usd` (sum of `model_usage.cost_usd` across the run subtree and its linked verifier runs) on `GET /api/runs/:id` so budget-checkpoint resume controls are deterministic.
3. **Web client recovery, outbox, controls & encrypted backup**:
   - Preserve and restore composer draft/attachments/refs/quote on non-network HTTP errors; forward `quote` in `PendingSendMirror` replay; add a 44px Retry control to `.chat-system-error` and `再次编辑` on user bubbles.
   - Preserve full payloads (`attachments`, `attachment_meta`, `refs`, `quote`, `content_json`) in the offline queue; add `remove()`/`retry()` on `OutboxQueue` and `WebOutboxService`; render honest failed-sync recovery controls and a quiet debounced offline/reconnecting status strip above the composer.
   - Keep active desktop browser sessions reachable via a collapsed 1-line slip chip and an active-browser strip inside `足迹` (preserving the 3-tab desktop Companion Panel invariant).
   - Wire Pause, Resume, Redo, L2 Steer, and Budget Extension controls in `FootprintDetailDialog`, distinguish `paused` runs in `ActiveRunsBoard`, and add `/pause`, `/resume`, `/redo`, `/steer` to `ComposerDock`.
   - Retire `DecisionPortSection` from Settings → `模型` until a real runtime consumer ships (dormant backend storage APIs remain untouched for server contract tests).
   - Map all 28 backup restore count keys to localized plain-language labels with a safe fallback, and wire encrypted backup export & passphrase restore UI with accessible validation and immediate passphrase clearing.

## Consequences

- Zero database migrations are required; `approvals.status` remains constrained to `('pending', 'approved', 'denied', 'expired')`.
- Users never lose drafted text, attachments, or offline queued media, can steer or recover paused/interrupted/budget-capped runs directly from the UI, can request payment changes without killing the run, and can export/restore passphrase-encrypted backups without seeing raw SQLite internals.
