# ADR-0038: Goal Lifecycle, Attention Unification & Background Steward Closure

- **Status**: Accepted (2026-12-16; §1 goal lifecycle amended 2026-12-17 by ADR-0048; delivery/steward gating simplified 2026-12-18 by ADR-0060 and retired fields removed 2026-12-19 by migration 0036)
- **Date**: 2026-12-16
- **Amendment (2026-12-19)**: ADR-0060 removed the daily interruption budget, semantic preference gate, quiet hours, focus mode, feedback debt, and attention score; fixed local heartbeat windows + 15-minute quiet reflection + model `notify/digest/silent` now drive proactive delivery. Migration `0036` dropped the retired focus/sparks/feedback/evolution columns/tables/APIs while retaining dreaming, alignment, Capsule/Digest, personality proposals, and `trash_reminder_muted`.
- **Domain**: Interaction / Orchestrator / Steward / Watch / DB / Web UI / Protocol / Testing
- **Amends**: ADR-0021 (one agent core/handoff), ADR-0022 (attention gate/handoff/steward),
  ADR-0027/0028 (living Watch/Footprint), ADR-0031 (routine linkage)

## Context

A full product audit against long-lived personal-assistant lifecycle expectations found structural gaps between the
implemented modules and real user-visible behavior:

- Completing/archiving/deleting a Watch goal could leave linked routines enabled; deleting a goal
  silently detached routines so they kept running invisibly; archived goals were unreachable in
  the UI; sub-goal depth was unconstrained; goal activity only showed runs, not deliverables/apps;
  `goals.kind` was unused.
- Attention delivery had two enqueue paths for one run completion (`reconcileRunCompletion` and
  the Handoff path); reminder SOPs and worker `ask_user` cards bypassed the unified Handoff/
  Attention Gate path; the UI daily budget default (3) disagreed with a legacy SQLite default
  (12); `/api/attention/capsule` and digest data were not consumed by the frontend; main-chat
  preference filtering was a deterministic threshold/regex decision only.
- Background steward jobs were invoked ad hoc without leases/idempotency audit wrapping; REM
  dreaming could run outside the local night window; archival decay existed in two places;
  `SkillSteward.recordOutcome` was never called from worker skill execution; evolution scanning
  remained permanently scheduled without a closure signal.
- WATCH findings/router signals were written but not surfaced in the run detail/footprint UI.

## Decision

### 1. Goal lifecycle and canonical ownership

- **Amended 2026-12-17 by ADR-0048**: the original detach-on-close rules below are superseded.
  `routines.goal_id` is now the sole canonical link (migration `0023` backfills legacy pointers,
  restores high-confidence lifecycle victims, strips `config_json.goal_id`, and drops
  `goals.routine_id`). Completing or archiving a goal hides and disables linked routines across
  the goal subtree while keeping the binding (`paused_by='goal_lifecycle'`,
  `resume_enabled` records prior enablement); reopening restores only previously enabled
  routines and leaves manually paused ones visible. Deleting a goal subtree permanently deletes
  linked routines and their `approval_preapprovals`, preserves history runs with
  `routine_id`/`goal_id` NULL, writes routine tombstones and audits goal/routine ids+titles;
  `GET /api/goals/:id/delete-impact` previews deletions for the confirmation dialog. Guards:
  closed-lifecycle/closed-goal enable or move → `409`, binding to a closed goal → `400`,
  `PATCH /api/routines/:id {enabled:false}` while lifecycle-closed clears `resume_enabled`,
  detaching restores `enabled=resume_enabled`, and triggering a lifecycle-closed routine → `409`.
  The serialized service still owns every transition (`closeRoutinesForGoals`,
  `reopenRoutinesForGoals`, `deleteRoutinesForGoals`, `setGoalLifecycleStatus`,
  `deleteGoalTree`, `createRoutineWithWatchGoal`).
- Sub-goals are limited to one level (a goal with `parent_id` cannot itself be a parent); the
  serialized service rejects deeper nesting, HTTP/UI hide the add-subgoal form for a sub-goal,
  and the detail view explains the one-level rule.
- `goals.kind` distinguishes `goal` from `tracker` (exposed in create/patch/detail; list rows and
  detail headers carry a `追踪项` badge; trackers are excluded from the long-term goal projection).
- Goal detail gains a derived `current_state` pulse (`derived_status`, provenance, zh/en labels)
  and an attention marker (`needs_action` / `new_information` / `none`) computed from attention
  records, handoffs, linked routines, recent runs, and outputs (provenance source
  `run | routine | output | goal | attention | handoff`). `events` is a separate goal/routine
  `event_log` timeline returned alongside `activity`; it keeps historical routine events after
  detach via current links, payload `goal_id`/`previous_goal_id`, and routine titles, while
  hiding initial creation/link bookkeeping stamped at goal creation so a fresh goal still shows
  the first-run empty state; activity aggregates runs, Collection deliverables, boards, and
  handoff-backed summaries (`kind: 'run' | 'deliverable' | 'board'`), with newest first.
