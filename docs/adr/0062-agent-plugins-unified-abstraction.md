# ADR-0062 · Agent Plugins 1.0.0 — Unified Plugin Abstraction for Skills, MCP and Plugin Management

- **Status**: Accepted (2026-12-18); implementation tracked in Phase 3
- **Scope**: Capabilities / Worker / Interaction / Protocol / Steward / DB / Backup / Web UI / Docs / Testing
- **Related**: ADR-0022/0034 (skills & MCP management), ADR-0036 (prefix cache), ADR-0040/0047 (role profiles & main-only presentation), ADR-0041 (action receipts), ADR-0063 (elicitation), ADR-0066 (sandbox-broker deployment)

## 1. Context

Skills (`SKILL.md`, custom manifests with `allowed_tools`/`egress_domains`, `skill_registry`, vetting/quarantine) and MCP servers (`mcp_servers`, `McpRuntimeManager`) are managed by separate models, separate APIs and separate UI intentions. The settings surface has no skill management at all, MCP has a flat form, and future chat management would duplicate two tool families. Skills are not in backups, the three danger-pattern tables are duplicated, and settings currently has six pages with no dedicated plugin page.

The product decision is to adopt **Agent Plugins 1.0.0** as the packaging layer: a plugin bundles Agent Skills (knowledge) and MCP servers (connections) without replacing either layer. Settings gets a dedicated Plugins page; chat management converges to one plugin-management tool.

## 2. Decision

### 2.1 Standard, layout and validation

- Target **Agent Plugins 1.0.0** only (fixed version; future schema versions are not guessed).
- Layout: `<plugin-root>/plugin.json` (required manifest, `$schema = https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`), optional `assets/`, `skills/<dir>/SKILL.md`, `mcp.json` (`{ "$schema", "mcpServers" }`), and reverse-domain client-extension directories (only recognized client extensions are loaded; unsupported ones are shown as unsupported).
- Manifest: required `$schema` and `name` (1–64 chars, lowercase letters/digits/`-`/`.`, alphanumeric first/last, no `--` or `..`). Optional metadata fields are validated against the bundled 1.0.0 schema (no network schema fetch). Unknown top-level fields are reported and ignored per spec; schema violations, missing/unknown/unsupported `$schema` reject the whole plugin. Manifests do not inline component configuration.
- Component isolation: a missing fixed component location is not an error; a present component with wrong type/schema is invalid and skipped without blocking other components; a single invalid skill/MCP server is skipped. Only manifest-level invalidity rejects the plugin.
- Path safety: reject `..`, absolute paths, symlinks/junctions/reparse points, UNC/device paths and archive escapes via normalization + realpath containment; never follow links outside the plugin root. Expansion of `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` is re-checked for containment.
- Components: this phase supports `skill` and `mcp`. Hooks/commands/agents/automations are not executed; they parse as `unsupported` component rows. Future hook support requires a new ADR with sandbox execution, per-handler approval and new-run activation.

### 2.2 MCP component execution boundary

- `stdio` entries: command must be a bare name or `./` plugin-relative path; `cwd` stays inside the plugin root. **Never spawn on the host** — map to the existing `stdio_sandbox` path through `sandbox-broker` (network-off, read-only, non-root). Broker policy gains controlled mounts: read-only plugin snapshot root for `${PLUGIN_ROOT}` and a quota-limited writable `${PLUGIN_DATA}`. Broker unavailable or policy unsupported => component `unavailable`, fail-closed, no host fallback.
- `streamable-http`: absolute HTTP/HTTPS URL, HTTPS required for non-loopback; reuse existing MCP client, SSRF/egress protections, credential-handle injection and out-of-band OAuth. No plaintext secrets/tokens in manifest/headers. `sse` or unsupported transports are skipped as `unsupported`.
- MCP remains accessed through fixed generic worker tools `mcp_list_tools`/`mcp_call`; tool results stay untrusted-wrapped; per-call approval/payment/delete red lines are unchanged.
- Each component gets a normalized content digest (skill tree / MCP config) plus plugin manifest/tree digest, used for approval binding and update diffing.

