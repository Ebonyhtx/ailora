# ADR-0059 · Steering, Watch & Attention Convergence

- **Status**: Accepted and implemented (2026-12-18)
- **Scope**: Orchestrator / Worker / Interaction / Watch / Steward / DB / Docs / Testing
- **Related**: ADR-0021 (one Agent Core), ADR-0038 (attention & WATCH), ADR-0041/0042 (run acceptance & read-only checks), ADR-0043 (compatibility cutover), ADR-0052 (brief revisions), ADR-0056 (RunWorker)

## 1. Context

Three duplicated or dead paths remained after the Phase 2–5 convergence work:

1. **Steering transport sprawl.** Mid-flight steer rows were inserted directly into
   `router_signals` by five separate producers (main turn delivery intent, brief revisions,
   checkpoint `changes_requested`, recovery/paused resume, and `steer_worker` via
   `updateRunBrief`), while three more writers emitted signals with no runtime consumer
   (`watch.*` advisory findings, `run.dispatch`, and `worker.cancel`/pause/resume rows).
   Steers were drained in two places (`RunWorker.drainPendingSteers` and
   `RouterSignalBus.drainRunSteers`) and `ConcurrentRunPool` also held an in-memory
   `parkSteer` queue. Migration `0005` had created a scaffolded `run_steers` table that never
   had any runtime reader or writer, yet still needed Day-0 reset cleanup. `RouterSignalBus`
   also exposed an unused claim/ack/fail/list API.
2. **WATCH versus Watchdog overlap.** `WatchObserver.inspectAll` detected step loops and the
   `max_reopens` circuit breaker alongside the orchestrator Watchdog, but the observer only
   recorded findings; the Watchdog never enforced loop/reopen limits. Both paths wrote
   `watch.*` rows into `router_signals`, leaving permanently pending dead letters.
3. **Attention forwarding shell.** `steward/triage.ts` was a thin backwards-compatible wrapper
   around `AttentionGate`; every caller already used the gate directly except the wrapper and
   tests.

## 2. Decision

### 2.1 One durable steering transport and one drain path

- `router_signals` (`signal_type = 'worker.steer'`) is the sole durable steering transport.
  All producers call the shared `enqueueSteer(db, input)` helper (which joins an enclosing
  `BEGIN IMMEDIATE` transaction) or `RouterSignalBus.enqueueSteer`. Payload fields are
  `run_id`, `action: 'steer'`, trimmed `instruction`, optional `brief_version`, `via`, and
  `checkpoint_id`.
- `RouterSignalBus` retains only the two methods with real runtime consumers:
  `enqueueSteer` and `drainRunSteers`. The drain acknowledges rows atomically and parses
  `brief_version` for the worker. `claimNext`/`ack`/`fail`/`listRecent` and the generic
  `enqueue` API are deleted.
- `RunWorker` uses the single bus drain (`helpers.drainSteers`, falling back to
  `signalBus.drainRunSteers`); `drainPendingSteers` is deleted. `ConcurrentRunPool.parkSteer`
  and its in-memory queue are deleted.
- Dead writers are removed: WATCH no longer writes `router_signals`; `delegate_worker` no
  longer emits `run.dispatch`; `steer_worker` non-steer actions (cancel/pause/resume/redo)
  rely on explicit run transitions/runControl and no longer insert `worker.cancel` rows.
- Migration `0032_steering_convergence.sql` closes any pending/processing dead advisory
  non-`worker.steer` rows as `done` and drops the empty `run_steers` table. Pending/processing
  legacy `attention.run_completed` rows are intentionally left untouched for the ADR-0043
  N+1 compatibility cutover to archive verbatim before marking them done (startup runs
  migrations before `runCompatCutover`). The historical `source_layer` CHECK enum from
  migration `0002` is retained for existing rows; new steer rows write `chat`.
- The Day-0 reset no longer references `run_steers`.

### 2.2 WATCH records findings; Watchdog owns active-run enforcement

- `WatchObserver.inspectAll` records only read-only liveness/cost observations in
  `watch_findings`. It does not emit `router_signals` rows. `inspectAcceptance` remains the
  ADR-0042 read-only deterministic acceptance gate and still fails closed when the reopen
  circuit breaker is open.
- `orchestrator/watchdog.ts` now also detects `loop_detected` (three consecutive identical
  **failed** step signatures; successful repeated MCP/browser/edit calls are legitimate work
  bounded by round/cost limits and are never loop-escalated) and `reopen_limit_exceeded`
  (either persisted `run_checkpoints.next_step = 'reopen'` rows or the `run_incidents`
  reopen counter reaches `MAX_INCIDENT_REOPENS`). Acceptance repair is capped at two attempts,
  so normal pipelines trip earlier; this remains a defensive guard for legacy/manual reopen
  data. `enforceWatchdogFindings` escalates/fails those runs like other watchdog findings.
- `GET /api/runs/:id` keeps returning historical `watch_signals` rows for read-only display;
  no new `watch.*` rows are produced.

### 2.3 AttentionGate is used directly

- `steward/triage.ts` (`AttentionTriageEngine`) is deleted. Production wiring (`main.ts`),
  `CreateInteractionAppDeps` (`attentionGate`), and tests use `AttentionGate` directly with no
  behavior change.

## 3. Consequences

- One transaction-safe steering path; duplicate drains and parked in-memory steers cannot
  diverge from the durable row.
- No dead pending `router_signals` rows from observer or dispatch writes; loop/reopen limits
  are enforced by the orchestrator rather than only displayed.
- `run_steers` is removed by a forward-only migration; historical migration `0005` remains
  immutable per the checksum gate.
- Attention callers no longer depend on a compatibility shell.

## 4. Tests

- `apps/server/src/__tests__/orchestrator.test.ts`: single versioned steer enqueue/drain,
  `run_steers` absence, and pool durable-steer drain.
- `apps/server/src/__tests__/watch.test.ts`: observer liveness/cost findings with zero
  router signals, watchdog failed-step loop/reopen findings and escalation, a regression
  proving repeated successful browser/MCP-style calls are not flagged, acceptance circuit
  breaker still read-only.
- `apps/server/src/__tests__/db.test.ts`: migration `0032` closes pending/processing dead
  non-steer signals, keeps pending `worker.steer`, and drops `run_steers`.
- `apps/server/src/__tests__/compat-cutover.test.ts`: upgrade-path regression proving
  pending and processing legacy `attention.run_completed` rows survive migration `0032`
  and are archived/drained by the startup `runCompatCutover` (the allowlisted file carries
  the retired-pattern assertion).
- `apps/server/src/__tests__/worker.test.ts` + `phase2-acceptance.test.ts`: legacy
  `RESULT.md` filtering recognizes canonical `worker_source_path:tasks/<runId>/RESULT.md`
  tags and resolved task-root paths while keeping nested `result.md` files deliverable.
- Existing interaction/steward/recovery/checkpoint tests migrated to `AttentionGate` and the
  shared steer helper without behavior regressions.
