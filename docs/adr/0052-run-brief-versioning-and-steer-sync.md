# ADR-0052 · Run Brief Versioning & Steer Acceptance Sync

- **Status**: Accepted and implemented (2026-12-17)
- **Scope**: Orchestrator / Worker / Interaction / DB / Protocol / Web UI / Testing
- **Amends**: ADR-0041 (structured brief, route decision and handoff brief), ADR-0042 (acceptance gate uses latest brief), ADR-0050 (steer/resume semantics), ADR-0051 (human routing fields in revisions)
- **Related**: ADR-0035 (steer_worker control), ADR-0047 (two-layer roles)

## 1. Problem

`runs.acceptance_criteria_json`, `runs.verification_brief_json` and the derived route were
frozen at dispatch. `steer_worker` (and `POST /api/runs/:id/steer`) could send mid-flight text
instructions but could not update the acceptance criteria, structured brief or route, so
acceptance kept judging the old brief and workers had no visible acknowledgement of new
requirements. A worker could finish against a superseded brief, and there was no durable
history of what changed or which version it acknowledged.

## 2. Decision

### 2.1 Durable brief versions

Migration `0028_run_brief_revisions.sql` adds `runs.brief_version INTEGER NOT NULL DEFAULT 1`
and an immutable `run_brief_revisions` table:

- `id`, `run_id` (FK CASCADE), `version` (`>= 1`, `UNIQUE(run_id, version)`), `brief_json`,
  `acceptance_criteria_json`, the full effective route snapshot (`verification_route`,
  `route_rule_id`, `route_artifact_kind`, `route_criterion_check_ids_json`,
  `route_reason_codes_json`, `route_mapping_version`, `route_human_checkpoint_required`,
  `route_human_checkpoint_reasons_json`), `cause ('initial'|'steer'|'override')`,
  `created_by`, `created_at`, `acked_at`, `ack_note`.
- Existing Runs backfill as version `1` cause `initial`; every new Run inserts its initial
  revision inside the same `BEGIN IMMEDIATE` transaction as `spawnRun`.
- Revision rows are append-only snapshots: changes create version `N+1`; old rows are never
  rewritten except `acked_at`/`ack_note` for the matching version.

### 2.2 Server-only brief updates and no silent downgrade

`orchestrator/brief-revisions.ts` exports `updateRunBrief(input)`:

- Runs inside one `BEGIN IMMEDIATE` transaction (concurrent revisions serialize on
  `runs.brief_version`, unique `(run_id, version)`); unknown Runs and hidden verifier Runs
  raise `ERR_NOT_FOUND`; terminal Runs (`completed|failed|cancelled|escalated`) raise
  `ERR_CONFLICT`; allowed states are `queued|running|awaiting_approval|awaiting_user|paused|interrupted`.
- Applies optional `acceptance_criteria` and/or `verification_brief` (structured brief full
  snapshot; omitted fields keep the previous snapshot), re-derives the route with
  `deriveRouteDecision` from the latest criteria + brief, and updates
  `runs.acceptance_criteria_json`/`verification_brief_json`/route columns and `brief_version`.
- **No silent downgrade**: `combineNoDowngradeRoutes(previous, derived)` preserves every
  stricter requirement from the previous route (external commitment, verifier,
  `check_only` manifest, or human checkpoint flag/reasons). A pure `human_checkpoint` route
  cannot drop an existing verifier requirement; adding semantic criteria to a human route
  becomes `check_plus_verifier` with `human_checkpoint_required=true`; dropping human
  criteria keeps the human gate fail-closed. When requirements from the previous version are
  retained, `route_downgrade_prevented=true` is recorded in the audit/event metadata. Genuine
  upgrades (e.g. `check_only → human_checkpoint` or `check_only → check_plus_verifier`) are
  persisted normally.
- Every steer creates a new unacknowledged snapshot (plain instruction-only steer snapshots
  current criteria/brief and bumps the version). If an instruction is supplied, a durable
  `router_signals` row `worker.steer` is enqueued in the same transaction with payload
  `{ run_id, action:'steer', instruction, brief_version: N }`. Enqueueing never auto-resumes
  `awaiting_approval`/`awaiting_user`/`paused`/`interrupted` Runs; the pending signal and
  latest revision are injected when the Run resumes.
