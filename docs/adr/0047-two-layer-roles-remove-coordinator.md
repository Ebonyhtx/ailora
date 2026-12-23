# ADR-0047: Two-Layer Agent Roles — Retire the Coordinator Role

- **Status**: Accepted and implemented (2026-12-17); **amended by ADR-0069 (2026-12-20)** — two-layer roles unchanged; **amended by ADR-0069 (2026-12-20) Phase 3** — worker single-line acceptance inserts Layer 0 carrier floor → three retry classes + clean-room evaluator (`independent_eval` only) → orthogonal human gate → honest Decision → sole main presentation; no coordinator/extra layer; worker acceptance ownership extends `finish.publish_boards` with exactly one of `html_path` or `bundle_dir`; **amended by ADR-0078 (2026-12-23)** — `main` profile 15→16 (adds read-only `recall_run_logs`)
- **Date**: 2026-12-17
- **Domains**: Protocol / Orchestrator / Worker / Interaction / Testing
- **Amends**: ADR-0040 (agent role boundaries, dispatch matrix, depth constant, tool profiles), ADR-0041 (coordinator acceptance ownership removed)

## Context

ADR-0040 froze four roles (`main` / `coordinator` / `worker` / `verifier`) with
`MAX_SUBAGENT_DEPTH = 2`, six coordinator-only tools (`spawn_subagent`, `list_children`,
`wait_subagent`, `collect_subagent`, `steer_subagent`, `cancel_subagent`), and a separate
`runCoordinatorAcceptance` pipeline. Production usage showed that the coordinator layer
duplicated every policy already enforced by the worker acceptance pipeline (deterministic
checks → repair caps → graded verifier → `main` presentation), while making the delegation,
approval, recovery and presentation paths harder to reason about. Every task can be
directly dispatched and tracked by `main` as one or more worker runs.

## Decision

1. **Role set and depth**:
   - `AgentRoleSchema = z.enum(['main', 'worker', 'verifier'])`.
   - `SubagentRoleSchema = z.enum(['worker', 'verifier'])`.
   - `MAX_SUBAGENT_DEPTH = 1`; `SUBAGENT_DISPATCH_MATRIX = { main: ['worker', 'verifier'],
     worker: [], verifier: [] }`.
   - `delegate_worker.agent_role` accepts only `worker`; any legacy `coordinator` (or
     standalone `verifier`) call fails with `ERR_VALIDATION` instead of silently degrading.
2. **Tool profiles**:
   - Profiles are `main` (15 conversation tools, including ADR-0062 `manage_plugin`; upgraded to 16 by ADR-0078 with read-only `recall_run_logs`), `worker`
     (31 workspace/sandbox/browser/MCP tools), `verifier` (4 read-only tools at acceptance; upgraded to 11 clean-room evaluator tools by ADR-0069 Phase 3).
   - Delete the coordinator profile and all six coordinator tools from
     `packages/protocol/src/tool-registry.ts` and `worker/builtin-tools.ts`; remove
     `finish.wait_for_children` and `finish.publish_board` (singular; `publish_boards[]` stays).
   - Delete the child-task executor context handlers (`spawnChildTask`, `listChildTasks`,
     `getChildTask`, `waitChildTasks`, `steerChildTask`, `cancelChildTask`) and the
     `COORDINATOR_SYSTEM_PREFIX` prompt.
3. **Acceptance pipeline**:
   - Delete `runCoordinatorAcceptance`, its coordinator branches in
     `runWorkerAcceptancePipeline`/`runAcceptancePipeline`, and the unused coordinator
     parameters of `runVerifierSubagent`.
   - Every task runs through the single worker pipeline; `main` directly dispatches and tracks
     multiple workers and aggregates pending user decisions itself.
   - Prompt guidance in `interaction/agent-core.ts` explains direct multi-worker management and
     aggregated waiting-user replies; no project-manager layer is implied.
4. **Historical compatibility (no DB migration)**:
   - The `runs.agent_role` CHECK constraints from migrations `0016`/`0020` still permit the
     historical string `'coordinator'`; no migration is needed.
   - Historical coordinator runs are read-only: `resumeInterruptedRun`, `resumePausedRun` and
     `redoInterruptedRun` reject them with `ERR_CONFLICT` (`details.reason =
     'legacy_role_retired'`); the execution entry in `built-in-sops.ts` marks an unfinished
     coordinator row `interrupted` with reason `legacy_role_retired` and never drains it again.
   - `SubagentHandoffSchema.role` reads legacy `'coordinator'` rows and normalizes them to
     `'worker'` without rewriting stored JSON; new writes are worker-only.
   - Read paths (`/api/runs`, snapshots) display legacy coordinator rows with worker semantics;
     verifier runs remain hidden as before.
5. **Verifier dispatch**: pipeline-spawned verifier runs are root runs (`agent_role =
   'verifier'`, `parent_run_id = null`) and integrate their `VerificationDecision` through the
   unified ledger. The legacy parent-linked verifier decision path remains defensive only.

## Alternatives Considered

- **Keep `coordinator` as an optional role**: preserves a second acceptance implementation
  (`runCoordinatorAcceptance`, ~1,050 lines) and duplicate repair/presentation policy with no
  product requirement; rejected.
- **Map legacy coordinator rows to worker on resume/redo**: would silently change an unfinished
  aggregation run into a single worker run without its children; rejected — fail closed with an
  explicit error and let the user start a new task.
- **Migrate/relabel DB rows or rebuild `runs` CHECK**: unnecessary migration risk; historical
  rows are rare and handled read-only at the application boundary.
- **Keep `spawn_subagent` on `worker` at depth 1**: conflicts with the two-layer model and
  re-introduces child-run trees outside the acceptance pipeline; rejected.

## Consequences

- Protocol, tool registry, worker/verifier prompts, worker/coordinator test matrix, E2E
  invariant harness and docs now describe two layers; coordinator strings remain only in
  historical compatibility code, migrations, comments/ADRs, and test fixtures that inject
  legacy rows.
- `pnpm e2e:phase2` depth scenario asserts the two-layer matrix (nested dispatch rejected,
  retired coordinator rejected, legacy coordinator parent cannot spawn). Real-model
  `scripts/e2e-agent.mjs` assertions check roles `{worker, verifier}`, zero non-main
  bubbles/cards, no child runs, and max tree depth 1.
- `acceptance-pipeline.ts` loses the coordinator branches; the worker pipeline behavior
  (graded verification, deterministic checks, repair caps, main presentation) is unchanged.
- Regression tests cover legacy coordinator handoff normalization, resume/redo rejection, and
  rejected `delegate_worker`/spawn coordinator input.

### Revision 2026-12-20 — ADR-0069 Phase 2 (`finish.publish_boards` bundle_dir)

Role matrix and acceptance ownership are unchanged. `finish.publish_boards[]` items now require exactly one of `html_path` (micro card) or `bundle_dir` (app bundle). The bundle path resolves a real non-symlink workspace directory, scans/validates files and limits statically, stores blobs in `data/bundles/<bundle-id>/blobs/<sha>`, runs stored-bundle verification plus managed-browser `verifyBundle`, records an `app_bundle` deliverable/board, and fails the item without publishing on any static/browser error. Only `main` presents the resulting delivery card.
