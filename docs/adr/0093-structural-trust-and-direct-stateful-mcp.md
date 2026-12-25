# ADR-0093: Structural 3-Tier Trust, Direct Stateful Stdio/SSE MCP & Plugin UI Decomposition

- **Status**: Accepted and implemented (2026-12-26)
- **Area**: Protocol / DB / Config / Approval / Capabilities / Interaction / Web UI / Docs / Testing
- **Amends**: ADR-0062 (Unified Plugin & MCP Architecture), ADR-0083 (Scoped Autonomy Grants)

## 1. Context & Problems

1. **Regex-scanner security theater**: `packages/protocol/src/skill-vetting.ts` defined `DANGEROUS_SKILL_PATTERNS` (6 literal regular expressions) and ran `findDangerousSkillPatterns()` across skill vetting, plugin parsing, skill loading, conversation skill saves, and plugin audits. Any legitimate technical skill mentioning `node:child_process`, `curl | sh`, or `vault.enc` as documentation was falsely quarantined, while trivial obfuscation bypassed every pattern. Real isolation is already enforced structurally by untrusted-content delimiters (`wrapUntrustedExternalContent`), explicit least-privilege tool scopes (`assertWorkerSkillAuthorized`), vault custody (`vault/vault.enc` + opaque `cred://` handles), sandbox isolation, and `PermissionEngine`.
2. **No-tool LLM dry-run theater**: `apps/server/src/orchestrator/plugin-dry-run.ts` and `POST /api/plugins/:name/components/:type/:key/dry-run` stripped all tools/files/network/credentials from a skill and asked one LLM to pretend to run it while a second LLM graded the hallucination, and immediately returned `unavailable` for all network/credentialed MCP servers.
3. **Stateless-only MCP buried behind plugin zip ceremonies**: `@modelcontextprotocol/sdk` already ships `StdioClientTransport`, `StreamableHTTPClientTransport`, and `SSEClientTransport`, yet Ailora rejected `sse` (`unsupported_transport:sse`), threw `ERR_VALIDATION` on stateful `stdio`, booted two separate Docker containers per `stdio_sandbox` tool call (`tools/list` + `tools/call`), and forced users through zip/SHA-256 plugin packaging instead of direct MCP server management.
4. **Over-blunt MCP authorization & premature approval burn**: `McpRuntimeManager.callTool()` omitted `capability_hint`, forcing every non-low-risk MCP tool into `protected_redline` (`grants_allowed: false`) with zero scoped autonomy options, and consumed single-use approvals *before* `callTool` executed so network/server errors burned approvals.

## 2. Decisions

### 2.1 Delete Regex-Scanner & No-Tool Dry-Run Theater
- Remove `DANGEROUS_SKILL_PATTERNS` and `findDangerousSkillPatterns()` from `@ailora/protocol` and all call sites (`capabilities/skills.ts`, `config/plugin-format.ts`, `db/plugin-store.ts`). Retain all structural integrity checks: Zod schema validation, SHA-256 tamper verification, path/symlink containment, size limits, and explicit non-wildcard `allowed_tools` / `egress_domains`.
- Delete `apps/server/src/orchestrator/plugin-dry-run.ts`, `POST /api/plugins/:name/components/:type/:key/dry-run`, `PluginDryRunSampleSchema`/`PluginDryRunRequestSchema`, and frontend dry-run modals/buttons. Replace MCP verification with honest live handshake + tool discovery (`POST /api/mcp-servers/:id/test` and `POST /api/mcp-servers/:id/reconnect`).

