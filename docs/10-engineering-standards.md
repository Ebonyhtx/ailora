# 10 · Engineering Standards, Error Taxonomy & CI/CD Gates

> **Document Status**: Authoritative v3.2 (2026-12-29)  
> **Enforced By**: [`eslint.config.mjs`](../eslint.config.mjs), [`tsconfig.base.json`](../tsconfig.base.json), and [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

---

## 1. TypeScript & Module Discipline

1. **Strict Baseline (`tsconfig.base.json`)**:
   - `"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true`, `"noImplicitOverride": true`, pure ESM (`"module": "NodeNext"`).
2. **Forbidden Patterns**:
   - Zero `any` without an explicit `// justification: ...` comment.
   - Zero swallowed `catch {}` blocks—errors must be logged with structured context or mapped into a typed `AiloraError`.
   - Zero scattered `process.env` reads—validate environment variables once at boot using `zod` inside `apps/server/src/config/env.ts`.
3. **Unidirectional Layer Boundaries (Enforced by `eslint-plugin-boundaries`)**:
   - `packages/protocol`, `packages/design-tokens`, and `packages/model-option-map` → depend on zero other workspace packages (**zero JSX/DOM/RN imports**).
   - `services/sandbox-broker` & `services/ailora-runner` → depend only on `@ailora/protocol` (19 boundary elements total in `scripts/boundary-matrix.mjs`).
   - `apps/web/src/lib/core/` (former `@ailora/core`) → pure sync/stream/outbox/theme helpers depending only on `@ailora/protocol` & `@ailora/design-tokens` (**zero JSX/DOM imports**).
   - `apps/server`:
     - `interaction/` → calls `orchestrator/` commands and reads `db/` views; **MUST NOT** import `capabilities/` or `vault/` decryption.
     - `orchestrator/` → invokes `worker/`, `watch/`, `capabilities/`, `approval/`, `llm/`; **MUST NOT** import `interaction/` socket/UI internals.
     - `worker/` → invokes `capabilities/`, `approval/`, `llm/`; **MUST NOT** post directly to clients.
     - `watch/` → read-only over `db/`, `llm/`, `config/`, `protocol/`; **MUST NOT** mutate runs or message users.
     - `steward/` → reads `db/` + `llm/`, writes atomically via `db/`; **MUST NOT** push directly to clients bypassing `interaction/` triage hooks.
     - `approval/` & `vault/` → foundational enforcers; **MUST NOT** depend on `interaction/`, `orchestrator/`, or `steward/`.

---

## 2. Typed Error Taxonomy (`AiloraError`)

| Code Prefix | Domain | Retryable? | User-Facing UX Behavior |
| :--- | :--- | :--- | :--- |
| `ERR_AUTH_*` | Pairing / Device Token | No | Calm re-pairing prompt |
| `ERR_APPROVAL_*` | Missing / Expired / Mismatched 4-Tuple | No | Suspend Run & surface/re-issue Approval Card |
| `ERR_VAULT_*` | Locked Vault / Missing Handle | No | Guide user to unlock Vault or bind credential |
| `ERR_LLM_RATE_LIMIT` / `ERR_LLM_TIMEOUT` | Transient Model Gateway error | Yes (Fallback) | Silent backoff & fallback switch |
| `ERR_LLM_AUTH` / `ERR_LLM_INVALID` | Invalid key or model config | No | Halt chain immediately; calm shortcut to 设置 → 模型 |
| `ERR_SANDBOX_*` | Container OOM / timeout / broker fault | Bounded (`<=3`) | Escalate concisely with retry button |
| `ERR_SYNC_CURSOR_EXPIRED` | Client `since_seq` older than 30d | No (Resync) | Transparent snapshot resync |

---

## 3. SQLite Transaction & Migration Rules

1. **Forward-Only Immutable Migrations**: Shipped SQL files under `apps/server/src/db/migrations/` are **never edited after merge**; schema fixes require a new numbered forward migration. Startup enforces `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`.
2. **Atomic Multi-Table Writes**: Every state mutation touching `>1` table (including `claims` + `claim_versions` + trigger-queued `search_index_pending` → `claims_search_fts` + `event_log`, plus `claims_vec` once P2-4 lands) MUST execute inside `BEGIN IMMEDIATE ... COMMIT`.
3. **Checkpoint Deserialization & Filter Hardening (LangGraph / DBOS Lessons)**:
   - Checkpoint payloads in `run_checkpoints.state_json` MUST parse strictly via `JSON.parse` + `zod` schemas while rejecting prototype-pollution keys (`__proto__`, `constructor`, `prototype`)—never `eval` or arbitrary class revival (`CVE-2026-28277`).
   - All `claims` / `messages` / `runs` metadata queries MUST use `node:sqlite` bound parameters (or Drizzle once P2-4 lands); string-interpolated filter expressions are banned (`CVE-2025-67644`).
   - Side-effecting steps MUST reserve their `idempotency_key` in `run_steps` inside `BEGIN IMMEDIATE` **before** external dispatch and record external correlation IDs immediately upon return.

---

## 4. Structured Observability & Secret Redaction

- **`pino` Structured JSON**: Compact fields (`timestamp`, `level`, `trace_id`, `run_id`, `plane`, `event`, `duration_ms`).
- **Mandatory Redaction Sink**: Strips `Authorization`, `Cookie`, `x-api-key`, Bearer tokens, common provider key prefixes (`sk-*`, `ghp_*`, `AIza*`), and active Vault plaintext digests **before** logs or `run_incidents` hit disk. Verified by mandatory unit tests.
- **Structured Local Observability**: Runtime attribution lives in SQLite (`model_usage` per provider step, `run_steps`, `event_log`, `audit_logs`) and structured `pino` logs redacted by the secret-redaction serializer; no external telemetry/analytics beacons are shipped. The unused in-memory OTel GenAI adapter was removed on 2026-12-17 (no sink/consumer; it was an unbounded array with no exporter), and raw prompt/completion payloads are never persisted in logs (`LLM02` protection).

---

## 5. CI/CD Quality Gates ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml))

1. `pnpm install --frozen-lockfile`
2. `pnpm build` & `pnpm typecheck` (`tsc --noEmit` across workspace)
3. `pnpm lint` (ESLint flat config + `eslint-plugin-boundaries` + Prettier check)
4. `pnpm test` (Vitest unit, migration, security red-team, and sync tests)
5. `pnpm verify` (`check-public-repo`, `check-adr-index`, `check-boundaries`, `check-foundation` incl. pure-LF SQL migrations + integrity/FK + dead-table checks, `check-agents-docs`, `check-i18n`, `check-ui-primitives`, `check-design-tokens`, `check-user-copy`, `check-model-reasoning`, `check:schemas`)
6. `pnpm e2e:phase2` (deterministic agent-boundary & evaluator invariants), `node scripts/restore-drill.mjs --self-test`, and `node evals/run-evals.mjs` (18 offline runtime-contract gates)
7. **E2E & Release Budgets**: `node scripts/e2e-live.mjs --mode=smoke` (`S01–S21`), `pnpm e2e:extension`, `pnpm e2e:runner`, `apps/web` initial JS `<= 480 KiB` (`491,520 B`) gzip (ADR-0073), `ailora-core` image `<= 250 MB`, and real-model `pnpm e2e:agent` (`A01–A24`) when credentials are configured.
