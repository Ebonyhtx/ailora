# ADR-0019: 30-Day Trash Retention, Worker Handoff Gating, On-Demand Skills & Structured Composer Blocks

- **Status**: Accepted (routing superseded by ADR-0021 Wave 1)
- **Date**: 2026-12-14
- **Amendment (2026-12-14)**: The `HybridRouter` wiring decision in this ADR was replaced by ADR-0021 Wave 1: conversational turns now run through the one Agent Core and hand off only through `delegate_worker`, with a post-turn validator guarding completion claims. Trash retention, text hygiene, composer blocks, skills, and MCP pieces remain as recorded.
- **Scope**: Database Schema (`0004_trash_and_runtime_evolution.sql`), LLM Text Hygiene (`apps/server/src/llm/`), Collection Trash (`apps/server/src/interaction/`, `apps/server/src/steward/housekeeping.ts`), Orchestrator Handoff & Routing (`apps/server/src/orchestrator/`, `apps/server/src/interaction/main-turn-router.ts`), Skill Catalog & MCP Bridge (`apps/server/src/worker/`, `apps/server/src/capabilities/`), Web Composer & Message Rendering (`apps/web/src/`)

## Context

Three operational and architectural gaps remained between Ailora's multi-plane design and daily real-world reliability:

1. Soft-deleted Collection items had no recovery interface, soft-deleted HTML boards bypassed recovery by hard-deleting the `boards` row, and 30-day automatic trash maintenance was absent from housekeeping.
2. External LLM relays emitting split surrogate chunks or stray Unicode replacement characters (`U+FFFD`) polluted stored dialogue bubbles, while plain URLs inside user or companion bubbles did not render as clickable hyperlinks and Composer inputs flattened references, links, and long pasted passages into raw text strings.
3. Several implemented kernel subsystems (`HybridRouter`, `AttentionTriageEngine.reconcileRunCompletion`, on-demand `SKILL.md` discovery, `McpRuntimeManager`, and nightly Markdown projections) operated only in isolated modules or tests instead of running cohesively in the live runtime path.

## Decision

1. **Unified 30-Day Recycle Bin (`boards.deleted_at` + Housekeeping + Restore Tool)**:
   - Extend `boards` with nullable `deleted_at` via `0004_trash_and_runtime_evolution.sql`.
   - Deleting a Collection file or app moves both records softly into a 30-day Trash state (`deleted_at = nowIso`, `pinned_to_rail = 0`), while `GET /api/library/trash`, `POST /api/library/:id/restore`, `POST /api/boards/:id/restore`, `DELETE /api/library/:id?permanent=true`, `DELETE /api/boards/:id?permanent=true`, and `POST /api/library/trash/empty` provide full user & conversational recovery.
   - `runNightlyHousekeeping` purges trashed entries older than 30 days atomically from SQLite and disk (`library/`).

2. **UTF-8/UTF-16 Stream Hygiene (`text-hygiene.ts`) & Auto-Linked Dialogue**:
   - Guard streaming deltas across chunk boundaries with a UTF-16 surrogate buffer, strip stray `U+FFFD` replacement artifacts unless explicitly supplied in user prompts, and slice HTTP byte buffers on valid UTF-8 codepoint boundaries.
   - Render both Markdown anchor links and standalone `http(s)://...` URLs in all bubbles as accessible hyperlinks styled cleanly across all four themes.

3. **Rich Composer Reference Blocks & Expanded Writing Mode (`ComposerDock`)** *(superseded by [ADR-0020](0020-composer-tokens-and-message-reply-quotes.md))*:
   - Represent workspace citations, video clip ranges, image crop regions, file paths, long pasted passages (`>= 600` chars or `>= 10` lines), and detected links as first-class structured blocks (`ComposerReferenceBlock`) above an expandable Cotton Paper writing area.

4. **Cohesive 5-Layer Runtime Wiring (`HybridRouter` + Worker Handoff + On-Demand Skills + MCP + Nocturnal Dreaming)**:
   - Route incoming turns through `HybridRouter` (`L0 -> L1 -> L2`) with `parallel_split` coordinator fan-out on `ConcurrentRunPool`, expose SSRF-guarded read-only webpage inspection cleanly to Dialogue turns via injected `CapabilityBridge`, gate scheduled background Worker runs through quiet-hours/`[NO_REPLY]` handoff rules into `AttentionTriageEngine`, discover system & `workspace/custom-skills/` `SKILL.md` playbooks via an index-only compact prefix (`read_skill` on demand), attach live `McpRuntimeManager` execution behind pinned host allowlists & approvals, and materialize daily/people/alignment Markdown logs during scheduled dreaming/housekeeping.

## Consequences

- Accidental Collection or app deletions are safely recoverable for 30 days through UI or natural dialogue.
- Upstream relay streaming glitches no longer corrupt Chinese prose with replacement glyphs.
- Background automation respects user quiet hours and avoids repetitive notification noise while surfacing meaningful research and reminders cleanly.
