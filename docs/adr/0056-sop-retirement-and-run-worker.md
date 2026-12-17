# ADR-0056 · SOP DAG Retirement, Nullable Routines `sop_id` & `RunWorker` Naming

- **Status**: Accepted and implemented (2026-12-18)
- **Scope**: Orchestrator / Worker / Interaction / Protocol / DB / Backup / Web types / Docs / Testing
- **Related**: ADR-0021 (one Agent Core), ADR-0031 (routine preauthorization), ADR-0041 (handoff/verification), ADR-0054 (system convergence)

## 1. Context

Ailora's historical "SOP" layer carried a generic `SopSpec` DAG schema, a topological validator,
a `SopDagRunner` with `human_gate`/retry-policy branches, and a `sop.agent.task` pseudo id stored
on `routines.sop_id` so agent routines could satisfy `NOT NULL`. No runtime consumer ever authored
or scheduled a user-defined SOP spec: the only flows were four fixed built-ins (daily digest,
weekly review, library triage, gentle reminder), and human approval/checkpoints had already moved
to the unified worker interruption path (ADR-0050/ADR-0051). The DAG engine, schema, and pseudo id
were therefore dead architecture that obscured the two-layer role model.

## 2. Decision

1. **Fixed built-in flows are plain sequential functions.** `BUILT_IN_SOPS` in
   `orchestrator/run-worker.ts` becomes a small catalog of descriptors (`id`, titles, description,
   cost/timeout limits, and ordered `steps` with `kind: collect|synthesize|publish|deliver`).
   `RunWorker.executeBuiltInSop` executes them directly with the same durable `run_steps` ledger
   rows (`reserveStep`/`completeStep`), timeout/budget checks, pause/abort checks, library publish,
   step events, progress states, and sole-main presentation exit. The four ids remain stable for
   `POST /api/routines/trigger`, `GET /api/routines` `built_in_sops`, and `SpawningRunCommand`
   `mode='sop'` compatibility.
2. **Delete the SOP DAG/schema layer.** Delete `orchestrator/sop-runner.ts` (`SopDagRunner`,
   `orderSopSteps`), `orchestrator/sop-dag.ts` (`verifySopDagAcyclic`), protocol `SopSpecSchema` /
   `SopSpec`, `docs/schemas/sop.schema.json`, and its foundation-gate entry. No generic SOP/DAG
   validation, `human_gate`, `retry_policy`, or `fallback_to_bounded_react` branch remains.
3. **`routines.sop_id` becomes nullable.** Migration `0031_routines_sop_id_nullable.sql` rebuilds
   `routines` with `sop_id TEXT` (FK-off + `PRAGMA foreign_key_check`), normalizes legacy
   `sop.agent.task` rows to `NULL`, preserves rowids/columns/indexes/foreign keys, and keeps the
   fixed flow ids for reminder/content routines. Agent routines no longer write a pseudo id
   (`manage_commitment`, `/api/routines`, routine setup cards); the scheduler spawns `kind='agent'`
   (or any null-flow routine) as `mode='react'`; backup restore normalizes legacy snapshots the
   same way.
4. **Rename the execution worker honestly.** `orchestrator/built-in-sops.ts` is renamed to
   `orchestrator/run-worker.ts`; `BuiltInRunWorker`/`BuiltInRunWorkerOptions` become
   `RunWorker`/`RunWorkerOptions`. Approval/checkpoint interruption handling remains in
   `RunWorker.executeWithWorkerAdapter` (already the unified path after ADR-0050/0051).
5. **RoutineScheduler and safety boundaries are unchanged.** Scheduling, misfire policy, goal
   lifecycle binding, pre-approval authoring, role/depth enforcement (root worker only for fixed
   flows), main-only presentation, approval/delete/payment red lines, and metadata reporting are
   preserved.

## 3. Consequences

- Removing `SopSpecSchema` is a protocol package surface change; no client or runtime code other
  than the deleted engine consumed it. `SpawnRunCommandSchema.mode='sop'` still requires a
  `sop_id` string and remains root-worker-only.
- Existing databases upgrade forward-only: `sop.agent.task` disappears from `routines.sop_id`;
  any restored legacy snapshot is normalized on insert. Raw legacy `runs.sop_id` values remain
  untouched for history.
- Built-in digest/review/triage/reminder flows keep their exact step ids, names, library output,
  reminder presentation, pause/resume behavior, and progress events.

## 4. Tests

- `apps/server/src/__tests__/db.test.ts`: migration `0031` normalizes `sop.agent.task` to `NULL`,
  preserves reminder ids/goal links/lifecycle columns, recreates indexes, accepts new `NULL`
  routines, and keeps foreign-key integrity.
- `apps/server/src/__tests__/orchestrator.test.ts`: built-in flow descriptor invariants replace
  the deleted DAG tests; built-in pause/resume and reminder/digest flows continue to pass; agent
  routine registration stores `sop_id = NULL` and spawns `mode='react'`.
- `apps/server/src/__tests__/interaction.test.ts`: agent routine tool/card creation asserts
  `routines.sop_id IS NULL`; backup restore normalizes a legacy `sop.agent.task` agent routine.
- Updated server/web fixtures and typechecks; full gates run with the batch.
