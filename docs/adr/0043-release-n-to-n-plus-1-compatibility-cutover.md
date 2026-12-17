# ADR-0043: Release N → N+1 Compatibility Cutover & Release Gate

- **Status**: Accepted and implemented through release N+1 (2026-12-17)
- **Date**: 2026-12-17
- **Domain**: Interaction / Orchestrator / Steward / Watch / DB / Protocol / Testing / Release
- **Amends**: ADR-0041 §11 (legacy data compatibility window), ADR-0042 §Consequences, `AGENTS.md` Phase 5

## Context

ADR-0041 §11 freezes the **one-release compatibility window**:

- release **N**: legacy data shapes are readable only through a read-only adapter; old writes are
  disabled; no dual-write;
- release **N+1**: delete all legacy read adapters, legacy field reads, legacy compatibility tests,
  and legacy projection branches after backfill/archive, enforced by a release gate checking zero
  code references.

The 2026-12-16 audit (item B5) found that this mechanism did not actually exist:

- there was no release identity, no release-stage marker, no backfill/archive workflow, and no
  release gate — "release N" and "release N+1" were prose only;
- `run_handoffs` remained a live dual write/read table: `persistStructuredHandoffRow` and
  `HandoffStore` wrote both legacy free-text columns (`goal`, `summary_md`, `artifacts_json`,
  `evidence_json`, ...) and `structured_json`, and read both;
- legacy read projection adapters for messages/events/summaries/plans/steps existed without a
  deletion gate or a data cleanup path;
- `boards.config_json` still duplicated `source_run_id`/`deliverable_key` while queries kept a
  JSON-payload fallback alongside the new columns;
- there was still a temporary behavior rollback switch (`AILORA_LEGACY_SEMANTIC_ROUTER=1`) even
  though ADR-0041 §11 forbids behavior fallback switches for new Runs.

Without a concrete cutover mechanism, "delete the adapters at N+1" would be undefined: it cannot
be proven which data is migrated, what is safe to delete, or when the gate may pass.

## Decision

### 1. Release identity, stage marker, and single manifest

1. Add a machine-checked manifest at repository root: `compat-release.json`.
   - `schema_version`: `"ailora.compat-release.v1"`.
   - `stage`: `"N"` or `"N+1"` — the release stage of the checked-out code.
   - `legacy_adapters`: files/symbols allowed to read old data shapes **only** in stage `N`.
   - `deletion_targets`: files/symbols/SQL patterns/old compatibility tests that **must not exist**
     in stage `N+1`.
   - `migration_allowlist`: the one-time backfill/archive module and CLI script allowed to read
     legacy storage; these are migrations, never runtime read adapters.
   - `covered_data`: the legacy datasets and fields covered by backfill/archive.
2. Add protocol constant `COMPAT_RELEASE_STAGE` (same value as manifest `stage`); the gate rejects a
   mismatch.
3. Add forward migration `0019` with:
   - canonical `subagent_handoffs` table (single structured handoff source of truth + operational
     delivery fields `presentation_title`, `presentation_text`, `content_hash`, `acceptance`,
     `freshness_json`, `suggested_delivery`, `decision`, `delivery_status`, timestamps);
   - `legacy_data_archive` table (`dataset`, `entity_id`, `payload_json`, `sha256`, `archived_at`;
     unique `(dataset, entity_id)`);
   - singleton `compat_cutover` table (`stage`, `legacy_backfill_completed_at`,
     `archive_completed_at`, `verified_at`, `updated_at`).
4. Release stage is fail-closed at startup:
   - every server startup runs the idempotent `runCompatCutover(db)` after migrations;
   - it backfills/archives covered legacy rows, verifies completeness, and records timestamps in
     `compat_cutover`;
   - if migration/archival/verification fails, startup aborts and does not serve requests;
   - the DB `compat_cutover.stage` must match `COMPAT_RELEASE_STAGE` before serving.