### 2.3 Lifecycle, approval and effective timing

| Event | Behavior | Effective timing |
|---|---|---|
| Install/import | Manifest/schema/safety validation, static vetting, component parsing; out-of-band confirmation before committing; skills become available after vetting, MCP components default `needs_approval` | Skills: next new worker run; MCP: after per-component approval, next new worker run |
| Enable/disable | State persisted and shown; built-in plugins reject disable/delete | Skills: next new worker run rebuilds catalog; current run's frozen prefix is not hot-edited; later `read_skill` calls honor live state |
| MCP component disable/enable | Disable retains `approval_state=approved` and blocks calls immediately; enable resumes without re-approval while digest matches | Added capability loads on next new run; disable/remove/revoke blocks current active runs immediately |
| Update | Stage new snapshot, validate, atomically swap; compare per-component digests: unchanged components keep approval, changed components reset to `needs_approval` and re-vet; failure keeps old version | Next new worker run |
| Delete/remove | Delete package/component rows and approval decisions; reinstall requires fresh approval (skills re-vet); confirmation required | Next new run; active MCP calls blocked immediately |
| Component approval | Only authenticated out-of-band confirmation/approval endpoints write decisions; chat/model can only request; audit stores no secrets | Next new run after approval |
| `mcp_call` runtime | Manager checks live component state before every call; disabled/unapproved/quarantined/removed always denied | Immediate |
| Active run MCP set | Generic tools stay fixed; server list is not in tool schemas; newly added MCP components are not injected into an already-started run | Next new run |

- Approval binds component digest (+ plugin version); a failed digest match forces `needs_approval`. Disable keeps the approval decision; enable reuses it when the digest matches; remove clears it so reinstall must re-approve.
- Runtime safety direction is hot, capability expansion is cold: disabling/removing/revoking takes effect immediately for active MCP calls; adding or re-enabling a component becomes available only in the next run.

### 2.4 Prefix cache evaluation (normative)

- Do **not** hot-update the skill catalog mid-run. Worker runs freeze `effectiveSystemPrompt` (including `skillCatalogSection`) and tool definitions for the entire run (retries, repairs, resume and verifier dispatch reuse them; cache key `ailora:worker:${runId}:v1`) per ADR-0036. A mid-run system-prefix change invalidates the prefix cache for the next call (one uncached call; later calls cache again), breaks reproducible retries/resume and risks the ≥97% warm-hit floor: one extra uncached call in a 20-call run yields 95% warm hits; at least 34 calls are needed for one miss to remain ≥97% (1/34 ≈ 2.94%).
- Content changes therefore take effect on the **next new worker run** (normal cold first call excluded from the warm-cache metric). Main direct-turn prefixes do not embed plugin skill catalogs; plugin management flows through tool results/turn tails and does not alter the main system prefix. The fixed `manage_plugin` tool schema is part of the main profile.
- MCP enable/disable does not change worker tool schemas or main prompt prefixes (fixed generic MCP tools and fixed `manage_plugin`).
- Regression tests must prove that changing plugin state mid-run leaves the current run's prompt/tool definitions unchanged, and that the next run picks up the new catalog.

### 2.5 Security mapping