### 2.2 Structural 3-Tier Trust Model
- **Tier 1 (Pure Prompt & Scoped Skills)**: Treated as untrusted instruction text wrapped with provenance delimiters; runtime tool access strictly enforced by `assertWorkerSkillAuthorized` and sandbox boundaries.
- **Tier 2 (Direct User-Configured MCP Servers, `source_type = 'direct_mcp'`)**:
  - Forward-only SQLite migration `0002_direct_mcp_and_trust.sql` (`-- @requires-foreign-keys-off`) extends `plugins.source_type` with `'direct_mcp'` and `autonomy_grants.kind` with `'mcp_tool'`.
  - Dedicated `apps/server/src/db/mcp-store.ts` manages direct MCP CRUD over `plugins`/`plugin_components` (preserving unified backup/restore, audit, and run snapshots without bloating `plugin-store.ts`).
  - Supports four transports:
    1. `stdio`: persistent local child process via `McpStdioPool` (`apps/server/src/capabilities/mcp-stdio-pool.ts`), spawned with `shell: false`, sanitized base environment from `config/child-env.ts` (`buildWorkerChildEnv`) plus explicit non-secret env and vault-resolved `cred://` secrets (never spreading `process.env`), bounded 8 KiB secret-redacted stderr ring buffer, single-flight connect, `tools/list` caching invalidated by `notifications/tools/list_changed`, 10-minute idle reaper, crash eviction, and graceful shutdown in `main.ts`. Creating or editing `stdio` command/args/env/cwd requires explicit authenticated user confirmation (`confirmed: true`).
    2. `stdio_sandbox`: retained for Docker-isolated plugin bundles.
    3. `streamable_http`: SSRF-guarded `StreamableHTTPClientTransport` (`fetchWithSsrfGuard`, DNS pinning, egress allowlist, HTTPS required for non-loopback, vault surrogate/OAuth2 PKCE).
    4. `sse`: SSRF-guarded `SSEClientTransport` (`createPinnedMcpSseClient`) sharing the identical `guardedFetch` and elicitation pipeline.
  - All MCP tool names, descriptions, schemas, and call results remain wrapped as untrusted external data.
- **Tier 3 (Tool-Level Structural Authorization & Deferred Consumption)**:
  - `computeEffectiveMcpToolRisk` remains escalate-only (remote `readOnlyHint` never lowers user policy `risk_tier`; `destructiveHint` always escalates to `high`).
  - Low-risk tools explicitly annotated `readOnlyHint: true && !destructiveHint` auto-allow (or route through `PermissionEngine` with `capability_hint: 'mcp_tool'` under `permissionMode: 'ask'`).
  - Medium/low standard or unannotated tools route through `PermissionEngine` with `capability_hint: 'mcp_tool'` and exact `{ mcp_server_id, mcp_tool_name }` detail, supporting server-generated scoped `mcp_tool` autonomy grants (exact `(server_id, tool_name)`, run/routine/TTL-bound, never wildcard across servers, never model-granted).
  - High-risk tools, `destructiveHint: true` tools, and `mcp_elicitation` stay `protected_redline` (`grants_allowed: false`), requiring fresh `once` approval with zero autonomy offers.
  - `McpRuntimeManager.callTool()` uses `defer_consumption: true` and calls `finalizeDeferred()` only after `callTool` succeeds without `isError: true`, so server or transport failures never burn approvals or grants.
  - Deleting a direct MCP server or changing its transport/command/URL atomically revokes active `mcp_tool` grants bound to that server ID and closes its pooled connection.

### 2.3 Settings UI Decomposition & Phase 2A-2 Defensive Polishes
- Decompose `apps/web/src/components/settings/PluginsSection.tsx` into `apps/web/src/components/settings/plugins/{McpServersCard,PluginsListCard,PluginDetailView}.tsx` within the existing seven-tab `设置 → 插件` tab (zero new tabs, Cotton Paper tokens, Base UI `Select`/`Switch`/`ConfirmDialog`, live `测试连接` + L2 tool policy disclosure, `stdio` / `HTTP/SSE` / JSON snippet onboarding).
- Fold in four non-blocking defensive polishes from Phase 2A-2 review: `cli.ts` child `'error'` handler + strict URL port/host validation in `isSafeBrowserLaunchUrl`, `env.ts` IPv6-only bracket stripping in `isValidOriginHost`, and `browser-ssrf-proxy.ts` pre-connect `'close'` settlement + `denyHttp` destroyed-response guard.

## 3. Consequences

- **Positive**: Eliminates false-positive skill quarantines and fake LLM dry-run latency/cost; unlocks zero-Docker stateful local `stdio` and remote `sse`/`streamable_http` MCP in 1 JSON-RPC round-trip; prevents failed MCP calls from burning approvals; keeps `server-interaction` cleanly decoupled from `server-capabilities` via injected callbacks.
- **Trade-offs**: Local `stdio` MCP executes user-confirmed commands on the host OS without Docker containerization; mitigated structurally by explicit authenticated confirmation (`confirmed: true`), `shell: false`, strict child-env allowlisting (zero Ailora secrets leaked), vault `cred://` isolation with stderr redaction, per-tool approval gates, and untrusted output wrapping.