- Appends an event `run.updated` (`phase: 'brief_updated'`) plus `audit_logs`
  `run.brief_updated` (and the caller's `worker.steer` audit with `brief_version`/`signal_id`).

### 2.3 Entry points

- `steer_worker` (`packages/protocol/src/tool-registry.ts` + `interaction/tools.ts`) and
  `POST /api/runs/:id/steer` accept optional `acceptance_criteria` (max 24 × 500 chars) and
  `verification_brief` (`VerificationBriefSchema`, shared as `SteerBriefFieldsSchema`).
  Brief fields are valid only with `action: 'steer'`; a steer requires an instruction or at
  least one brief field. The tool/API response returns `brief_version`, `acknowledged: false`,
  `pending: true`, `verification_route`/`route_rule_id` and optional
  `route_downgrade_prevented`, so `main` never assumes the new constraints are already in
  effect.
- Worker execution receives the current `briefVersion` in `WorkerTaskSpec` /
  `WorkerExecutionContext`; `built-in-sops` re-reads the latest criteria/version for each
  attempt.

### 2.4 Worker acknowledgement and latest-brief acceptance

- The built-in worker keeps `run_context` key `brief_version_acked` (`brief_version_acked`,
  `ack_note`, `acked_at`). A fresh context built from the latest spec acknowledges the latest
  version at start; a persisted/resumed context detects `runs.brief_version > acked`.
- At the start of each ReAct round, if a newer revision is pending, the worker injects
  `<brief_revision version="N">…</brief_revision>` (criteria, human judgment criteria,
  human checkpoints, structured flags, external commitment, route) into the next-round
  context, writes the ack state, updates `run_brief_revisions.acked_at`/`ack_note`, appends
  event types `brief.acked` and `run.updated` (`phase: 'brief_acked'`), and records a visible
  `worker.brief` step row. `ack_note` records receipt, whether the current step is affected,
  and whether rollback is required.
- The `finish` tool rejects with a clear error while a revision `> 1` is unacknowledged
  (checked before side effects and again before accepting finish), and natural-text
  completion is suppressed while a revision is pending, so a Run cannot complete on an
  unacknowledged newer brief when the worker could inject it.
- Acceptance always uses the latest persisted version: `built-in-sops` refreshes criteria and
  the Run row before the pipeline, `acceptance-pipeline` refreshes Run/brief/criteria/route
  before acceptance and after every repair attempt, `WatchObserver` reads the updated Run
  columns, deterministic checks and verifier prompts receive latest criteria (with human
  criteria still withheld from the verifier per ADR-0051), and
  `SubagentHandoff.brief.brief_version` records the effective version. Restarts and
  pause/approval/checkpoint resumes reload the latest revision and ack state from SQLite.

### 2.5 Visibility

- `GET /api/runs` includes `brief_version` and `brief_pending_ack`; `ActiveRunsBoard` shows a
  `变更待确认` / `Change pending` badge while a revision `> 1` awaits acknowledgement.
- `GET /api/runs/:id` includes `run.brief_version`, top-level `brief` (version, acked version,
  pending flag, latest ack time, revision count, history with criteria/brief/route/cause/ack
  fields) and `brief_revisions`; `FootprintDetailDialog` shows the current version badge with
  pending/confirmed state when `version > 1` or pending.

## 3. Red lines preserved

- No worker/main route self-downgrade: route derivation stays server-only and fail-closed.
- Human checkpoints, external commitments, deterministic checks and verifier boundaries are
  never bypassed by a brief update; a failed deterministic check still cannot reach a verifier
  override or human approval.
- `main` remains the sole user-facing presentation exit; brief/ack events and step rows are
  internal/Footprint metadata, never user bubbles or cards from subagents.
- No new dependency and no change to approval/payment/vault/sandbox red lines.

## 4. Tests

- `apps/server/src/__tests__/brief-revisions.test.ts`: initial/version increments, atomic
  transaction, unique revision rows, deferred steer signal with `brief_version`, terminal and
  unknown Run rejection, no-downgrade route combining and genuine upgrades, `steer_worker`
  response/schema behavior, mid-run revision injection, finish guard deferral, worker ack
  state/event/step, latest criteria in verifier prompt, handoff `brief_version`.
- `apps/server/src/__tests__/agent-core.test.ts`: steer_worker registry/runtime schema parity
  includes `acceptance_criteria`/`verification_brief` samples.
- `scripts/e2e-phase2-invariants.mjs`: deterministic runtime scenario covering steer revision,
  finish wait, worker ack and latest-criteria verification (10/10 scenarios).
- `packages/protocol/src/__tests__/protocol.test.ts`: event type/schema coverage and route
  invariants; migration `0028` exercised by all DB bootstrap tests.
