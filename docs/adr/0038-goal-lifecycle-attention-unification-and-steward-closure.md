# ADR-0038: Goal Lifecycle, Attention Unification & Background Steward Closure

- **Status**: Accepted (2026-12-16)
- **Date**: 2026-12-16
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

- `orchestrator/routine-service.ts` centralizes goal/routine relationship rules:
  `collectGoalSubtreeIds`, `pauseRoutinesLinkedToGoals`, `setGoalLifecycleStatus`,
  `deleteGoalTree`, and `createRoutineWithWatchGoal` all canonicalize writes to
  `routines.goal_id` (keeping legacy `goals.routine_id` / `config_json.goal_id` mirrored through
  existing helpers).
- Completing, archiving, or deleting a goal disables all linked routines in the goal subtree and
  returns `paused_routine_ids`; deleting a goal detaches and pauses linked routines before
  removal (never leaves hidden enabled routines) and emits event/audit tombstones. HTTP
  (`POST/PATCH/DELETE /api/goals`) and inline `manage_watch` use the same service functions.
- Sub-goals are limited to one level (a goal with `parent_id` cannot itself be a parent).
- `goals.kind` distinguishes `goal` from `tracker` (exposed in create/patch/detail; trackers are
  excluded from the long-term goal projection).
- Goal detail gains a derived `current_state` pulse (`derived_status`, provenance, zh/en labels)
  and an attention marker (`needs_action` / `new_information` / `none`) computed from linked
  routines and recent runs/outputs. Activity aggregates runs, Collection deliverables, and boards
  (`kind: 'run' | 'deliverable' | 'board'`), with newest first.
- Watch UI lists `已完成` / archived history, shows `已归档` and attention badges, offers
  archive/unarchive and detail actions (`一起拆子目标` / `一起定约定` chat prefills, done/archive/
  reopen/delete), and shows an honest polling note (`最近一次核对`; not real-time). Deleting a goal
  surfaces a transient note when routines were paused and refreshes routines.

### 2. Unified attention and handoff exit

- Main's run-drain no longer calls `triage.reconcileRunCompletion()`; Handoff delivery is the sole
  chat-exit path for worker/run results. `reconcileRunCompletion` deduplicates against existing
  unresolved attention rows for the same run (`handoff:<runId>` / `run_completed:<runId>`) and
  marks the router signal handled instead of double-enqueueing.
- Reminder SOP (`sop.reminder.deliver`) goes through `onBeforePostRunReply` (Handoff + Attention
  Gate with `isRoutine`/`userRequested` semantics) before posting; worker `ask_user` interaction
  cards are recorded at the Attention Gate before emission; recycle-bin reminders persist an
  audit record (`trash_reminder.surfaced`) with their attention/card reference.
- Daily proactive budget: `steward/attention-gate.ts` default is `3`, `resolveEffectiveDailyLimit`
  uses `memory/PROACTIVE_PREFERENCES.md` override when present, otherwise UI
  `ui_prefs_v1.max_proactive_per_day` (default 3); the legacy SQLite
  `user_state.interruption_budget_daily = 12` column is ignored on read. `/api/attention/capsule`
  returns effective budget, capsule + digest items, and latest look candidates;
  `/api/attention/digest` and `/api/attention/look-candidates` expose honest non-pushing data.
  The Left Companion Panel renders capsule `轻声提醒` and digest `稍后回顾` sections; rows already
  represented by a request card (ask_user / recycle-bin reminder) are filtered from the
  capsule/digest API and clickable items open their linked request/run.
- Main-chat preference filtering: `steward/preference-gate.ts`
  (`evaluateMainPreferenceGate`) asks the fast-tier model to decide SEND/SKIP for routine results
  against the user's portrait/preferences (with a conservative allow on gate failure; explicit
  reminders and failed runs bypass); skipped results are recorded via
  `HandoffStore.suppressByPreference`.

### 3. Background steward cadence, closure and observability

- Production housekeeping/dreaming/trash-reminder/skill-audit/look-candidate jobs run inside
  `withStewardJob` (lease + idempotency + audit).
- Dreaming runs a local-night REM consolidation once per local night (`isLocalNightWindow`,
  23:00–07:00; night-of `localDreamDateKey` maps local hours before 07:00 to the previous
  calendar day, so 23:30 and 00:30 share one key and reflection filename) and light mode
  otherwise; deep/REM promotion stays an internal consolidation phase (manual/included in REM),
  and duplicate archival decay was removed so housekeeping is the single owner. Memory Markdown
  export runs every maintenance cycle.
- Worker skill activation persists `active_skill_slug` in `run_context` (including implicit
  appMode `interactive-app` activation); terminal completed/failed runs call
  `WorkerExecutionContext.onSkillOutcome`, wired in `main.ts` to `SkillSteward.recordOutcome`
  so skill quality/retirement sees real outcomes (paused/interrupted/cancelled unwinds do not
  record outcomes).
- Automatic `EvolutionSteward` scanning is disabled in the production interval with an explicit
  rationale comment (proposal/eval/rollback APIs remain available for explicit runs); no
  unattended self-modification loop.
- Read-only “look” candidate preparation (`steward/look-candidates.ts`) runs in morning/noon/
  evening windows, stores `steward_look_latest_v1` and appends audit
  `steward.look_candidates.prepared`; it never creates runs/messages/attention rows.

### 4. WATCH read-only boundary and UI consumption

- `GET /api/runs/:id` now includes `watch_findings` and `watch_signals`; `FootprintDetailDialog`
  renders a read-only “观察” section mapping concern levels to human copy. WATCH remains
  read-only (imports db/llm/config/protocol only); `enforceWatchdogFindings` remains in
  `orchestrator/watchdog.ts`; worker results still pass through Handoff/Attention.
- Honest polling copy appears in goal detail and commitment dialogs for non-one-shot routines
  (next-run/manual check model, no fake real-time promise).

### 5. Verification

- Server regression tests in `interaction.test.ts` (Audit regressions 2026-12) cover goal
  lifecycle pause/delete/one-level/attachments/output aggregation, latest-run-only derived
  `current_state` (old failed run does not override newer completed run), budget default 3,
  digest/capsule, duplicate reconcile suppression plus handoff-owned/child-run signal suppression,
  card-backed attention hidden from capsule/digest and resolved on card resolve, expiry sweep,
  night-of dreaming key (23:30 and 00:30 share one key/file), look candidates read-only, and
  semantic preference gate SEND/SKIP/explicit reminder. Web test covers archived goal
  reachability, attention badge, unarchive, detail and chat prefills, approval slip scope wording,
  Footprint acceptance label, and request-detail human labels.
- Production wiring: `ConcurrentRunPool` no longer enqueues `attention.run_completed` (delivery
  is owned once by Handoff → Gate); `main.ts` maintenance runs `triage.expireStale()` and
  `triage.reconcileRunCompletion()` for legacy pending signals, and passes the user timezone into
  REM dreaming.
- E2E: `scripts/e2e-live.mjs` S13 covers goal archive/unarchive UI + delete pause/detach; real
  model `scripts/e2e-agent.mjs` A13 asserts completed goals pause linked routines and A17 covers
  archive/unarchive + delete lifecycle, attention capsule/digest/look endpoints, and capability
  settings. Full flow now A01–A17.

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
