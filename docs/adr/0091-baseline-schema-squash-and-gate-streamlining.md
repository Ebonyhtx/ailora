# ADR-0091: Baseline Schema Squash, Dead-Table Removal, and Gate Streamlining

- **Status**: Accepted and implemented (2026-12-26)
- **Domain**: DB / Protocol / Interaction / Steward / Operations / CI / Testing
- **Amends**: ADR-0043 (retires N → N+1 cutover scaffolding post-cutover), ADR-0070 (`thread_summaries` table removed while retaining legacy backup JSON import), ADR-0077 (drops superseded `messages_fts` and `claims_fts` tables in favor of CJK bigram projections)

## Context

Over 46 sequential SQLite migrations (`0001_initial.sql` through `0047_email_accounts.sql`), Ailora accumulated 10 dead or archival tables (`registry_pins`, `skills`, `compat_cutover`, `legacy_data_archive`, `legacy_run_handoffs_archive`, `mcp_servers`, `skill_registry`, `thread_summaries`, `messages_fts`, `claims_fts`), startup full-table scans from the completed ADR-0043 N→N+1 compatibility cutover (`runCompatCutover`), dual FTS5 writes to unqueried `unicode61` shadow tables, and migration-only SQLite UDFs (`ailora_sha256_hex`) kept solely for historical upgrade backfills.

At the same time, pre-release CI ran static verification gates (`check-compat-release.mjs` against a completed `stage: "N+1"` cutover, plus archived HTML prototype link checks in `check-foundation.mjs`), while deterministic runtime invariants (`pnpm e2e:phase2`), SQLite restore drills (`scripts/restore-drill.mjs --self-test`), and offline runtime-contract evals (`evals/run-evals.mjs`) were excluded from pull-request CI.

Because Ailora is pre-1.0 with no external production installations requiring incremental upgrades from historical pre-baseline databases, carrying 46 historical upgrade files and retired compatibility scaffolding slows every cold start, test fixture, and schema change without providing user value.

## Decision

1. **Single Clean Baseline Migration (`0001_baseline.sql`)**:
   - Replace `0001_initial.sql`..`0047_email_accounts.sql` with a single forward-only baseline migration `apps/server/src/db/migrations/0001_baseline.sql` containing all 70 active tables (66 core tables + 4 CJK FTS5 virtual tables `messages_search_fts`, `claims_search_fts`, `library_search_fts`, `workspace_search_fts`), 2 views (`v_active_runs`, `v_run_cost`), 87 indexes, and 29 triggers.
   - Structurally verify 1:1 parity against the 46-migration end-state schema (columns, types, defaults, `NOT NULL`, `STRICT`, foreign keys, indexes, views, triggers) with `PRAGMA foreign_keys = ON`, `PRAGMA integrity_check = ok`, and `PRAGMA foreign_key_check = []`.
   - Remove the 10 dead/archival tables: `registry_pins`, `skills`, `compat_cutover`, `legacy_data_archive`, `legacy_run_handoffs_archive`, `mcp_servers`, `skill_registry`, `thread_summaries`, `messages_fts`, and `claims_fts`.
   - Remove the migration-only `ailora_sha256_hex` UDF from `db/migrate.ts` and `scripts/check-foundation.mjs`, and update `user_state` seeding in `migrate.ts` to match the canonical post-cleanup schema.

2. **Retire Completed ADR-0043 Cutover Scaffolding & Dead Shadow Writes**:
   - Delete `apps/server/src/interaction/compat-cutover-migration.ts`, `scripts/compat-cutover.mjs`, `scripts/check-compat-release.mjs`, `compat-release.json`, and `packages/protocol/src/compat.ts`.
   - Remove `runCompatCutover(db)` from `main.ts` startup and remove dead SQL writes/deletes targeting `messages_fts`, `claims_fts`, `thread_summaries`, `mcp_servers`, and `skill_registry` across `workspace-service.ts`, `main-turn-router.ts`, `threads-routes.ts`, `run-worker.ts`, `claims.ts`, `dreaming.ts`, `housekeeping.ts`, `system-routes.ts`, `plugin-store.ts`, and `backup.ts`.
   - Preserve legacy backup JSON portability: `backup.ts` continues to export `thread_summaries: []` for format compatibility and converts historical backup JSON `thread_summaries` payloads into `thread_episodes` during restore.
   - Preserve disk-based `workspace/custom-skills` migration inside `PluginStore.migrateLegacySkills()`.

3. **Streamline Verification Gates & Strengthen PR CI**:
   - Update `scripts/check-foundation.mjs` to enforce unconditional `PRAGMA integrity_check` and `PRAGMA foreign_key_check` after every migration, assert all 10 purged tables stay absent from the baseline schema, and drop link-scanning of archived HTML prototypes while keeping the official website prototype-leak check intact.
   - Remove `check:compat`, `compat:cutover`, and `check-compat-release.mjs` from `package.json`.
   - Update `.github/workflows/ci.yml` to run `pnpm build` before `pnpm verify` and execute `pnpm e2e:phase2`, `node scripts/restore-drill.mjs --self-test`, and `node evals/run-evals.mjs` on every PR and push to `main`.

## Consequences

- **Positive**: Cold startup no longer runs 46 DDL migrations or a full-table compat cutover scan; every test fixture initializes cleanly in one pass; every message/claim write avoids redundant unqueried FTS5 churn; PR CI now validates real runtime invariants, SQLite restore drills, and offline evals alongside static gates.
- **Migration Note**: Local pre-baseline development databases must be wiped or reset cleanly before booting against `0001_baseline.sql`. Future schema changes append monotonically from `0002_*.sql` forward.
