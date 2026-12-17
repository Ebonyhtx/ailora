# ADR-0054 · Concept and Data Convergence (Phase 3)

- **Status**: Accepted and implemented (2026-12-17)
- **Scope**: Protocol / DB / Orchestrator / Steward / Interaction / Web UI / Docs / Testing
- **Related**: ADR-0012 (boards), ADR-0022 (memory/steward), ADR-0033 (board bridge), ADR-0038 (attention budget — budget precedence amended here), ADR-0053 (authorization)

## 1. Decision

### 1.1 Boards converge on `html_app` and drop dead declarations (C4)

- `BoardManifestSchema` and `docs/schemas/board.schema.json` no longer declare client-side
  `data_bindings` or `allowed_actions`; the sandboxed `BoardBridge` remains the typed action
  surface and the host provides `board_state`.
- Migration `0029_board_kind_and_config_convergence.sql` rebuilds `boards` with
  `CHECK (kind = 'html_app')`, normalizes legacy `gallery`/`collection`/`dashboard`/`note` rows
  to `html_app`, strips dead `data_bindings`/`allowed_actions` keys from persisted
  `config_json`, and preserves rowids/indexes. Backup restore normalizes legacy board kinds
  and strips the same dead keys.
- Board HTML double-storage is retained only as a read fallback for legacy rows and app
  preview metadata; the library file remains the served source for `/api/library/:id/raw`.

### 1.2 Requests, attention and goal projection converge server-side (C5/C6)

- `spark_review` is removed from the writable `AttentionKind` union and web types; legacy DB
  CHECK rows remain read-only compatible and no new rows are written.
- `GET /api/requests` remains the single server-side dedupe/aggregation projection over
  approvals, checkpoints, cards and proposals.
- Goal runtime projection is owned by `GET /api/goals/:id/detail` (`derived_status`,
  `next_run_at`, `current_state`); the duplicate `attention_marker` field and frontend
  `resolveDerivedStatus`/`resolveNextRunAt` fallback projections are deleted.

### 1.3 Memory surface converges (C7/C11)

- The experimental `memory/inbox/*.md` ingestion and `/api/memory/inbox/*` routes were
  retired; pending claims stay out of recall and `/api/memory/claims/:id/explain` remains
  the lineage endpoint.
- `memory/ALIGNMENT.md` (frontmatter content + version) is the sole source of inferred
  alignment; `system_meta.alignment_synthesis_v1` / `alignment_version` are no longer read or
  written, and the settings/chat user edit path snapshots and bumps the file version in place.
- The Markdown projection of memories is written to `memory/memory-projection.md` so it no
  longer collides with the editable `identity_docs.MEMORY.md` card. Identity defaults are
  versioned code templates (`IDENTITY_TEMPLATE_VERSION`).
- Internal naming inside `steward/projector.ts` uses `goalLines` (C9); the outward tool name
  `manage_commitment` and UI `约定` copy remain stable for compatibility.

### 1.4 `system_meta` registry and one budget authority (C10)

- `config/system-meta.ts` is the key registry/helper module for persisted `system_meta`
  keys (`SYSTEM_META_KEYS`, `readSystemMeta`, `writeSystemMeta`, `updateSystemMeta`,
  `parseDailyBudgetDirective`). New code must reference the registry rather than raw literals.
- `ui_prefs_v1.max_proactive_per_day` is the single authoritative daily proactive budget.
  `update_preference` synchronizes an explicit budget directive from `PROACTIVE_PREFERENCES.md`
  into that key inside the same transaction; the Attention Gate no longer parses a second
  budget source. `user_state.interruption_budget_daily` remains legacy storage projected as the
  effective value in `/api/attention/capsule`, never read by runtime budget checks.

### 1.5 Model option rules become ordinary predicates (D1)

- `packages/model-option-map` no longer embeds a Restricted CEL evaluator. Rule `when`
  fields are typed deterministic predicate functions over `ModelOptionContext`; the 474-line
  `cel.ts` interpreter and its syntax/validation exports were deleted. Bundled 5-tier rule
  behavior and RFC 7396 merge-patch composition are unchanged and covered by predicate tests.

### 1.6 Model configuration persistence converges on `llm_providers_v2` (D2 foundation)