- Watch UI lists `已完成` / archived history, shows `已归档` and attention badges, offers
  archive/unarchive and detail actions (`一起拆子目标` / `一起定约定` chat prefills, done/archive/
  reopen/delete), merges `events` with `activity` as non-clickable timeline rows, and shows an
  honest polling note (`状态在打开这一页时汇总，不是实时刷新；下一次约定到点后会自动更新。`;
  commitment dialogs: `按上面的节奏在后台到点执行，不是实时监控；下一次执行时间看上方即可。`).
  Deleting a goal surfaces a transient note
  when routines were paused and refreshes routines.

### 2. Unified attention and handoff exit

- Main's run-drain no longer calls `triage.reconcileRunCompletion()`; Handoff delivery is the sole
  chat-exit path for worker/run results. `reconcileRunCompletion` deduplicates against existing
  unresolved attention rows for the same run (`handoff:<runId>` / `run_completed:<runId>`) and
  marks the router signal handled instead of double-enqueueing.
- Reminder SOP (`sop.reminder.deliver`) goes through `onBeforePostRunReply` (Handoff + Attention
  Gate with `isRoutine`/`userRequested` semantics) before posting; worker `ask_user` interaction
  cards are recorded at the Attention Gate before emission (failure/suppression fails closed and
  returns `ok:false`; main's gate-aware bridge audits `worker_card.emitted` /
  `attention_failed` / `attention_suppressed`); recycle-bin reminders persist an audit record
  (`trash_reminder.surfaced`) with their attention/card reference. Every Attention Gate enqueue
  writes an `attention.enqueued` audit row, and expiry is evaluated before every exemption so an
  expired explicit reminder or approval-required card can never surface.
- Daily proactive budget: `steward/attention-gate.ts` default is `3`, `resolveEffectiveDailyLimit`
  uses `memory/PROACTIVE_PREFERENCES.md` override when present, otherwise UI
  `ui_prefs_v1.max_proactive_per_day` (default 3); migration
  `0015_attention_budget_default.sql` aligns the legacy seeded
  `user_state.interruption_budget_daily = 12` value with `3` for upgraded/new databases while the
  effective limit is still resolved from file/UI preferences. `/api/attention/capsule`
  returns effective budget, capsule + digest items, and latest look candidates;
  `/api/attention/digest` and `/api/attention/look-candidates` expose honest non-pushing data.
  The Left Companion Panel renders capsule `轻声提醒` and digest `稍后回顾` sections; rows already
  represented by a request card (ask_user / recycle-bin reminder) are filtered from the
  capsule/digest API and clickable items open their linked request/run.
- Main-chat preference filtering: `steward/preference-gate.ts`
  (`evaluateMainPreferenceGate`) asks the fast-tier model with a 4s timeout to decide SEND/SKIP
  for routine results against the user's portrait/preferences. Explicit user reminders and
  failed runs bypass; interactive tasks always deliver. Missing fast model, model errors,
  timeouts, or unparseable output are **fail-closed** (`deliver: false`), preferring silence or
  digest over an interrupting misclassification; skipped results are recorded via
  `HandoffStore.suppressByPreference`.

### 3. Background steward cadence, closure and observability

- Production housekeeping/dreaming/trash-reminder/skill-audit/look-candidate jobs run inside
  `withStewardJob` (lease + idempotency + audit), including manual `tidy_memory`, the
  authenticated manual housekeeping endpoint, and `POST /api/skills/audit` (a lease conflict
  returns 409; the manual skill audit omits idempotency so explicit retries can run after
  completion).
- Dreaming runs a local-night REM consolidation once per local night (`isLocalNightWindow`,
  23:00–07:00; night-of `localDreamDateKey` maps local hours before 07:00 to the previous
  calendar day, so 23:30 and 00:30 share one key and reflection filename) and light mode
  otherwise. `DreamStage` is `'light' | 'rem'`; archival promotion happens in REM mode and
  legacy recorded `deep` rows remain readable in history without exposing a dead stage. Duplicate
  archival decay was removed so housekeeping is the single owner. A debounced (1.2s) claims-change
  listener exports Markdown with `syncIdentityDocs()` after claim/relationship writes, while
  startup and hourly exports remain as a safety net; daily notes, claim facts, and timeline
  ranges cut by the user's local timezone (not UTC).
- Worker skill activation persists `active_skill_slug` in `run_context` (including implicit
  appMode `interactive-app` activation); terminal completed/failed runs call
  `WorkerExecutionContext.onSkillOutcome`, wired in `main.ts` to `SkillSteward.recordOutcome`
  so skill quality/retirement sees real outcomes (paused/interrupted/cancelled unwinds do not
  record outcomes).
- **Amended 2026-12-17:** the unused `EvolutionSteward` module and its read-only
  `GET /api/steward/evolution` endpoint were removed (no production consumers); the
  `evolution_proposals` table remains inert historical storage and no unattended
  self-modification loop runs.
- Read-only “look” candidate preparation (`steward/look-candidates.ts`) runs in morning/noon/
  evening windows, stores `steward_look_latest_v1` and appends audit
  `steward.look_candidates.prepared`; it never creates runs/messages/attention rows.

### 4. WATCH read-only boundary and UI consumption

