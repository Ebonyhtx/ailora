# ADR-0057 · Model Configuration Single Source, API Convergence & One-Time Legacy Migration

- **Status**: Accepted and implemented (2026-12-18)
- **Scope**: LLM Gateway / Config Store / Interaction API / Backup / Web UI / Eval & E2E scripts / Docs / Testing
- **Related**: ADR-0054 §1.6 (persistence foundation), ADR-0033 (progressive model editor), ADR-0055 (model usage attribution)

## 1. Context

ADR-0054 §1.6 made `system_meta.llm_providers_v2` the only persisted model configuration and
derived `ModelStudioConfig` / `TierCatalog` projections in memory, but the HTTP surface and web
client still carried the three representations separately:

- `GET /api/models/config` returned `catalog` + `studio`;
- `PUT /api/models/catalog` and `PUT /api/models/studio` remained separate write endpoints;
- `GET/PUT /api/settings/providers` duplicated the `providers_v2` contract;
- the web `ModelsSection` reimplemented `buildFallbackV2FromStudio` / `toLegacyStudio` and
  hydrated a second `providersState` request;
- legacy `llm_catalog_v1` / `llm_profiles_v1` rows were only read as a fallback, never migrated
  and removed in the background;
- scoped settings backups omitted model configuration.

## 2. Decision

1. **One persisted and one API source: `llm_providers_v2`.**
   - `GET /api/models/config` returns `{ vault_unlocked, configured_handles, providers_v2 }`.
   - `PUT /api/models/config` accepts `{ providers_v2, inline_secrets? }` and returns the same
     canonical shape (plus `ok: true`). A deprecated `studio` input field remains accepted only
     as a boundary compatibility alias and is converted to `providers_v2` before validation and
     persistence; supplying both or neither is rejected with `ERR_VALIDATION`.
   - `POST /api/models/quick-setup` and `PUT /api/models/config` both persist through
     `ModelGateway.updateProvidersV2Config` / `validateAndPersistProvidersV2`, which writes only
     `llm_providers_v2`, records a `config_snapshots` row, and deletes legacy shadow keys inside
     `BEGIN IMMEDIATE`.
   - `PUT /api/models/catalog`, `PUT /api/models/studio`, and `GET/PUT /api/settings/providers`
     are removed; their legacy write helpers (`validateAndPersistTierCatalog`,
     `validateAndPersistModelStudio`, `updateCatalog`, `updateStudioConfig`) are deleted.
   - `TierCatalog` / `ModelStudioConfig` remain internal, derived, read-only projections used by
     gateway readiness/routing and `GET /api/vault/credentials`; they are never persisted or
     accepted as independent write sources.
   - The gateway holds one `PersistedModelConfig` snapshot (`providersV2`, `studio`, `catalog`)
     and exposes `reloadModelConfig()` for post-restore refresh.

2. **One-time legacy migration in the backend.**
   `migrateLegacyModelConfig(db)` runs on `ModelGateway` construction and reload:
   - If a valid `llm_providers_v2` exists, stale `llm_profiles_v1` / `llm_catalog_v1` rows are
     deleted with an `llm.providers_v2.legacy_keys_pruned` audit entry.
   - If v2 is absent or corrupt and valid legacy studio/catalog rows exist, they are converted
     to v2, persisted with a `config_snapshots` row (`legacy_model_config_migration`) and
     `llm.providers_v2.migrated` audit entry, then the legacy keys are deleted.
   - Invalid legacy payloads are left untouched and the read fallback preserves the existing
     fallback-catalog behavior (no destructive cleanup on unparseable data).

3. **Web convergence.**
   `ModelConfigState` is `{ vault_unlocked, configured_handles, providers_v2 }`.
   `ModelsSection` receives `modelConfig` and one `onSaveModelConfig` callback; the legacy
   fallback/conversion helpers, `providersState`, and separate provider-state hydration are
   deleted. The progressive model editor (smart match, manual overrides, cache read/write
   pricing, capability toggles) is unchanged.

4. **Backup restore includes canonical model configuration (without secrets).**
   The `settings` backup snapshot carries `model_config` (validated `ProvidersConfigV2`, no raw
   keys or secrets). Restore writes `llm_providers_v2`, removes legacy shadow keys, records a
   `config_snapshots` row (`backup_restore`), and the backup restore endpoint calls
   `gateway.reloadModelConfig()` so runtime projections are current immediately. Old backups
   without `model_config` leave the current model configuration untouched.

5. **Evaluation and real-model E2E setup.**
   `scripts/e2e-live.mjs` and `scripts/e2e-agent.mjs` seed via `PUT /api/models/config` (legacy
   studio-shaped seed remains accepted), and A14 derives the active model from canonical
   `providers_v2`.

## 3. Security & Red Lines

- No raw secrets are added to API responses, backups, logs, or `config_snapshots`; only
  `cred://` surrogate handles are stored. Vault writes still require an unlocked vault and the
  existing credential-scrubbing behavior on provider removal is preserved.
- Outbound validation (`validateOutboundUrl` against private/metadata hosts) still runs on
  provider updates; payment/delete/send red lines and approval boundaries are untouched.

## 4. Tests

- `apps/server/src/__tests__/model-config.test.ts`: fresh DB fallback, legacy catalog migration,
  legacy studio migration, valid-v2 legacy-key pruning, corrupt-v2 recovery, invalid legacy
  preservation, snapshot/audit assertions.
- `apps/server/src/__tests__/live-workflows.test.ts`: canonical PUT/SSRF validation, quick-setup
  canonical shape, credential scrubbing, settings backup restore reloading gateway projections,
  secret exclusion from backups.
- `apps/server/src/__tests__/interaction.test.ts`: canonical config GET/PUT, removed duplicate
  endpoints return 404, legacy `studio` input normalization.
- `apps/server/src/__tests__/llm.test.ts`, `apps/server/src/__tests__/steward-lifecycles.test.ts`:
  updated to provider-v2 persistence and canonical config reads.
- `apps/web/src/__tests__/web.test.tsx`, `apps/web/src/__tests__/a11y.test.tsx`: single canonical
  fixture/callback and optimistic rollback preserved.
