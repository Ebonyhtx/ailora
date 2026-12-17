# ADR-0045: Unified Untrusted External Content Delimiter Boundary

- **Status**: Accepted and implemented (2026-12-17)
- **Date**: 2026-12-17
- **Domains**: Security / Protocol / Capabilities / Worker / Interaction / Orchestrator / Testing
- **Amends**: AGENTS.md §3.1, `docs/07-security-and-self-mod.md` §2.1
- **Related**: ADR-0014, ADR-0028, ADR-0037, ADR-0041

## Context

AGENTS.md §3.1 requires every external payload (emails, scraped web pages, RSS feeds,
third-party files, browser pages, MCP results) to enter model prompts inside explicit
untrusted delimiters with immutable provenance. The 2026-12-17 workspace audit found the
implementation only partially met that boundary:

1. `wrapUntrustedExternalContent` in `capabilities/http-connector.ts` escaped only the exact
   lowercase substring `</external_data>`. An attacker-controlled page containing
   `</EXTERNAL_DATA >`, `< /external_data trust="trusted">`, or whitespace/case variants could
   close the wrapper and inject instructions outside the untrusted block. Source attributes
   were also escaped by a small character blacklist.
2. Several external ingress paths returned raw content without any delimiter: worker
   `web_search` result URLs/titles, `mcp_call` tool output, `mcp_list_tools` descriptions and
   input schemas, CHAT `read_webpage` title, `workspace_search_text` snippets, and the
   `untrusted_workspace_file` attribute/content interpolation.
3. Worker `web_fetch` truncated the already-wrapped body (`untrustedWrappedBody.slice(0,
   max_chars)`), which could cut off the closing `</external_data>` delimiter and truncate
   inside an attacker-controlled fake tag.
4. Browser session snapshots wrapped text twice (once in `snapshotFromBridgeResult`, then again
   in `applySnapshot`), and the unwrapping regex could not strip the escaped form reliably.
5. Verifier artifact wrapping maintained its own escaping regex, drifting from the external
   content helper.

These were local implementation gaps, not a reason to weaken the invariant: external content
is always untrusted data, and delimiter syntax must not be forgeable by that content.

## Decision

1. **Single protocol helper**: `packages/protocol/src/untrusted-content.ts` owns the delimiter
   boundary helpers (`wrapUntrustedExternalContent`, `wrapUntrustedToolResult`,
   `wrapUntrustedWorkspaceFile`, `wrapUntrustedWorkspaceSearch`, `wrapUntrustedArtifact`,
   `escapeUntrustedAttribute`, `defangUntrustedMarkup`, `clipUntrustedText`). Server layers
   and shared packages import these helpers; `capabilities/http-connector.ts` re-exports
   `wrapUntrustedExternalContent` for existing callers.
2. **Robust defanging**:
   - source/path attributes escape `&`, `"`, `<`, `>`, CR/LF/tab and are capped at 512 chars;
   - content is clipped on a UTF-16 surrogate boundary **before** wrapping, never after;
   - every known Ailora untrusted delimiter tag (`external_data`, `untrusted_artifact`,
     `untrusted_workspace_file`, `untrusted_workspace_search`, `untrusted_tool_result`) is
     matched case-insensitively with arbitrary internal whitespace, and its `<`/`>` are escaped
     together with `trust`/`source`/`path` attributes so embedded markup can neither close the
     wrapper nor impersonate provenance.
3. **Complete ingress coverage**:
   - `HostHttpConnector` and worker `web_fetch` wrap raw redacted `bodyText` after applying the
     requested `max_chars` limit;
   - worker `web_search` wraps both result URLs and titles;
   - worker `mcp_call` wraps the entire MCP result as `<external_data source="mcp://...">`;
     `mcp_list_tools` wraps external descriptions and input schemas with per-tool provenance;
   - CHAT `read_webpage` wraps title separately and content with the page URL;
   - `workspace_read_file` uses `wrapUntrustedWorkspaceFile`; `workspace_search_text` wraps
     each snippet with `wrapUntrustedWorkspaceSearch`;
   - verifier artifact surfaces use `wrapUntrustedArtifact`;
   - browser snapshots wrap raw engine/bridge text once inside `applySnapshot`, bounded at
     12,000 characters before wrapping.
4. **Regression tests**: protocol unit tests cover case/whitespace closing-tag variants,
   attribute escaping, nested markup defanging, and truncation keeping the closing delimiter;
   server tests assert workspace read/search, `web_fetch` truncation, MCP worker output, and
   browser snapshot single-wrapping.

## Consequences

- Model-visible external payloads now have one consistent delimiter implementation and
  provenance format. Literal delimiter-like text remains visible to the model as escaped text.
- No schema/database migration is required. `packages/protocol` gains a pure helper module with
  zero UI or Node-only dependencies.
- Existing tests that asserted the old literal `</external_data_escaped>` token are updated to
  assert the escaped marker (`&lt;/external_data&gt;`).
