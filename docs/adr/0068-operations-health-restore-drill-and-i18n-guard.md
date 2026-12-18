# ADR-0068 · Operations Health Surface, Restore Drill, Required Docker Integration & i18n Guard

- **Status**: Accepted (2026-12-19); implemented in Phase 5.1 (operations/CI) and Phase 5.2 (i18n scanner)
- **Scope**: Steward / Interaction / Config / Protocol / Deploy / CI / Web UI / Docs / Testing
- **Related**: ADR-0066 (sandbox deployment), ADR-0067 §2.4–2.5 (operations and i18n decision), ADR-0036 (prompt-cache budget), ADR-0044 (UI design system)

## 1. Context

ADR-0067 §2.4–2.5 decided the operations and i18n direction but left several implementation choices open:

- Whether `/healthz` should expose exact disk percentages, SQLite sizes and Litestream lag, or stay lightweight/public while detailed diagnostics require authentication.
- Where the 80%/90% disk thresholds and database path live so housekeeping, health diagnostics and restore tooling cannot drift apart.
- How a Litestream sidecar exposes replication lag without adding credentials or failing startup when backup is not configured.
- How restore drills prove integrity (and clean up) without manual `sqlite3` commands or leaking row content into CI logs.
- How Docker integration tests distinguish "Docker unavailable in this environment" from a silent skip in CI where Docker is required.
- How to prevent the web client's inline locale branches from regrowing after the Phase 5.2 cleanup while keeping the initial JS gzip budget fixed at 307,200 B.

## 2. Decision

### 2.1 Public `/healthz` vs authenticated `/api/system/health`

- **`GET /healthz` remains lightweight and unauthenticated** for container liveness/readiness probes. It returns only `{ ok, brain, journal_mode, active_runs, sandbox_ready, disk_state, litestream_configured }`; `disk_state` is one of `ok | warn | crit | unknown`, and `litestream_configured` is a boolean. It never returns filesystem paths, exact percentages, byte counts, lag values, URLs, or secrets.
- **Detailed operational metrics live behind the existing authenticated `/api/*` middleware at `GET /api/system/health`**, validated by `OpsHealthResponseSchema` from `@ailora/protocol`:
  - `disk: { usage_pct, warn_pct, crit_pct, state }` (`usage_pct` may be `null` when `statfs` is unavailable; `state` is then `unknown`).
  - `sqlite: { database_bytes, wal_bytes }` from the canonical `dataDir/data/ailora.db` and `-wal` paths.
  - `litestream: { configured, lag_sec }`.
  - `sandbox_ready`, plus the same `ok/brain/journal_mode/active_runs` fields.
- The web UI does not render these raw values; no non-editable Settings rows are added (ADR-0029/0033).
- One module (`steward/disk-metrics.ts`) owns `DISK_WARN_PCT = 80`, `DISK_CRIT_PCT = 90`, `workspaceDatabasePaths`, `computeDiskUsagePct`, `diskStateForPct`, `getDiskHealth`, `getSqliteFileMetrics` and the housekeeping `defaultDiskUsedRatio`; `steward/housekeeping.ts` uses the same thresholds and database path. Housekeeping cache cleanup skips `cache/packages` and `cache/package-cache` so the broker package cache is never purged.
- `LITESTREAM_METRICS_URL` (optional URL) enables `LitestreamStatusProbe` in core. The probe polls every 60s (1.5s timeout) without blocking startup. It accepts JSON `{ "lag_sec": number }` or Prometheus `litestream_[replication_|replica_]lag_seconds <value>`; an unreachable/non-2xx/unconfigured endpoint reports `{ configured: false, lag_sec: null }`, and a reachable endpoint without a recognized metric reports `{ configured: true, lag_sec: null }`. Probe logs never include URLs or credentials. The opt-in `deploy/litestream.yml` template enables Litestream's metrics listener on `0.0.0.0:9090`; compose forwards the optional `LITESTREAM_METRICS_URL` env var to core with an empty default (`${LITESTREAM_METRICS_URL:-}`), so operators set `LITESTREAM_METRICS_URL=http://litestream:9090/metrics` (for example in `.env`) when running `--profile backup`.

### 2.2 Restore drill (`scripts/restore-drill.mjs`)

- Node 24 `node:sqlite`, no external `sqlite3` dependency. Modes:
  - `--db <sqlite-file>`: opens the source read-only with `node:sqlite` and creates a transaction-consistent temporary copy via `VACUUM INTO`, so it is safe while a WAL-mode core is running (no raw `copyFileSync` of the database or `-wal`/`-shm` sidecars) and verifies the copy.
  - `--litestream-config <file>` with optional `--litestream-db-path` (default `/var/lib/ailora/data/ailora.db`) and `--litestream-bin` (default `LITESTREAM_BIN` or `litestream`): runs `litestream restore -config <file> -o <temp>/ailora.db <db-path>` and verifies the restored copy.
  - `--self-test`: creates valid, corrupt, foreign-key-violating and live WAL-mode (open writer, uncheckpointed rows) fixtures in a temporary directory and asserts each check result plus error redaction.