### 2. Release N contract (read-only adapters, old writes off, no dual-write)

1. **New protocol writes only canonical shapes:**
   - handoff writes go only to `subagent_handoffs`; `run_handoffs` receives **no** new writes;
   - `structured_json` is the sole handoff source of truth; artifacts/evidence/brief/status are
     derived from it instead of being mirrored into legacy free-text columns;
   - new message/event/step/plan/summary writes store canonical projected text at the write
     boundary; U+FFFD explicit-mention behavior uses the private marker during release N only;
   - `boards.source_run_id` and `boards.deliverable_key` live only in columns; new config payloads
     do not duplicate them.
2. **Legacy reads are read-only adapters:**
   - old `run_handoffs` rows are read through a read-only adapter (never updated/deleted);
   - old message/event/summary/plan/step rows and old board payloads are projected read-only through
     the version-N adapters;
   - adapters never mutate the database and never become a behavior fallback: new Runs never use
     legacy presenter/validator/SOP direct-send or legacy semantic routing.
3. **Backfill/archive (`interaction/compat-cutover-migration.ts`, CLI
   `scripts/compat-cutover.mjs`):**
   - archives every legacy `run_handoffs` row verbatim in `legacy_data_archive` (dataset
     `run_handoffs`). Legacy rows are **not** synthesized into a `SubagentHandoff`: the old shape
     lacks structured fields (`agent_role`, `deliverable_manifest`, `failure_class`, evidence
     records), so fabricating one would be dishonest. Release N keeps the read-only adapter for
     display; release N+1 archives the raw rows and removes the adapter;
   - canonicalizes legacy persisted text fields (Ailora messages, `message.created` event payloads,
     `runs.summary_md`, `run_steps.name`/`detail_md`, `run_plan_steps.title`/`summary`/
     `acceptance_criterion`, `thread_summaries.summary_md`, watch finding summaries) and archives
     original rows in `legacy_data_archive`;
   - backfills/verifies board `source_run_id`/`deliverable_key` columns from legacy config payloads
     and removes the duplicated keys from live config (original row archived);
   - archives pending legacy `attention.run_completed` router signals and marks them done;
   - is idempotent and supports `--status`, `--backfill`, `--verify`.
4. Release N does not delete old data tables; it freezes them read-only.

### 3. Release N+1 contract (deletion after backfill/archive)

1. `run_handoffs` is renamed to `legacy_run_handoffs_archive` and is archive-only; runtime code has
   zero reads/writes of the old table or old field names.
2. Delete every legacy read adapter, old field read branch, and old compatibility test listed in
   `compat-release.json.deletion_targets`, including:
   - legacy handoff adapter and legacy `run_handoffs` queries;
   - message/event/summary read-projection adapter (`message-projection.ts`) and marker stripping;
   - plan/step/watch read projection branches whose data is now canonicalized by backfill;
   - board `config_json` source-run lookups and JSON fallback queries;
   - the `AILORA_LEGACY_SEMANTIC_ROUTER` behavior rollback flag and `legacy-semantic-router.ts`;
   - old compatibility tests for those shapes.
3. `compat-release.json.stage` becomes `"N+1"`; `scripts/check-compat-release.mjs` (wired into
   `pnpm verify`) fails the build if any deletion target still exists or any retired symbol/SQL
   pattern is referenced outside the migration allowlist.
4. The one-time migration module/CLI remains allowlisted to convert an old database directly to
   N+1; after conversion the DB records `stage = 'N+1'` and `verified_at`. Any data not covered by
   the migration requires a new ADR with covered data and deletion release; no open-ended adapter.

### 4. Delivery procedure and deletion ledger

Phase 5 ships two gated commits so the cutover is real, not retroactive prose:

1. **Release N commit**: remove dual-write (canonical `subagent_handoffs`; old table frozen),
   implement backfill/archive and the release gate with `stage = "N"`; old read-only adapters remain.
