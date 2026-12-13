# ADR-0018: Rich Footprint Timeline & Live Step Visibility

- **Status**: Accepted
- **Date**: 2026-12-14
- **Domain**: Orchestrator / Worker / Interaction

## Context

Ailora's Left Companion Folio keeps the main conversation calm while presenting long-running background tasks under `足迹` (Footprints). Prior to this change, `run_steps` only recorded short post-hoc settled titles without Markdown execution details or live `running` transitions, and child sub-agent runs (`parent_run_id`) remained queued or posted duplicate messages in the main thread.

## Decision

1. **Additive Schema Migration (`0003_footprint_step_details.sql`)**:
   - Extend `run_steps` with `detail_md TEXT` and `meta_json TEXT`.
   - Add `idx_runs_parent ON runs(parent_run_id, created_at)` for ordered child-run retrieval.
2. **Live Step Lifecycle & First-Person Timeline**:
   - `WorkerExecutionContext` exposes `onStepStart` and `onStepFinish` so every workspace tool transitions from `running` -> `succeeded` / `failed`, flushing events so the UI renders live spinners and detailed Markdown inspection.
3. **Silent Child Sub-Agent Execution**:
   - `spawnChildTask` wakes `BuiltInRunWorker.drainQueuedRuns()` immediately, and child runs (`parent_run_id IS NOT NULL`) aggregate into the parent's `GET /api/runs/:id` `child_runs` tree (`子智能体 01`, `02`, ...) without posting duplicate top-level chat replies or top-level footprint entries.
4. **Natural Conversational Control & Complete Day-0 Reset**:
   - Conversational stop phrases (`停下`, `停止`, `取消任务`, `stop`) interrupt active runs cleanly without cluttering the composer with mode pills or separate stop squares.
   - `POST /api/system/reset` clears `model_usage`, `ui_prefs_v1`, and `theme_id` alongside session/memory state for an authentic Day-0 state.
