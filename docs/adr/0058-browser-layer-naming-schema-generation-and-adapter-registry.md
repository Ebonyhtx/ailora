# ADR-0058 · Browser Layer Naming, Generated JSON Schemas & External Adapter Registry

- **Status**: Accepted and implemented (2026-12-18)
- **Scope**: Protocol / Orchestrator / Capabilities / Worker / Watch / Interaction / Scripts / Docs / Testing
- **Related**: ADR-0023 (browser matrix), ADR-0034 (toolchain & adapters), ADR-0046 (browser approvals), ADR-0056 (RunWorker)

## 1. Context

Three naming and provenance drifts survived the earlier convergence work:

1. The browser subsystem used two unrelated meanings of **broker**: the orchestrator
   `BrowserBroker` session controller and the `sandbox-broker` service/container. It also called
   the managed Playwright engine file `browser-provider.ts` while `BrowserProvider` is the
   protocol surface enum, and `BrowserToolBridge` was a second, unrelated use of "bridge" beside
   `BrowserExtensionBridge`.
2. `docs/schemas/*.schema.json` duplicated constraints hand-written from
   `packages/protocol/src/manifests.ts`; there was no check that they stayed aligned with zod.
3. `WorkerRegistry.get(kind)` silently fell back to the `builtin` adapter when a non-builtin
   adapter was missing, `WorkerRegistry.register` silently overwrote duplicate kinds, and
   `ExternalCliWorkerAdapter.isAvailable()` always returned `true` even when no sandbox broker
   was attached.

## 2. Decision

### 2.1 One name per browser layer; "broker" means sandbox-broker only

| Layer | Canonical name | Location | Notes |
| :--- | :--- | :--- | :--- |
| Surface selector | `BrowserProvider` | `packages/protocol/src/browser.ts` | Unchanged wire/DB enum values (`server-headless`, `extension-tab`, `mobile-viewer`, `local-headed`) |
| Worker-facing port | `BrowserSessionPort` | `packages/protocol/src/browser.ts` | Structural contract injected into worker/watch/acceptance; formerly `BrowserToolBridge`; never imports orchestrator internals |
| Session control | `BrowserSessionManager` | `apps/server/src/orchestrator/browser-session-manager.ts` | Sole owner of `browser_sessions`, leases, takeover, approvals, live cards, download quarantine, 429 hard stops, `verifyHtml`; formerly `BrowserBroker` |
| Managed engine | `ManagedBrowserEngine` / `PlaywrightCdpBrowserEngine` | `apps/server/src/capabilities/browser-engine.ts` | Low-level CDP sidecar engine; formerly in `browser-provider.ts` |
| Extension transport | `BrowserExtensionBridge` | `apps/server/src/orchestrator/browser-extension-bridge.ts` | Pairing tokens hashed at rest, per-tab grants, WS transport; formerly `browser-bridge.ts`; WS path `/browser-bridge` is unchanged |
| Extension artifact | `extensions/ailora-browser/` | unchanged | Unpacked MV3 Chrome/Edge extension |

- No `browser_*` class, type, option, or file uses the word `broker`; only the sandbox broker
  service (`services/sandbox-broker`, `SandboxBrokerClient`, `sandbox-broker` container,
  `DEFAULT_SANDBOX_IMAGE` allowlist) uses it.
- Code identifiers renamed consistently: `browserBroker` → `browserSessionManager`,
  `browserBridge` → `browserPort`. New audit rows use
  `orchestrator:browser-session-manager` / `system:browser-session-manager`.
- Wire contracts, DB values, HTTP routes, WS path `/browser-bridge`, extension frames, and
  approval/payment red lines are unchanged.

### 2.2 JSON Schemas are generated from the zod runtime schemas

- `scripts/generate-schemas.mjs` imports the built `@ailora/protocol` schemas
  (`BoardManifestSchema`, `CharacterConfigSchema`, `McpServerRegistrySchema`,
  `SkillManifestSchema`), converts them with `zod-to-json-schema` (root devDependency, target
  `jsonSchema2019-09`), normalizes the root to draft 2020-12 with `$id`/title/description, and
  writes `docs/schemas/*.schema.json`.
- The generated files are documentation artifacts; runtime validation remains zod-only.
  Field descriptions come from zod `.describe()`; the character avatar `kind` conditional
  (`allOf`/`if`/`then`) and MCP `auth_mode=oauth2_pkce` → required `oauth` conditional mirror
  the zod `.superRefine` rules in the generator patches.
- `pnpm generate:schemas` writes the files; `pnpm check:schemas` (also part of `pnpm verify`)
  builds `@ailora/protocol` and fails on drift.

### 2.3 External adapter registry is exact, duplicate-safe, and honest about availability

- `WorkerRegistry.register` rejects a duplicate `kind` with
  `ERR_VALIDATION` instead of overwriting; `WorkerRegistry.get(kind)` is an exact lookup and
  returns `null` when missing (no silent builtin fallback). Run execution fails closed with
  `Missing adapter <kind>` if a dispatched adapter is absent.
- `createDefaultExternalAdapters(options)` keeps registering `codex`, `claude_code`, `acp`, and
  `http_agent` alongside `builtin` in `main.ts` once. `ExternalCliWorkerAdapter.isAvailable()`
  reports whether a sandbox broker is attached (`sandboxBrokerAvailable`); the HTTP adapter
  reports whether a default endpoint is configured. Per-run `metadata.endpoint_url` remains
  supported for HTTP dispatch.
- `WorkerAdapterKind` stays the protocol enum (`builtin | codex | claude_code | acp |
  http_agent`); routine configuration reuses that enum so it cannot drift.

## 3. Security & Red Lines

- No browser approval, payment pre-approval, takeover, quarantine, or red-line behavior changes.
- The sandbox boundary for external CLI adapters is unchanged: execution only inside
  `sandbox-broker` with `worker_external_agent` authorization; missing broker/binary fails closed.
- Generated JSON Schemas contain no secrets; runtime validation still rejects unknown keys via
  zod `.strict()`.

## 4. Tests

- `apps/server/src/__tests__/worker.test.ts`: registry availability flags, exact lookup, and
  duplicate-registration rejection beside the external adapter execution tests.
- `apps/server/src/__tests__/browser-hardening.test.ts`, `browser-verify.test.ts`:
  `BrowserSessionManager` / `BrowserExtensionBridge` behavior unchanged.
- `scripts/generate-schemas.mjs --check` in `pnpm verify`; `check-foundation.mjs` still parses
  all four JSON Schemas.