2. **Release N+1 commit**: delete adapters/old reads/old compatibility tests, rename the old table to
   archive, set `stage = "N+1"`, and make the release gate enforce zero references.

The Phase 5 delivery report lists every deleted file/rule/line; any retained legacy-looking path
must state a non-regression reason (for example, old runs without plans keep the documented
`run_steps` footprint fallback per ADR-0027, which is a product fallback over canonical data, not an
old data-shape encoding).

### 5. Implementation status (Phase 5, 2026-12-17)

Release N shipped as local commit `a119b99` (`feat(agent): establish release N compat cutover and canonical handoffs`): it added `compat-release.json` (stage `N`), the protocol stage constant, `scripts/check-compat-release.mjs`, migration `0019_compat_cutover_n.sql` (`subagent_handoffs`, `legacy_data_archive`, `compat_cutover`), the idempotent `runCompatCutover` backfill/archive/verify path (`interaction/compat-cutover-migration.ts`, CLI `scripts/compat-cutover.mjs`), canonical-only handoff writes to `subagent_handoffs`, and the release-N read-only adapter. That commit deleted `apps/server/src/interaction/legacy-semantic-router.ts` (77 lines) and the `AILORA_LEGACY_SEMANTIC_ROUTER` env/config rollback switch.

Release N+1 (this change) completes the cutover:

- **Stage and gate**: `compat-release.json.stage = "N+1"`, `packages/protocol/src/compat.ts` `COMPAT_RELEASE_STAGE = 'N+1'`, `legacy_adapters: []`. `scripts/check-compat-release.mjs` runs in `pnpm verify` and fails if any of the 7 deletion targets (`legacy-handoff-adapter.ts`, `legacy-semantic-router.ts`, `message-projection.ts`, `steward/triage.ts`, and the retired `$.source_run_id` board `config_json` patterns in `orchestrator/run-worker.ts`, `orchestrator/acceptance-pipeline.ts`, `worker/builtin-agent.ts`) exists or any of the 12 retired symbols/patterns is referenced outside `migration_allowlist` (`compat-cutover-migration.ts`, `compat-cutover.test.ts`, `scripts/compat-cutover.mjs`, `apps/server/src/db/migrations/`).
- **Migrations**: `0020_run_recovery_state.sql` rebuilds `runs` to add `'interrupted'` to the status check and `recovery_state_json TEXT NOT NULL DEFAULT '{}'`, preserving rowids, foreign keys, indexes and `v_active_runs`, guarded by `-- @requires-foreign-keys-off` with `PRAGMA foreign_key_check` inside the same migration transaction before `COMMIT`. `0021_legacy_handoff_archive.sql` renames `run_handoffs` to `legacy_run_handoffs_archive` and records `compat_cutover.stage = 'N+1'`.
- **Deleted files in N+1**: `apps/server/src/steward/legacy-handoff-adapter.ts` (105 lines) and `apps/server/src/interaction/message-projection.ts` (107 lines). Removed legacy projections/rules include `reconcileRunCompletion` in `steward/triage.ts`, board JSON fallback queries in `orchestrator/built-in-sops.ts`/`orchestrator/acceptance-pipeline.ts`/`worker/builtin-agent.ts`, legacy `run_handoffs` reads/writes in `steward/handoff.ts` (now exclusively `subagent_handoffs`), worker internal legacy prompt fields (`worker/context-compaction.ts`, `worker/run-state.ts`), and raw `run_steps.name` loop-finding leakage in `watch/observer.ts`. Non-regression retained entries remain exactly the three declared items in `compat-release.json` (`watch/plan-projection.ts` `legacy_steps`, backup `legacy_json`, workspace-tools leading-slash source tags).
- **Startup recovery**: server startup immediately runs `runStartupRecovery` in one `BEGIN IMMEDIATE` transaction after the compat cutover. Every unfinished run (`queued`/`running`/`awaiting_approval`/`paused`) becomes `interrupted` with `recovery_state_json` recording the previous status, reason (`startup_restart` or `legacy_upgrade` for pre-route-mapping runs without `route_mapping_version`), `legacy_protocol`, and timestamp; running steps become `interrupted` (`ERR_RUN_INTERRUPTED`), active streams fail with `ERR_SERVER_RESTART`, and open browser sessions close with `end_reason = 'restart'`. Artifacts, checkpoints, handoffs and workspaces are preserved; the sweep is idempotent, never calls an LLM, and never auto-resumes. `main` may `resume` (interrupted → running with `resume_pending`, checkpoint continuation and optional steer instruction, cascade-resuming interrupted descendants) or `redo` (fresh queued run under the new protocol copying intent/criteria/constraints/scope/lineage, cancelling the interrupted source with `redone_as_run_id`). Both are available through `POST /api/runs/:id/resume` (`{mode:'resume'|'redo', instruction?}`) and `steer_worker action='resume'|'redo'`; an approval decision on an interrupted linked run resumes or cancels it with progress/audit updates. `housekeeping` protects interrupted task workspaces.
- **Five progress states**: `ProgressStateSchema = 'working'|'checking'|'awaiting_user'|'needs_attention'|'idle'` is published as a strict `progress.state` WS frame (`state`, `updated_at`, optional nullable `active_run_id`) driven by runtime events (not subagent prose): root/worker execution and retry/repair transitions, deterministic check and verifier dispatch (`checking`), approval/question waits (`awaiting_user`), billing-pause/verifier-unavailable/run-failure (`needs_attention`), and terminal `idle`. `ThreadProgressCoordinator` applies priority (`needs_attention > awaiting_user > checking > working > idle`), immediate upgrades, minimum dwell (default 220ms) on downgrades, dedupe, and settled attention that persists until a new run starts. Web multiplexer consumes the frame; `TopCompanionBar`/`CompanionPanel` project it with `data-progress`, localized captions and existing presence visuals without failure flashes during retries. `pnpm e2e:phase2` and real-model E2E assert state sequences, fixed-key-only reasons, no subagent copy, and desktop/mobile screenshots.
- **B5 closure**: `run_handoffs` no longer exists as a live table (archive-only after 0021); there is no dual write/read, no runtime read adapter, and no old-field fallback outside the one-time migration allowlist. `compat_cutover.stage` is `N+1` for both fresh and upgraded databases.

