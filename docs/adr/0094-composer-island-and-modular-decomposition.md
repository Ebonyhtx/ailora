# ADR-0094: Zero-Lag ComposerIsland, Anchored Voice Dictation Hook & God-File Modularization

- **Status**: Accepted and implemented (2026-12-26)
- **Area**: Web UI / Hooks / Server Worker / Server Orchestrator / MCP Hardening / Testing
- **Amends**: ADR-0093 (Defensive MCP lifecycle polishes)

## 1. Context & Problems

1. **Full-tree re-renders on every keystroke and interim dictation frame**: `apps/web/src/App.tsx` previously owned `composerText`, `stagedAttachments`, `stagedRefs`, `replyQuote`, `composerTyping`, and `recording` as top-level `useState` hooks, passed inline callback closures to an unmemoized `<ChatStream>`, and recreated `sendMessageText` on every keystroke. Every character typed (and future Phase 3 streaming ASR interim transcripts at 10–30 Hz) forced `App` and the entire virtualized `ChatStream` subtree to re-render.
2. **Oversized multi-concern monoliths**: Four core files had accumulated 3,500–6,400 lines each (`apps/web/src/App.tsx`, `apps/web/src/components/ChatStream.tsx`, `apps/server/src/worker/builtin-tools.ts`, `apps/server/src/orchestrator/run-worker.ts`), increasing cognitive overhead, review friction, and merge risk without changing module boundaries.

## 2. Decisions

### 2.1 Zero-Lag `ComposerIsland` + `useVoiceDictation` + `React.memo(ChatStream)`
- Extract `apps/web/src/components/composer/ComposerIsland.tsx` (`memo(forwardRef<ComposerHandle, ComposerIslandProps>)`) and `apps/web/src/hooks/useVoiceDictation.ts` from `apps/web/src/App.tsx`.
- `ComposerIsland` owns draft text, staged attachments/refs, reply quotes, typing debounce, file staging, and voice dictation state locally.
- `App.tsx` holds only a single boolean `composerListening` (flipped at most once when typing/dictation starts or stops), an imperative `ComposerHandle` ref (with queued replay when switching views into Dialogue), and a non-reactive `MutableRefObject<ComposerDraft>` snapshot ref so Dialogue ↔ Collection ↔ Watch switches preserve unsent drafts with zero parent re-renders.
- `useVoiceDictation` implements a Phase 3-ready 3-state machine (`idle` / `listening` / `polishing`) with deterministic anchored draft range splicing (`applyAnchoredDraftSegment`) that freezes automatic range replacement immediately when the user edits the draft manually.
- Wrap `ChatStream` in `React.memo` and memoize all `<ChatStream>` callback props in `App.tsx`. Guard the invariant with a render-count regression test (`apps/web/src/__tests__/composer-island.test.tsx`) asserting **0 `ChatStream` re-renders across 20 rapid keystrokes and 20 rapid interim dictation updates**.

### 2.2 Cohesive Modular Decomposition (Zero Public Export or Boundary Churn)
- **Web Chat (`apps/web/src/components/chat/`)**: Extract `stream-parsing.ts`, `InlineStreamFileCard.tsx`, `BoardPreviewCard.tsx`, `ChartBlock.tsx`, `ContentBlockRenderer.tsx`, `StreamOverlays.tsx`, and `slips/SlipCards.tsx`. `ChatStream.tsx` remains the memoized orchestrator preserving all public exports (`ChatStream`, `ChatStreamProps`, `resetBoardPreviewCache`, `collectDeliveryItems`).
- **Web Helpers (`apps/web/src/lib/`)**: Extract `upload-title.ts` and `pending-sends.ts` out of `App.tsx`.
- **Server Worker (`apps/server/src/worker/tools/`)**: Split `worker/builtin-tools.ts` into cohesive tool-family modules (`skill-scope.ts`, `context.ts`, `fs-tools.ts`, `skill-tools.ts`, `vcs-tools.ts`, `sandbox-tools.ts`, `external-tools.ts`, `mcp-tools.ts`, `delivery-tools.ts`) strictly inside `server-worker`, preserving 100% of public exports from `builtin-tools.ts`.
- **Server Orchestrator (`apps/server/src/orchestrator/run-worker/`)**: Split `orchestrator/run-worker.ts` into cohesive modules (`frozen-capabilities.ts`, `sqlite-desk-bridge.ts`, `goal-commit.ts`, `resume-helpers.ts`, `builtin-sops.ts`) strictly inside `server-orchestrator`, preserving 100% of public exports from `run-worker.ts`.

### 2.3 Phase 2B-1 Defensive Polishes
- Add monotonic per-server `closeEpoch` in `McpStdioPool` and guard error-status writes with `!conn.evicted && !this.disposed && epoch === startEpoch`.
- Close pooled stdio connections post-commit as well on `DELETE /api/mcp-servers/:id` and `DELETE /api/plugins/:name` to eliminate pre-commit respawn windows.
- Revoke removed or surface-changed plugin MCP grants (and close active pooled children) and flush WS events on both `POST /api/plugins/confirm` and plugin install card confirmation, with matching `mcpServers`/`authorizations` refresh in `App.tsx`.
- Preserve `row.enabled === 1` and recompute aggregate multi-component `plugins.status` in `McpServerStore.updateServer`; align standalone `McpServersCard` confirm button visibility to `isPluginPackaged ? Boolean(onApprovePluginMcp) : Boolean(onPatchServer)`.

## 3. Consequences

- **Positive**: Keystrokes and upcoming Phase 3 streaming ASR interim updates isolate entirely inside `ComposerIsland` (0 `ChatStream` re-renders); all four former god files are decomposed into focused, reviewable modules with zero architectural boundary violations or wire-contract changes.
- **Trade-offs**: Imperative `ComposerHandle` + `draftSnapshotRef` adds a small explicit bridge between `App.tsx` and `ComposerIsland`; this contract is directly covered by automated render-isolation and view-toggle regression tests.
