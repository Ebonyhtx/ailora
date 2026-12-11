# ADR 0008: Pinned MCP Integration & Prefix-Cache-Stable Context Assembly

- **Status**: Accepted
- **Date**: 2026-12-11

## Context
Ailora needs broad ecosystem tool extensibility without inventing a proprietary plugin protocol from scratch, while keeping 24/7 personal LLM costs and time-to-first-token (TTFT) minimal across providers.

## Decision
1. **Standardized Tool Protocol via MCP (`@modelcontextprotocol/sdk`)**:
   - Use first-party typed Host Connectors (`capabilities/connectors/`) for core built-in integrations (Email, GitHub, Fetch/Search).
   - Consume external tools via **MCP** (`StdioClientTransport` confined inside `sandbox-broker`, and `StreamableHTTPClientTransport` routed through Host Egress) with pinned manifest hashes and per-tool `approval/` gating.
2. **Prefix-Stable Context Assembly (`composeState`)**:
   - Separate prompt assembly into an **Immutable Cacheable Prefix** (System Rules + `character.json` + Active Tool/MCP Schemas + Pinned Core Memory Block) and a **Dynamic Suffix** (Temporal Context + Focus Mode + Rolling `thread_summaries` + Recalled Archival Facts + Recent Turns).

## Rejected Alternatives
- **Custom Proprietary Plugin RPC**: Reinvents tooling ecosystems unnecessarily when MCP is the standard protocol.
- **Unordered/Dynamic System Prompt Injection**: Injecting timestamps or changing search snippets at the top of system prompts busts provider prefix caches on every turn.

## Consequences
- Instant compatibility with the MCP ecosystem behind strict sandbox/approval boundaries.
- High prompt-cache reuse rates (`cache_read_tokens`), significantly reducing latency and token cost.
