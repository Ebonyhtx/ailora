# ADR-0119: Retire `drizzle-orm` Dual-Track & Unify on Native `node:sqlite`

- **Status**: Accepted (2026-12-31)
- **Domains**: DB / Steward / Config / Docs / Testing
- **Amends**: ADR-0001 (removes `drizzle-orm/node-sqlite` from the database stack), ADR-0115 (retires `drizzle-orm` while retaining all other 6 adopted OSS server libraries)

## 1. Context & Problem Statement

ADR-0001 originally reserved `drizzle-orm/node-sqlite` as an eventual typed query layer, and ADR-0115 activated it via a custom synchronous `node:sqlite` `DatabaseSync` adapter (`apps/server/src/db/drizzle.ts`) and hand-maintained table definitions (`apps/server/src/db/schema.ts`).

In practice, Ailora's SQLite workload relies heavily on raw SQLite features that Drizzle does not abstract cleanly—`BEGIN IMMEDIATE` transactions (`withImmediateTx`), recursive CTEs (`WITH RECURSIVE`), `FTS5` virtual tables and custom triggers, `json_extract` / `json_valid` expressions, `PRAGMA` maintenance, and forward-only pure-LF SQL migrations (`apps/server/src/db/migrations/0001_baseline.sql`..`0007_mailbox_soft_delete.sql`) as the sole DDL authority.

As a result:

1. **0.6% adoption dual-track**: Only 5 query sites across two Steward modules (`apps/server/src/steward/attention-gate.ts` and `apps/server/src/steward/heartbeat.ts`) used `createDrizzleDb(db)`, while >99% of server persistence runs directly on native `node:sqlite` `DatabaseSync` prepared statements.
2. **Schema drift & custom adapter maintenance**: `db/schema.ts` duplicated a subset of 13 tables by hand with no migration generation, while `db/drizzle.ts` carried a custom ~320-line session/savepoint adapter coupled to internal `drizzle-orm/*` subpaths.
3. **Unnecessary dependency & bundle surface**: Keeping `drizzle-orm` in `apps/server/package.json` added dependency maintenance and dual-track cognitive load for zero runtime or safety benefit over direct prepared `node:sqlite` statements.

## 2. Decision

1. **Unify on native `node:sqlite` (`DatabaseSync`) + FTS5**:
   - Native `node:sqlite` prepared statements (`db.prepare(...)`), `withImmediateTx` / `withImmediateTxIfNeeded`, and forward-only SQL migrations remain the sole database access and DDL layer.
   - `sqlite-vec` remains planned (`docs/09` Phase 2) and unaffected by this decision.
2. **Migrate the 5 remaining Drizzle call sites**:
   - Migrate `AttentionGate` (`getCapsuleItems`, `getDigestItems`, `coalesceCompletionAlert`) in `apps/server/src/steward/attention-gate.ts` and `Heartbeat` (`getActiveEngagementDeferUntilMs`, `hasUnhandledPendingApprovalOrCheckpoint`) in `apps/server/src/steward/heartbeat.ts` to direct parameterized `db.prepare(...)` statements with identical SQL semantics and transaction atomicity.
3. **Delete the Drizzle dual-track & dependency**:
   - Delete `apps/server/src/db/drizzle.ts` and `apps/server/src/db/schema.ts`, remove their re-exports from `apps/server/src/db/index.ts`, remove `drizzle-orm` from `apps/server/package.json`, and remove Drizzle-only test cases from `apps/server/src/__tests__/adr0115-batch4.test.ts`.
4. **Preserve all other ADR-0115 OSS libraries**:
   - All six remaining ADR-0115 server libraries (`@anthropic-ai/sandbox-runtime`, `fflate`, `croner`, `tldts`, `standardwebhooks`, `email-addresses`) and all their regression suites remain unchanged and active.

## 3. Consequences

- **Positive**: Eliminates the 0.6% ORM dual-track, removes ~540 lines of custom Drizzle adapter/duplicate table definitions and one top-level server dependency, removes schema-drift risk against SQL migrations, and keeps every server query on one uniform, zero-overhead `node:sqlite` pattern.
- **Compatibility**: Pure internal cleanup — zero SQLite schema migrations, zero wire-protocol or behavioral changes, and zero impact on backups or existing data.