- Skills: standard plugins have no Ailora scope fields, so default to minimal read-only tools (`read`/`glob`/`grep` + skill read entry) and no network egress. Broader scopes require explicit component config + out-of-band approval; `*` is forbidden. Existing custom skill manifest `allowed_tools`/`egress_domains` migrate as explicit scopes; unknown/dangerous combinations are `quarantined`.
- Keep static vetting, load-time re-vetting, danger-pattern detection and `SkillSteward` status/usage/quarantine mapping; unify the three duplicated danger-pattern tables (`capabilities/skills.ts`, `worker/skill-catalog.ts`, `steward/skill-steward.ts`) into one module. No canary/sandbox trial or auto-upgrade.
- Skill bodies are untrusted installed content: knowledge guidance only, never override system/security/approval rules; wrap/preserve origin when entering context. Built-in system skills are a read-only built-in plugin.
- Existing `mcp_servers` rows migrate one-to-one into synthetic plugin components (e.g. `legacy-mcp-<sanitized-id>`), retaining transport, endpoint, policies, allowlist, credential handles and OAuth metadata; migrated components start approved to preserve prior enabled behavior, are labelled imported and can be disabled/revoked. `save_skill`/`read_skill` stay as worker compatibility/delegation entry points; `skill_registry` usage stats attach to component rows. Old tables become archive/compat mappings only — no dual write.

### 2.6 Storage, data model, backup

- Files: `<dataDir>/workspace/plugins/<name>/` read-only snapshots (staged + atomic replace); `<dataDir>/workspace/plugin-data/<name>/` for `${PLUGIN_DATA}` (quota, writable, default excluded from backup); staging is isolated.
- Migration `0034_plugins.sql` (after `0033`) creates `plugins` and `plugin_components`:
  - `plugins(name PK, display_name, description, version, source_type, source_ref, archive_sha256, manifest_sha256, enabled, status, error_json, installed_at, updated_at)`.
  - `plugin_components(plugin_name, component_type, component_key, source_path, display_name, digest, enabled, status, config_json, allowed_tools_json, egress_domains_json, vetting_status, quarantine_reason, approval_state, approved_digest, approval_id, approved_at, error_json, PK(plugin_name, component_type, component_key))`.
  - Component statuses: `ready | needs_approval | disabled | invalid | unsupported | quarantined | unavailable`; approval states: `not_required | pending | approved | revoked`. No secrets in component rows; audit links existing audit/event streams.
- **Single source of truth**: plugin/component rows; legacy skill/MCP tables are migrated in one idempotent transaction and become read-only/archival. Legacy `/api/skills` and `/api/mcp-servers` routes delegate to the plugin service (no side-effectful GET writes) and are documented as compatibility shims.
- Backup: include plugin manifests/packages (skills content), non-secret component configs/scopes, enabled/status, whitelist/egress/vetting/quarantine state. Exclude vault secrets, OAuth tokens, credential plaintext and `${PLUGIN_DATA}`. On restore, MCP components return as `needs_approval`/disabled (never silently restore runtime approvals); skills re-vet before use. Day-0 reset removes user plugins and restores built-in plugins with audit.

### 2.7 Settings Plugins page and API