- `system_meta.llm_providers_v2` is the sole persisted model configuration. The tier-catalog
  and studio save paths normalize into V2 and delegate to `validateAndPersistProvidersV2`,
  which writes only `llm_providers_v2` inside `BEGIN IMMEDIATE` and deletes derived legacy
  shadow keys `llm_profiles_v1` / `llm_catalog_v1`.
- `loadModelConfigFromSingleSource` derives studio and tier catalog projections from V2.
  When V2 is absent, legacy keys remain readable as one-way compatibility fallback, and an
  unpersisted/injected tier catalog preserves its exact ordered route fallback lists.
- Remaining HTTP/UI projection routes (`/api/models/catalog`, `/api/models/studio`,
  `/api/settings/providers`) stayed compatible in this batch and were converged with one-time
  legacy-key migration in [ADR-0057](0057-model-config-single-source-api.md) (2026-12-18).

### 1.7 Web core merge, contract rename, capability catalog retirement and tooling (D8/D9/D13/D21/D22/D23/D24)

- `packages/core` (single consumer) was merged into `apps/web/src/lib/core/`; the workspace
  package, dependency, ESLint element and boundary rule were removed and the lockfile updated.
- `packages/protocol/src/runtime-v2.ts` was renamed to `content.ts` (same exported contract,
  no runtime `v2` surface).
- `orchestrator/capability-catalog.ts` and `/api/capabilities[/:id]` were removed (no UI
  consumer; connector policies and the self-handbook remain the authoritative capability docs).
- Wave-numbered test files were renamed by module concern (`plan-delivery`, `coding-loop`,
  `steward-lifecycles`, `browser-hardening`, `preapprovals`; web `a11y`, `copy`, `primitives`).
- Promptfoo was removed; `evals/run-evals.mjs` runs the same 18 offline deterministic gates
  in-process over `evals/local-harness.mjs` (which guards its CLI entrypoint). `pnpm eval`
  builds then executes the runner directly; no Promptfoo dependency remains.
- `.github/workflows/e2e.yml` runs `pnpm e2e:phase2` and `pnpm e2e:smoke` on a daily schedule
  and manual dispatch; the local pre-commit hook now runs only the staged public-repo check,
  leaving full gates to CI/release.

### 1.8 Single system timer, maintenance isolation and steward job retention (5.4-C1/A11/A12/A16)

- `orchestrator/system-timer.ts` provides one cooperative `setTimeout` chain for all system
  jobs (`ws.ping` 25s, `routine.tick` 2s, `maintenance` 10s, `steward.hourly_cycle` 1h).
  Each job runs independently with error isolation; the previous four independent
  `setInterval` loops in `main.ts` are removed. `RoutineScheduler` keeps its own
  misfire/timezone/lease-safe tick body.
- The maintenance pass isolates attention-expiry, watchdog enforcement and watch inspection
  in separate try/catch blocks, only flushes/drains when a transition occurred or queued runs
  exist, and routine ticks remain `next_run_at` driven via `RoutineScheduler`.
- The hourly steward cycle isolates every stage (housekeeping, dreaming, trash reminders,
  daily skill audit, look-candidates, Markdown projection, job retention) so one failure
  never skips the remaining stage work. `skill_audit` is idempotent once per local day rather
  than hourly.
- `steward_jobs` now has read-only `GET /api/steward/jobs?limit=` (`listStewardJobs`) and
  bounded retention (`pruneStewardJobs`, deletes completed/failed rows older than 30 days
  while preserving running leases), invoked by the hourly cycle.

## 2. Red lines preserved

No approval/payment/delete/send red line changes; no external content bypass; no new secret
storage; migration `0029` is forward-only and preserves all existing board rows and indexes.

## 3. Tests

- `apps/server/src/__tests__/db.test.ts`: migration `0029` normalizes legacy board kinds and
  strips dead config keys, rejects new non-`html_app` rows.
- `apps/server/src/__tests__/steward.test.ts` / `steward-lifecycles.test.ts`: alignment
  file single-source version/body, retired inbox endpoints/pending recall exclusion,
  budget directive synchronization, memory projection filename.
- `apps/server/src/__tests__/live-workflows.test.ts`, `worker.test.ts`: board manifest
  contract and KV state operations without dead declarations.
- `apps/web/src/__tests__/web.test.tsx`: goal projection fields/resolve fallback removed.