## Verification

- Release gate (`scripts/check-compat-release.mjs`, part of `pnpm verify`):
  - stage/manifest/constant consistency;
  - stage N: every active adapter exists and no runtime write to frozen `run_handoffs`;
  - stage N+1: every deletion target is absent, zero retired symbols/SQL references outside
    migration allowlist, old compatibility test files removed.
- Runtime tests:
  - startup cutover backfills/archives legacy handoff/message/event/board/plan fixtures
    idempotently and leaves canonical rows readable;
  - startup fails closed when cutover verification fails;
  - N+1 fresh DB and upgraded DB serve reads without any legacy adapter;
  - old `run_handoffs` rows are only read by the migration module in N+1.
- Existing gates: `pnpm build`, `typecheck`, `lint`, `test`, `verify`, `eval`, `e2e:phase2`,
  `e2e:smoke`, real-model `e2e:agent` + desktop/mobile screenshots.

## Consequences

- "Release N" and "Release N+1" become machine-enforced states with backfilled/archived data and a
  CI release gate; deleting adapters is only legal after the N cutover and gate are in place.
- `run_handoffs` stops being a dual-write table; `subagent_handoffs` is the canonical structured
  handoff store, and legacy handoff rows are archived rather than mutated.
- Legacy data remains readable during release N, and release N+1 has no open-ended compatibility
  layer: any further retention requires a new ADR with explicit covered data and deletion release.
