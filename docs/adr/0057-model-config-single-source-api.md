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
   - `ProvidersConfigV2Schema` is the complete canonical model: in addition to providers,
     assignments and `scenarioReasoning`, it carries optional nullable `mediaGeneration`
     (preserving standalone/disabled/profile-override fields) and rejects duplicate provider
     ids or model ids. Incomplete custom-provider drafts (openai_compatible without baseUrl)
     remain savable for the progressive editor; model route creation keeps failing closed with
     `ERR_LLM_INVALID` when baseUrl is still missing.
   - Persistence validates outbound routes for all providers plus `mediaGeneration.baseUrl`
     through the shared `validateProvidersV2Payload`; `PUT /api/models/config` applies
     `inline_secrets` only after validation and only for handles present in the saved config.
   - The gateway holds one `PersistedModelConfig` snapshot (`providersV2`, `studio`, `catalog`)
     and derives `studio`/`catalog` purely from v2 (no prior catalog/media merge state). Its
     `reloadModelConfig()` and `updateProvidersV2Config()` clear all config-derived routing
     caches (unfit fields, provider cooldowns, prefix hashes).

2. **One-time lossless legacy migration in the backend.**
   `migrateLegacyModelConfig(db)` runs on `ModelGateway` construction and reload:
   - If a valid `llm_providers_v2` exists, stale `llm_profiles_v1` / `llm_catalog_v1` rows are
     archived into `config_snapshots` (`legacy_model_config_archive`) and deleted with an
     `llm.providers_v2.legacy_keys_pruned` audit entry.
   - Pre-ADR-0057 v2 payloads that are structurally valid except for duplicate provider/model
     ids are deterministically repaired (duplicate ids renamed; unambiguous provider-scoped
     assignment refs — including refs to a renamed duplicate provider's distinct model ids —
     remapped; ambiguous duplicate `provider:model` refs stay on the first occurrence) rather
     than quarantined: raw and repaired payloads are snapshotted
     (`providers_v2_duplicate_ids_repaired_raw` / `providers_v2_duplicate_ids_repaired`) and
     audited (`llm.providers_v2.repaired`) in `BEGIN IMMEDIATE`.
   - If v2 is absent/corrupt/duplicate-repairable-failed and valid legacy studio/catalog rows
     exist, they are converted to v2 losslessly: `synthesizeStudioFromCatalog` preserves
     `embedding` routes as `kind='embedding'` models, keeps one profile per distinct full
     candidate/profile (so per-tier reasoning/cost/capability overrides are not collapsed, while
     identical quick-setup duplicates still collapse), and merges catalog-only candidates with a
     legacy studio (inheriting catalog tier assignments when the legacy studio's slots are empty;
     duplicate legacy profile ids are normalized deterministically); chat tier candidate lists
     contain only chat profiles, never image/video/embedding models.
     `synthesizeProvidersV2FromStudio` preserves `mediaGeneration` exactly (standalone, disabled
     and override fields) and materializes an `image` provider/model plus `assignments.media`
     when media generation is enabled without a linked profile. Raw legacy payloads are
     archived in `config_snapshots` before deletion, v2 is snapshotted
     (`legacy_model_config_migration`) and audited (`llm.providers_v2.migrated`). The legacy
     read fallback also normalizes duplicate profile ids and degrades to the catalog projection
     if synthesis still fails, so gateway startup never crashes on old studio rows.
   - Corrupt v2 without a valid lossless migration is quarantined: the raw payload is archived
     (`corrupt_model_config_quarantined`), audited (`llm.providers_v2.corrupt_quarantined`) and
     the key is deleted; invalid legacy payloads are left untouched and the read fallback
     preserves the existing fallback-catalog behavior (no destructive cleanup on unparseable
     legacy data).
   - `system reset` with `keep_models=false` writes the empty v2 config inside the reset
     transaction and calls `reloadModelConfig()`, avoiding a stale-runtime or fallback window.

3. **Web convergence.**
   `ModelConfigState` is `{ vault_unlocked, configured_handles, providers_v2 }`.
   `ModelsSection` receives `modelConfig` and one `onSaveModelConfig` callback; the legacy
   fallback/conversion helpers, `providersState`, and separate provider-state hydration are
   deleted. The progressive model editor (smart match, manual overrides, cache read/write
   pricing, capability toggles) is unchanged.

4. **Backup restore includes canonical model configuration (without secrets).**
   The `settings` backup snapshot carries `model_config` (validated `ProvidersConfigV2`, no raw
   keys or secrets). Before any write (and before dry-run completion), restore validates it
   through the gateway's shared schema + outbound validator; structurally invalid configs fail
   with `ERR_VALIDATION` (400) and private/metadata targets fail with the outbound error (403),
   leaving existing state untouched. Valid restore archives any planted legacy keys, writes
   `llm_providers_v2`, removes legacy keys, records `legacy_model_config_archive` /
   `backup_restore` snapshots, and the restore endpoint calls `gateway.reloadModelConfig()` so
   runtime projections are current immediately. Old backups without `model_config` (or explicit
   null) leave the current model configuration untouched.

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

- `apps/server/src/__tests__/model-config.test.ts`: fresh DB fallback, legacy catalog migration
  with embedding routes and per-tier overrides, legacy studio migration (standalone/override/
  disabled media), raw legacy archive snapshots, valid-v2 legacy-key pruning, duplicate-id
  legacy v2 repair, duplicate legacy studio profile normalization, empty-studio + catalog
  assignment merge, non-chat model exclusion from chat tiers, canonical duplicate-id
  rejection, corrupt-v2 recovery and quarantine, invalid legacy preservation, incomplete
  custom-provider draft acceptance (runtime route creation still fails closed without baseUrl),
  pure empty projection after clearing providers and reload parity.
- `apps/server/src/__tests__/live-workflows.test.ts`: canonical PUT/SSRF validation including
  media `baseUrl`, legacy `studio` compatibility losslessness + SSRF-before-vault-write,
  both/neither payload rejection, quick-setup canonical shape, credential scrubbing, reset
  clearing media projections atomically, settings backup restore with planted legacy-key
  cleanup and gateway reload, old backup without `model_config` preservation, and invalid/SSRF
  backup rejection before mutation, secret exclusion from backups.
- `apps/server/src/__tests__/interaction.test.ts`: canonical config GET/PUT, removed duplicate
  endpoints return 404, legacy `studio` input normalization.
- `apps/server/src/__tests__/llm.test.ts`, `apps/server/src/__tests__/steward-lifecycles.test.ts`:
  updated to provider-v2 persistence and canonical config reads.
- `apps/web/src/__tests__/web.test.tsx`, `apps/web/src/__tests__/a11y.test.tsx`: single canonical
  fixture/callback and optimistic rollback preserved.