- Settings expands from six to **seven pages**: `外观 / 模型 / 分寸 / 权限与凭据 / 用量 / 插件 / 设备与备份` (final order may place Plugins before 设备与备份; top-right still has only 翻找/设置). Update `docs/06`, i18n, search-index, `web.test.tsx`, `a11y.test.tsx`, and `audit:ui` screenshots. Move MCP and skill management out of `SecuritySection`/permissions into the Plugins page; no duplicate entries.
- Page: installed plugins (with built-in read-only section), add, delete, enable/disable, plugin detail and component rows (skill scopes/vetting/usage/quarantine; MCP transport/policy/approval/elicitation policy; unsupported reason); component status visible; user-readable errors.
- Add sources: URL (HTTPS + required pinned `sha256`), uploaded archive / directory selection via staging, controlled local CLI directory import, conversation-created skill. All validate via one service.
- Canonical API: `GET /api/plugins`, `GET /api/plugins/:name`, `POST /api/plugins/import`, `POST /api/plugins/confirm`, `POST /api/plugins/:name/enable|disable`, `DELETE /api/plugins/:name`, `POST /api/plugins/:name/components/:type/:key/approve|revoke|enable|disable`, `PATCH /api/plugins/:name/components/:key` (non-secret policy such as elicitation, `POST /api/plugins/audit`. Confirmation/approval is always out-of-band; confirmation cards are allowed deterministic UI, not main-model bubbles.

### 2.8 Chat management: `manage_plugin`

- Replace planned separate MCP/skill tools with one `manage_plugin` tool on the main profile: **main 14→15 tools**; worker stays 31, verifier stays 4 and neither gets plugin management. Amend ADR-0040/0047 plus exact-count tests/protocol/registry/self-handbook/agent-core/evals.
- Actions: `list | inspect | request_install | set_enabled | remove | request_component_approval | revoke_component_approval | audit`. `request_install` accepts URL + pinned sha256 or a conversation-created skill/plugin draft; validation/vetting produces a pending confirmation card; model cannot commit installation. Creating skills defaults to minimal read-only scopes, rejects `*`, vets content and requires confirmation. Credentials never enter chat: only existing `cred://` handle names or guidance to the Plugins page/out-of-band OAuth; no model-config/password/vault actions.
- Result: `{ ok, status: 'ok'|'pending_confirmation'|'pending_approval'|'denied'|'validation_error', card_id?, plugin_name?, components?, errors? }`. `ActionReceiptLedger` records with existing `effect_kind: 'other'` (no 0018 CHECK expansion); under ADR-0061 the runtime renders no fixed confirmation sentences — the main model explains success/waiting/failure from the structured result.
- Cards reuse approval/slip styling or add `plugin_setup`/`plugin_component_approval` cards (schema/render/decision routes in implementation); show plugin/source/URL/sha256/components/scopes/risk summary, never secrets. Approval state changes only through authenticated out-of-band endpoints.

### 2.9 Sources, signature boundary, non-goals

- Sources: conversation creation; URL (HTTPS + mandatory pinned sha256; size/entry-count/redirect/SSRF/zip-slip/symlink checks; bare URLs rejected); upload/directory via staging; controlled local CLI import.
- Signatures: this phase does **no publisher cryptographic signature, trusted marketplace, auto-update or auto-trust**. Integrity = user-confirmed pinned sha256 + installed content digest (TOFU) + audit of source/hash/time; author/license metadata is display-only. Future signature/marketplace support requires a new ADR.
- Non-goals: mid-run hot reload; executing hooks/commands/agents/automations (unsupported only); skill canary/sandbox trials; publisher signatures/marketplace; granting plugin skills write/execute/network/presentation by default; new top-level navigation entries or a separate plugin runtime process.

## 3. Consequences

- One Plugins page/API/tool model for skills and MCP; unified component approval, migration, backup and lifecycle.
- Broker mount support is required for plugin `stdio` MCP servers; broker failure is fail-closed (no host fallback). Work is coordinated with ADR-0066.
- Migration preserves existing slugs/policies; old API compatibility delegates without dual writes. Backup restores skills but requires MCP re-approval.
- Cache and resume consistency are protected by next-new-run activation; users see plugin state immediately but task output changes apply on the next worker run.

## 4. Tests

- Protocol/fixtures: valid/invalid manifests, `$schema` rejection, unknown-field handling, component isolation, path traversal/symlink/zip-slip, `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` containment.
- Migration/backup/reset: custom skills and `mcp_servers` convert idempotently with policy/credential handle preservation; backup includes plugin/skills, excludes secrets, restores MCP as needs_approval; Day-0 reset leaves built-in plugins.
- Lifecycle/approval: digest-bound approvals, disable retains/enable skips/remove clears, active-run disable blocks MCP calls immediately, next-run pickup, unchanged-component approval preserved on update.
- Cache regression: mid-run plugin changes do not alter active run prompt/tool definitions; next run rebuilds catalog; token/cache comparison evidence.
- Settings/API: seventh page, add/remove/enable/disable/detail/component approve/revoke, i18n/accessibility/screenshots; legacy API shims no GET write side effects.
- Chat: `manage_plugin` schema/profile counts (15/31/4), out-of-band confirm required, URL requires sha256, secrets excluded, system built-ins rejected, action receipts/structured result; E2E install/approve/disable lifecycle.
