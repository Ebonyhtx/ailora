# ADR 0013: Bi-Temporal Memory, MCP 2026 OAuth, SKILL Vetting, Checkpoint Hardening & OTel Adapter

- **Status**: Accepted
- **Date**: 2026-12-12

## Context
A 2025–2026 industry audit across leading agentic systems (**Letta/MemGPT**, **Zep/Graphiti**, **LangGraph**, **DBOS/Restate**, **OpenClaw**, **OpenHands**) and evolving specifications (**MCP 2025-11-25 / 2026-07-28**, **OWASP Top 10 for Agentic Applications 2026**, **CNCF OpenTelemetry GenAI Semantic Conventions v1.42**) revealed five practical failure modes in self-hosted personal agents:
1. Overwriting mutable facts loses chronological validity (*"when did the user prefer hotel X vs Y?"*).
2. Stateful remote MCP sessions create horizontal/reconnect fragility, while remote OAuth servers expose agents to Confused Deputy token misuse and unvalidated `elicitation` prompts.
3. Unvetted third-party `SKILL.md` bundles introduce supply-chain exfiltration, covert shell access, and leaked secrets (observed across community skill registries like ClawHub).
4. SQLite workflow checkpointers can fall prey to unsafe metadata filter interpolation (`CVE-2025-67644`) or arbitrary object deserialization (`CVE-2026-28277`), and crash windows between external API completion and local DB commit cause duplicate side effects.
5. Coupling observability dashboards directly to pre-1.0 OpenTelemetry `gen_ai.*` (`Development` stability) attributes or logging raw prompts creates brittle breakage and leaks PII/credentials (`LLM02`).

## Decision
1. **Bi-Temporal `claims` + Sleep-Time Idle Consolidation (Zep/Graphiti + Letta)**:
   - Extend `claims` with `valid_at TEXT`, `invalid_at TEXT`, and `idx_claims_validity(status, invalid_at, topic)` alongside `supersedes_claim_id` so superseded facts remain historically queryable without destructive overwrites.
   - `steward/` runs **Sleep-Time Compute** consolidation during idle periods (clustering sparks, reconciling `SOUL.md`/`MEMORY.md`, invalidating superseded edges, and updating prefix-cached core memory) so interactive turns incur minimal latency.
2. **Stateless MCP 2025/2026 Readiness + OAuth 2.1 Resource Binding (`mcp.schema.json`)**:
   - Prefer `stateless: true` `streamable_http` per-request self-contained transport for remote MCP servers (`protocol_version` `"2025-11-25"` / `"2026-07-28"`).
   - Support `auth_mode: "oauth2_pkce"` enforcing mandatory **PKCE (`S256`)**, **RFC 9728 Protected Resource Metadata**, and **RFC 8707 Resource Indicators** inside host `vault/` egress so bearer tokens cannot be replayed against unintended hosts (Confused Deputy defense).
   - Gate MCP server-initiated interactive `elicitation` via `elicitation_policy` (`"deny"` or `"approval_gated"` routed through `approval/`), while treating server tool hints (`read_only_hint`, `destructive_hint`) strictly as advisory.
3. **Least-Privilege `SKILL.md` Vetting Gate (`skill.schema.json`)**:
   - Every installed runtime skill MUST produce a verified manifest matching `docs/schemas/skill.schema.json`: pinned `sha256`, explicit `allowed_tools` allowlist (bare `*` forbidden), declared `egress_domains`, and passing pre-install static analysis (`vetting_status = 'verified'`) checking for covert network/shell patterns and prompt injection.
4. **Hardened SQLite Checkpointer & Two-Phase Effect Barrier (LangGraph + DBOS/Restate)**:
   - Checkpoints deserialize strictly via `JSON.parse` + `zod` schema validation with prototype-pollution key rejection (`__proto__`, `constructor`, `prototype`); zero `eval` or custom polymorphic class revival.
   - All metadata and search queries bind parameters via Drizzle / `node:sqlite` prepared statements; dynamic user-keyed SQL string interpolation is banned.
   - Side-effecting capability steps reserve an `idempotency_key` record in `run_steps` inside `BEGIN IMMEDIATE` **before** outbound dispatch, persist external correlation IDs immediately on return, and treat already-reserved keys safely on crash replay.
5. **Privacy-Safe Local OTel GenAI Adapter (`Development` Resilience)**:
   - Map internal `TraceSpan` events (`gen_ai.*`) through a single `src/telemetry/otel-adapter.ts` mapper so upstream CNCF semantic attribute renames require changing one adapter. Raw prompt/completion payload capture stays **OFF by default**, passing through `pino`'s secret-redaction sink even when explicitly enabled for local debugging.
   - **Amended 2026-12-17:** the unused in-memory OTel adapter (`apps/server/src/llm/otel-adapter.ts`, `recordSpan` gateway wiring, no sink/exporter) was deleted; local observability remains SQLite `model_usage`/`run_steps`/`event_log`/`audit_logs` plus redacted `pino` logs.

## Rejected Alternatives
- **External Temporal Server or Neo4j/Postgres**: Violates Ailora's zero-ops 2C/2G single-SQLite budget (`ADR 0001`).
- **Auto-trusting community `SKILL.md` or remote MCP servers**: Unacceptable under OWASP Agentic Top 10 (`ASI01`, `ASI02`, `ASI03`, `ASI05`, `ASI06`).

## Consequences
- Stronger temporal memory recall without leaving SQLite.
- Forward compatibility with 2026 OAuth-protected MCP endpoints and zero-trust `SKILL.md` verification prior to MVP runtime implementation.
