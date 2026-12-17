# ADR-0048: Goal–Routine Lifecycle Coupling and Canonical Link Convergence

- **Status**: Accepted and implemented (2026-12-17)
- **Date**: 2026-12-17
- **Domains**: Orchestrator / Interaction / Web UI / DB / Backup / Testing
- **Amends**: ADR-0038 §1 (goal lifecycle and canonical ownership clauses only)
- **Related**: ADR-0031, ADR-0037, ADR-0047

## Context

ADR-0038 made completing, archiving, and deleting a Watch goal pause and detach every linked
routine, leaving `routines.goal_id` and `config_json.goal_id` empty. In practice this erased the
user's intent: reopening a goal could not restore its routines, manually paused routines were
indistinguishable from lifecycle-closed ones, and three competing link representations
(`goals.routine_id`, `config_json.goal_id`, `routines.goal_id`) accumulated stale pointers that
required defensive repair logic on every close/delete. Deleting a goal also left its routines
behind as unbound paused rows and did not clean up routine-scoped pre-approvals.

## Decision

1. **Goal close hides, keeping the binding**: completing or archiving a goal hides and disables
   all linked routines in the goal subtree (`enabled = 0`, `paused_by = 'goal_lifecycle'`) while
   retaining `routines.goal_id`; `resume_enabled` records whether the routine was enabled before
   closure. Global `GET /api/routines` hides lifecycle-closed rows; goal detail includes them
   with `closed_by_goal: true`. `PATCH /api/goals/:id {status}` returns
   `closed_routine_ids` / `reopened_routine_ids` alongside lifecycle status.
2. **Goal reopen restores intent**: returning a goal to `active` clears `paused_by` /
   `resume_enabled` and restores `enabled` to the recorded prior state only for routines whose
   canonical linked goal is itself `active` (reopening a parent does not reopen routines attached
   to a still-closed subgoal). Previously enabled routines reopen automatically; routines that
   were already manually paused return visible as manually paused, not silently enabled.
3. **Delete is permanent for routines**: deleting a goal subtree permanently deletes every
   linked routine (enabled, manually paused, or lifecycle-closed), deletes their
   `approval_preapprovals` rows, preserves historical runs with `runs.routine_id` / `runs.goal_id`
   set NULL, writes routine tombstone events (ids + titles), and audits `goal.deleted` with
   deleted goal/routine ids and titles. Independent routines are untouched. A new
   `GET /api/goals/:id/delete-impact` previews subtree goal ids and linked routine names before
   confirmation.
4. **Guards**:
   - `PATCH /api/routines/:id {enabled: true}` on a lifecycle-closed routine or a routine linked
     to a closed goal → `409`.
   - `PATCH /api/routines/:id {goal_id}` on a lifecycle-closed routine → `409`; linking or
     creating a routine under a closed goal → `400`.
   - `PATCH /api/routines/:id {enabled: false}` while lifecycle-closed clears `resume_enabled`
     so reopening keeps it manually paused.
   - `PATCH /api/routines/:id {goal_id: null}` on a lifecycle-closed routine clears lifecycle
     fields and restores `enabled = resume_enabled`.
   - `POST /api/routines/:id/trigger` rejects lifecycle-closed routines (`409`).
5. **Single canonical link**: `routines.goal_id` is the sole goal→routine link. Migration
   `0023_goal_routine_lifecycle.sql`:
   - adds `routines.paused_by` (CHECK NULL / `'goal_lifecycle'`) and `routines.resume_enabled`
     (CHECK NULL / 0 / 1);
   - backfills `routines.goal_id` from legacy `goals.routine_id`, then from valid
     `config_json.goal_id`;
   - restores only high-confidence legacy lifecycle victims (enabled=0, unbound, latest
     `routine.updated` event is a `goal_completed` / `goal_archived` pause with
     `previous_goal_id`, target goal exists as done/archived in the same thread, and no earlier
     event shows manual disable) with `paused_by='goal_lifecycle'`, `resume_enabled=1`;
   - strips `config_json.goal_id`;
   - rebuilds `goals` (FKs off + `PRAGMA foreign_key_check`) dropping `routine_id` while preserving
     rowids/columns/thread ownership and `idx_goals_thread`;
   - records a machine-readable `system_meta.migration_0023_report`.
   Backup restore normalizes legacy snapshots (`goal.routine_id`, `goal_id`, `config_json.goal_id`)
   into canonical `routines.goal_id` and preserves `paused_by` / `resume_enabled` only when the
   canonical goal restored as closed; dangling or active-goal snapshots clear lifecycle fields so
   the routine cannot be hidden forever behind a missing goal.
6. **UI**: delete confirmation loads `/api/goals/:id/delete-impact`, keeps confirm disabled until
   the impact is loaded, and lists the routine names that will be deleted. Goal detail shows
   closed routines with a closed badge and reopen note, hides the add-routine form for closed
   goals, and the commitment dialog disables enable/run-now controls for lifecycle-closed
   routines.

## Alternatives Considered

- **Keep detach-on-close (ADR-0038 original)**: simple but loses user intent and leaves orphaned
  paused routines; rejected.
- **Delete routines but keep pre-approvals**: pre-approvals are routine-bound and would become
  unusable security residue; rejected.
- **Keep `goals.routine_id`/config mirrors forever**: preserves dual-write drift and repair
  branches; rejected in favor of a one-way migration and canonical column.

## Consequences

- Reopening a completed/archived goal behaves predictably; manually paused routines are never
  silently resumed.
- Deleting a goal is explicit and destructive for linked routines, with an impact preview and
  audited ids/titles; historical runs remain queryable.
- Legacy data is normalized once at migration; runtime paths read only `routines.goal_id`.
- Regression coverage includes migration `0023` fixtures (`goal-routine-lifecycle.test.ts`),
  lifecycle/guard/delete/backup tests in `interaction.test.ts`, web confirmation/closed-state
  tests, and S13/A17 E2E assertions.