- Every mode checks `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check` has zero violations, and reads row counts for `threads`, `claims`, and `audit_logs`. Any failure exits nonzero with a compact stderr JSON object.
- The temporary directory is always removed in `finally`; success output is one JSON object (`ok`, `mode`, `integrity`, `foreign_keys`, `counts`, `cleaned`, `duration_ms`) with no row content and no database path. The script never prints passphrases or replica credentials; Litestream inherits operator-provided environment/config.
- Nightly/manual CI job `.github/workflows/e2e.yml` runs `node scripts/restore-drill.mjs --self-test` with read-only permissions, SHA-pinned actions and no secrets.

### 2.3 Required Docker integration mode and CI

- `services/sandbox-broker/src/__tests__/sandbox-image.integration.test.ts` treats `AILORA_REQUIRE_DOCKER_INTEGRATION=1` as a hard requirement: when set and Docker or `DEFAULT_SANDBOX_IMAGE` is unavailable, the test fails (no skip). Without the env var, local runs may skip when Docker is absent.
- `pnpm e2e:docker-integration` (CI job in `.github/workflows/e2e.yml`) builds `deploy/docker/Dockerfile.sandbox` as `ghcr.io/ebonyhtx/ailora-sandbox:latest` (`DEFAULT_SANDBOX_IMAGE`) and runs the broker tests with `AILORA_REQUIRE_DOCKER_INTEGRATION=1`. The job uses no secrets and read-only permissions.

### 2.4 i18n cleanup guard and fixed JS budget

- `apps/web/src/lib/i18n.ts` aggregates the shared copy domains (`common`, `errors`, `chat`, `collection`, `watch`, `footprint`); the large settings/model dictionaries live in `apps/web/src/lib/copy/{settings,models}.ts` and are composed by the lazy `settings-bundle.ts` (`getSettingsCopy`) so they load with `SettingsDialog` instead of the initial chunk. Domain modules use typed ZH/EN key parity (TypeScript rejects missing/extra keys). Production UI code migrates inline `isEn ?` / `locale === 'en-US'` branches and inline bilingual literals to `copy.*`; helper copy (`formatCronHuman`, `formatCommitmentCadence`, `search-index`, `capability-labels`) accepts locale/copy rather than reading global state or duplicating branches.
- `scripts/check-i18n.mjs` scans production web UI modules (excluding `i18n.ts`, the typed ZH/EN dictionary files under `lib/copy/` other than the lazy `settings-bundle.ts`, and tests) for locale-branch patterns and hardcoded copy across string/template literals, JSX text/expression containers, user-facing attributes, and UI-labelled object properties. Narrow technical exclusions cover CSS classes/inline styles, HTML/JS/PDF syntax blobs, JSON/code templates, selectors, MIME types, URLs, identifiers, comparisons, and brand/model/numeric tokens. `scripts/i18n-allowlist.json` tracks explicit exceptions with exact occurrence counts (currently three internal invariant error strings); stale entries, count mismatches, or overflow fail the guard. `pnpm verify` runs the scanner self-test and scan so regressions fail the gate. English render tests exercise Settings shell tabs, appearance/usage/memory/plugins/security/models/devices sections, ModelEditModal, SearchDialog, CheckpointCard, ChatStream approval slip, CommitmentDetailDialog, OnboardingHero/model presets, Collection and Watch workspaces with `locale="en-US"` and assert no unexpected Chinese fallback text; `copy.test.ts` also compares recursive ZH/EN key parity across the full lazy Settings bundle and checks localized upload-date formatting.
- **The initial JS gzip budget stays 307,200 B** (no increase). If new copy pushes the initial bundle over, split by domain/lazy-load; if still over, stop and report rather than exceed or raise the budget.

## 3. Consequences

- Health checks stay cheap and non-sensitive for probes; operators get exact metrics only with credentials.
- One threshold/database-path authority removes the housekeeping 80/90 drift and wrong database path.
- Restore drills become reproducible in CI and runbooks without reading row content or leaving temp files.
- Docker integration failures in CI cannot hide behind conditional skips.
- Locale regressions and bundle growth become explicit gate failures.

## 4. Tests

- `ops-health.test.ts`: shared 80/90 threshold module, statfs injection/unknown fallback, Litestream JSON/Prometheus parsing and unconfigured/unreachable/non-2xx/no-metric states, housekeeping database path and package-cache protection.
- `live-workflows.test.ts`: `/healthz` exposes only lightweight fields and no exact metrics; `/api/system/health` requires authentication and returns schema-validated detailed metrics.
- `restore-drill.test.ts`: self-test (including live WAL snapshot), valid snapshot counts, live open-WAL writer snapshot consistency, corrupt/foreign-key/missing-schema/missing-file failures, missing Litestream config, no content in output.
- `sandbox-image.integration.test.ts` + CI workflow: required-mode failure and real Docker job.
- `check-i18n.mjs` self-test (17 synthetic cases incl. JSX expression containers, UI-labelled object properties, CSS/JSON technical exclusions, allowlist validation) + scan with exact counted allowlist, `copy.test.ts` ZH/EN recursive key parity + localized upload dates, web English render tests (`english-render.test.tsx`: Settings shell tabs, memory/plugins/appearance/usage/security/models/devices sections, ModelEditModal, SearchDialog, CheckpointCard, ChatStream approval slip, CommitmentDetailDialog, OnboardingHero + model presets, Collection and Watch workspaces), `deployment-config.test.ts` bootstrap `.env` `DOCKER_GID` preservation/override, `audit:ui --strict` build budget check.