- `GET /api/runs/:id` now includes `watch_findings` and `watch_signals`; `FootprintDetailDialog`
  renders a read-only “观察” section mapping concern levels to human copy. WATCH remains
  read-only (imports db/llm/config/protocol only); `enforceWatchdogFindings` remains in
  `orchestrator/watchdog.ts`; worker results still pass through Handoff/Attention.
  **Amended 2026-12-18 (ADR-0059):** `watch_signals` is historical/read-only — WATCH no longer
  writes `watch.*` router signals; loop and reopen-limit detection/enforcement moved to
  `orchestrator/watchdog.ts`, while `inspectAcceptance` stays a read-only deterministic gate.
- Honest polling copy appears in goal detail and commitment dialogs for non-one-shot routines
  (next-run/manual check model, no fake real-time promise).

### 5. Verification

- Server regression tests in `interaction.test.ts` (Audit regressions 2026-12) cover goal
  lifecycle pause+detach on done/archive/delete, one-level subgoals, attachments/output
  aggregation, single-routine bind/detach/migrate via `PATCH /api/routines/:id`, closed-goal
  creation/PATCH rejection and legacy closed-goal re-enable 409 guard, legacy `goals.routine_id`
  backfill/cleanup on completion, canonical-authoritative cleanup of stale legacy/config
  pointers on close / migration / goal pointer clear (closing or clearing an old goal cannot
  pause or unbind a routine whose canonical `goal_id` belongs elsewhere), legacy-only delete
  event `previous_goal_id`, inline `manage_watch`/`manage_commitment` closed-goal guards for
  canonical/config/legacy bindings, handoff/attention-driven `current_state`, separate detail
  `events`, latest-run-only derived `current_state` (old failed run does not override newer
  completed run), budget default 3 + migration 0015, digest/capsule, duplicate reconcile
  suppression plus handoff-owned/child-run signal suppression, card-backed attention hidden from
  capsule/digest and resolved on card resolve, expiry sweep, semantic preference gate timeout
  fail-closed, manual housekeeping user-timezone export and manual skill-audit lease (completed
  job row + 409 conflict while leased), night-of dreaming key (23:30 and 00:30 share one
  key/file), look candidates read-only, permission reset clearing grants/preapprovals/connector
  policies/approval policy + audit (batch reset revokes all active grants/pre-approvals beyond the
  200-row list page, verified with 205 rows each plus per-row audit counts and trigger-injected
  atomic rollback), and dual `remember_scope`/`remember_for_routine` rejection.
  `steward.test.ts` covers post-commit claim-change listener notifications (including identity
  sync preserving a renamed companion display name) and local-timezone day cuts (including 23h
  DST-day and millisecond boundaries; the 1.2s debounce timer itself lives in `main.ts`
  production wiring); `db.test.ts` covers 0013 backfill and 0015 legacy-budget upgrade;
  `config.test.ts` covers apply/restore of outbound proxy configuration;
  `browser-verify.test.ts` covers browser-verify throw fail-closed and post-CDP-connect
  context/page crashes as real browser failures (not static-floor fallback);
  `steward.test.ts` also verifies default identity syncs preserve a renamed companion display
  name; `agent-core.test.ts` covers
  clause-scoped past-work exemption and capability tails; `steward-lifecycles.test.ts`
  covers expired explicit/approval attention rows, Attention Gate enqueue/dedupe/cooldown audit
  rows, and read-side capsule/digest expiry filtering. Web test covers archived goal reachability,
  attention badge, unarchive, detail and chat prefills, one-level subgoal form hide + event
  timeline, capability reset button in empty state, approval slip scope wording, Footprint
  acceptance label, and request-detail human labels.
- Production wiring: `ConcurrentRunPool` no longer enqueues `attention.run_completed` (delivery
  is owned once by Handoff → Gate); `main.ts` maintenance runs `triage.expireStale()` and
  `triage.reconcileRunCompletion()` for legacy pending signals, passes the user timezone into
  REM dreaming and Markdown export, and wires `steward.onClaimsChanged` to a 1.2s debounced
  projection export.
- E2E: `scripts/e2e-live.mjs` S13 covers goal archive/unarchive UI + delete pause/detach and
  real preapproval capability row + `恢复默认权限` reset through Settings → API verification;
  real model `scripts/e2e-agent.mjs` A13 asserts completed goals pause and detach linked routines and A17
  covers capability Q&A stability, a real preapproval capability row + reset verification,
  attention capsule/digest/look endpoints, and archive/unarchive + delete lifecycle. Full flow
  now A01–A17.

## Consequences

- Goals no longer report “done” while routines silently continue, and deleting a goal cannot
  leave hidden scheduled work.
- Main chat has one delivery exit with dedupe and clear preference/attention gates; reminders
  and worker questions are observable and auditable.
- Background maintenance has a lease/audit trail and local-night cadence without an uncontrolled
  evolution loop; skill outcomes now feed quality retirement.
- Documented honest boundaries remain: goal-level persistent workspace/app scheduled actions and
  look-candidate presentation beyond backend storage/API are not implemented; WATCH findings are
  observational only.
